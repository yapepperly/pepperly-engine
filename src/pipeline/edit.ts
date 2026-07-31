// STAGE 4 — EDIT (Post). Turns the continuous master recording into the finished
// film with ffmpeg + CSS-rendered overlays:
//   • CROP the full-screen recording down to the Chrome content area (kills the
//     "your terminal is in frame" problem — uses the stage box the shoot stored).
//   • TIMELINE (EDL) — the master is RAW FOOTAGE. An optional manifest.timeline
//     is an ordered list of master-time clips, each a `play` ([s,e] at a speed) or
//     a `hold` (freeze a frame for N output seconds). It's how post controls TIME
//     without a reshoot: speed up a scroll, cut a dead region, hold on a frame,
//     trim the in/out. Absent → a single 1× play clip from the scene window, i.e.
//     today's behavior exactly. Every overlay/zoom anchor is in MASTER seconds and
//     is remapped to OUTPUT seconds through the timeline (mapT), so effects follow
//     the footage no matter how it's re-timed.
//   • ZOOM a smooth punch-in toward a target during its window (zoompan over the
//     output-frame counter).
//   • OVERLAYS — captions + highlight halos rendered as transparent PNGs by
//     Chromium/CSS (rounded, soft brand glow, real type) and composited here.
//     Highlights composite BEFORE the zoom (so a ring zooms with its element);
//     captions AFTER (so they stay fixed and full-size).
//   • A fade in/out (continuity is inherent — one continuous master, no concat).
import { execFile } from 'child_process';
import type { ExecFileException } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { logger } from '../logger.js';
import { renderOverlays } from './overlays.js';
import type { OverlayItem } from './overlays.js';
import type { makeJobDir } from './paths.js';
import type { Manifest, Take, TimelineClip, EffectIntensity, Effect, BoxEffect } from '../types.js';

const log = logger('edit');
/** True for the box-anchored effect kinds (highlight/zoom/blur) — distinguishes from caption at the type level. */
const isBoxEffect = (e: Effect): e is BoxEffect =>
  e.fx === 'highlight' || e.fx === 'zoom' || e.fx === 'blur';
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

/** Working dir shape handed out by makeJobDir (paths.ts) — inferred, not re-declared. */
type JobPaths = Awaited<ReturnType<typeof makeJobDir>>;

/** A master-second sub-range to render as a standalone segment (segment cache). */
export interface EditRange {
  from: number;
  to: number;
}

/** editFilm()'s return: the rendered file + counts surfaced in logs/manifest.stats. */
export interface EditResult {
  out: string;
  durationSec: number;
  scenes: number;
  captions: number;
  highlights: number;
  zooms: number;
}
/** editFilmCached()'s return — adds cache hit/miss counts. Absent (falls back to
 * plain EditResult) when it delegates straight to editFilm (custom EDL timeline or <2 scenes). */
export interface EditFilmCachedResult extends EditResult {
  rendered?: number;
  reused?: number;
}

/** Durable-storage hand-off for the per-scene segment cache (reedit.js supplies these). */
export interface SegCacheHooks {
  /** Pull a cached segment from durable storage to `dest`; must throw/reject on a miss. */
  load(key: string, dest: string): Promise<void>;
  /** Push a freshly-rendered segment to durable storage. */
  save(key: string, src: string): Promise<void>;
}

const sh = (args: string[]): Promise<string> =>
  new Promise((res, rej) =>
    execFile(
      FFMPEG,
      args,
      { maxBuffer: 1 << 27 },
      (e: ExecFileException | null, o: string, er: string) =>
        e ? rej(new Error((er || e.message).split('\n').slice(-6).join(' '))) : res(o),
    ),
  );
function probeDims(file: string): Promise<{ w: number; h: number }> {
  return new Promise((res) =>
    execFile(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v',
        '-show_entries',
        'stream=width,height',
        '-of',
        'csv=p=0',
        file,
      ],
      (_e: ExecFileException | null, o: string) => {
        const [w, h] = (o || '0,0').trim().split(',').map(Number);
        res({ w, h });
      },
    ),
  );
}
const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);
const SCROLLBAR_W = 16; // logical px of the browser scrollbar to crop off the right edge

/** One master-range play clip or hold, re-timed to its OUTPUT-second span [o0,o1]. */
type Segment =
  | { kind: 'hold'; at: number; dur: number; o0: number; o1: number }
  | { kind: 'play'; s: number; e: number; speed: number; o0: number; o1: number };

/** One composed Ken-Burns zoom window, in OUTPUT frame numbers (fps=30). */
interface ZoomWindow {
  A: number;
  B: number;
  R: number;
  zT: number;
  cx: number;
  cy: number;
}
/** One blur/spotlight-blur region, in OUTPUT pixels + OUTPUT seconds. */
interface BlurRegion {
  X: number;
  Y: number;
  W: number;
  H: number;
  at: number;
  end: number;
  sigma: number;
}

// Render the finished film (or, with `range`, ONE master sub-range as a standalone
// segment — used by the segment cache). `range` overrides the default in/out so a
// middle segment carries no lead/tail padding; `fadeIn`/`fadeOut` are conditional so
// only the first/last segment fade; `outPath` directs where the file lands.
export async function editFilm({
  manifest,
  jobPaths,
  range = null,
  fadeIn = true,
  fadeOut = true,
  outPath = null,
}: {
  manifest: Manifest;
  jobPaths: JobPaths;
  range?: EditRange | null;
  fadeIn?: boolean;
  fadeOut?: boolean;
  outPath?: string | null;
}): Promise<EditResult> {
  if (!manifest.master) throw new Error('manifest has no master recording (re-run the shoot)');
  const master = path.join(jobPaths.dir, manifest.master);
  const outDir = jobPaths.outDir || path.join(jobPaths.dir, 'out');
  await fs.mkdir(outDir, { recursive: true });

  const dims = await probeDims(master);
  const dsf = dims.w / (manifest.stage?.screenLogical?.w || 1512);
  const cb = manifest.stage?.contentBox || {
    left: 0,
    top: 0,
    innerW: dims.w / dsf,
    innerH: dims.h / dsf,
  };
  const crop = {
    x: even(cb.left * dsf),
    y: even(cb.top * dsf),
    w: even(cb.innerW * dsf),
    h: even(cb.innerH * dsf),
  };
  // Clamp to the recording bounds (full-frame Linux capture can round past edges).
  crop.w = Math.min(crop.w, even(dims.w - crop.x));
  crop.h = Math.min(crop.h, even(dims.h - crop.y));
  // contentBox.innerW comes from window.innerWidth, which INCLUDES the browser scrollbar.
  // Trim it off the right edge so the finished film has no scrollbar (mirror SCROLLBAR_W
  // in pepperly-studio/src/lib/stage.ts so the editor preview matches). An imported
  // recording is already the final content (no chrome/scrollbar) → stage.scrollbarW:0.
  const scrollbarW = manifest.stage?.scrollbarW ?? SCROLLBAR_W;
  crop.w = Math.max(2, even(crop.w - even(scrollbarW * dsf)));
  const OUTW = 1920,
    OUTH = even((OUTW * crop.h) / crop.w);
  // Render at the master's OWN fps. WTS delivers scroll footage motion-interpolated to
  // 60fps; forcing a fixed 30 here frame-drops that smoothness (scroll looks stepped /
  // "frames spread"). Every frame-unit below — zoom-window bounds, the ease ramp, the
  // base/zoompan filters, the -r, and sceneRanges' snap — keys off FPS so the whole
  // graph stays on one grid.
  const FPS = manifest.fps || 30;

  const scenes: Take[] = manifest.scenes || [];
  // SCROLLBAR ALIGNMENT FIX. boxFrac/posFrac are fractions of the FULL viewport
  // width (window.innerWidth, scrollbar included), but the crop above trimmed the
  // scrollbar off the right edge before scaling to OUTW. So the overlay coordinate
  // space is ~1% narrower than where elements actually render — every highlight/
  // zoom/caption drifts LEFT, worse toward the right edge (≈10px at center, ≈18px
  // at the right on a 1920 frame). Rescale the horizontal fracs to the CROPPED
  // width so overlays land exactly on their elements. Vertical fracs are untouched
  // (only the right edge is trimmed).
  const XK = crop.w > 0 ? (cb.innerW * dsf) / crop.w : 1;
  if (XK > 1.0001) {
    for (const s of scenes)
      for (const e of s.effects || []) {
        if (e.fx !== 'caption' && Array.isArray(e.boxFrac) && e.boxFrac.length === 4)
          e.boxFrac = [e.boxFrac[0] * XK, e.boxFrac[1], e.boxFrac[2] * XK, e.boxFrac[3]];
        if (e.fx === 'caption' && Array.isArray(e.posFrac) && e.posFrac.length === 2)
          e.posFrac = [e.posFrac[0] * XK, e.posFrac[1]];
      }
    log.info('scrollbar x-correction applied', { XK: +XK.toFixed(4) });
  }
  // The TIMELINE (EDL). Default = one 1× play clip over the scene window (today's
  // trim). A real timeline (from time ops) overrides it. All clip times are MASTER
  // seconds; we precompute each clip's OUTPUT span [o0,o1] and a mapT(masterSec)→
  // outputSec so every downstream anchor (overlays, zoom) re-times automatically.
  const defStart = range
    ? range.from
    : Math.max(0, (scenes[0]?.startSec ?? manifest.leadInSec ?? 0.9) - 0.3);
  const defEnd = range
    ? range.to
    : Math.min(
        manifest.masterDurationSec || dims.h,
        (scenes[scenes.length - 1]?.endSec ?? manifest.masterDurationSec ?? 0) + 0.4,
      );
  const timeline: TimelineClip[] =
    manifest.timeline && manifest.timeline.length
      ? manifest.timeline
      : [{ kind: 'play', s: defStart, e: defEnd, speed: 1 }];

  const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
  let acc = 0;
  const segs: Segment[] = timeline.map((c): Segment => {
    if (c.kind === 'hold') {
      const sg: Segment = { kind: 'hold', at: c.at, dur: c.dur, o0: acc, o1: acc + c.dur };
      acc += c.dur;
      return sg;
    }
    const speed = c.speed || 1,
      od = (c.e - c.s) / speed;
    const sg: Segment = { kind: 'play', s: c.s, e: c.e, speed, o0: acc, o1: acc + od };
    acc += od;
    return sg;
  });
  const dur = +acc.toFixed(2);
  // master sec → output sec. Inside a play clip: scaled by its speed. In a cut/hold
  // gap (no play clip covers it): snap to the nearest play-clip boundary so an
  // overlay whose anchor was removed collapses to an edge (and usually drops out).
  const mapT = (tm: number): number => {
    for (const sg of segs)
      if (sg.kind === 'play' && tm >= sg.s - 1e-6 && tm <= sg.e + 1e-6)
        return clamp(sg.o0 + (tm - sg.s) / sg.speed, 0, dur);
    let best = 0,
      bd = Infinity;
    for (const sg of segs)
      if (sg.kind === 'play')
        for (const [mt, ot] of [
          [sg.s, sg.o0],
          [sg.e, sg.o1],
        ] as const) {
          const d = Math.abs(tm - mt);
          if (d < bd) {
            bd = d;
            best = ot;
          }
        }
    return clamp(best, 0, dur);
  };
  const edited =
    segs.length > 1 ||
    segs[0].kind !== 'play' ||
    (segs[0].kind === 'play' && (segs[0].speed || 1) !== 1);
  log.info('edit geometry', {
    recording: dims,
    dsf,
    crop,
    out: `${OUTW}x${OUTH}`,
    clips: segs.length,
    timeline: edited ? 'edl' : 'straight',
    dur,
  });

  // ZOOM windows — a smooth punch-in toward a target via zoompan over the output
  // frame counter `on` (d=1, fps=30 ⇒ on/30 = trimmed seconds). Trapezoid ease:
  // ramp in R frames, hold, ramp out. Multiple windows compose as nested if().
  let zi = 0;
  const zwins: ZoomWindow[] = [];
  for (const s of scenes) {
    const sStart = mapT(s.startSec),
      sEnd = mapT(s.endSec);
    for (const e of (s.effects || []).filter(
      (e): e is BoxEffect => isBoxEffect(e) && e.fx === 'zoom' && !!e.boxFrac,
    )) {
      const boxFrac = e.boxFrac!;
      const [, , fw, fh] = boxFrac;
      // The screenplay often mis-times zooms (e.g. atSec=0, holdSec=0.4 — a blip
      // at scene start, before the form is filled). Honour its window only if
      // it's a usable length; else place the zoom on the scene's SETTLED tail.
      let at: number, hold: number;
      if (e.holdSec && e.holdSec >= 1.2) {
        at = Math.max(0.2, mapT(s.startSec + (e.atSec ?? 0)));
        hold = e.holdSec;
      } else {
        hold = Math.min(2.6, Math.max(1.4, sEnd - sStart - 0.6));
        at = Math.max(sStart + 0.3, sEnd - 0.25 - hold);
      }
      const A = Math.round(at * FPS),
        B = Math.round((at + hold) * FPS);
      if (B <= A + 4) continue;
      // A numeric `zoom` factor wins; else the intensity preset. Clamp so the target
      // never overflows frame.
      const INT: Record<EffectIntensity, number> = { subtle: 1.25, medium: 1.55, strong: 2.0 };
      const want = Number(e.zoom) || (e.intensity && INT[e.intensity]) || 1.55;
      const zT = Math.max(1.12, Math.min(want, 0.9 / Math.max(fw, 0.1)));
      zwins.push({
        A,
        B,
        R: Math.round(0.4 * FPS),
        zT,
        cx: boxFrac[0] + fw / 2,
        cy: boxFrac[1] + fh / 2,
      });
      zi++;
    }
  }
  let zoomFilter: string | null = null;
  if (zwins.length) {
    let zE = '1',
      xE = '0',
      yE = '0';
    for (const w of zwins) {
      const inWin = `between(on,${w.A},${w.B})`;
      const ramp = `max(0,min(min((on-${w.A})/${w.R},(${w.B}-on)/${w.R}),1))`;
      zE = `if(${inWin},1+${(w.zT - 1).toFixed(3)}*${ramp},${zE})`;
      xE = `if(${inWin},max(0,min(iw-iw/zoom,${w.cx.toFixed(4)}*iw-(iw/zoom)/2)),${xE})`;
      yE = `if(${inWin},max(0,min(ih-ih/zoom,${w.cy.toFixed(4)}*ih-(ih/zoom)/2)),${yE})`;
    }
    zoomFilter = `zoompan=z='${zE}':x='${xE}':y='${yE}':d=1:s=${OUTW}x${OUTH}:fps=${FPS}`;
  }

  // BLUR regions — Gaussian-blur a box over its window (hide / soften content). Applied to
  // the base BEFORE zoom so a blurred area tracks the element when the camera punches in.
  const BLUR_SIGMA: Record<EffectIntensity, number> = { subtle: 6, medium: 12, strong: 22 };
  const blurs: BlurRegion[] = [];
  for (const s of scenes) {
    for (const e of (s.effects || []).filter(
      (e): e is BoxEffect => isBoxEffect(e) && e.fx === 'blur' && !!e.boxFrac,
    )) {
      const at = Math.max(0.2, mapT(s.startSec + (e.atSec ?? 0.5)));
      const end = Math.min(dur - 0.15, e.holdSec ? at + e.holdSec : mapT(s.endSec) - 0.15);
      if (end <= at) continue;
      const [fx, fy, fw, fh] = e.boxFrac!;
      const X = even(clamp(fx * OUTW, 0, OUTW - 4)),
        Y = even(clamp(fy * OUTH, 0, OUTH - 4));
      const W = Math.min(even(fw * OUTW), even(OUTW - X)),
        H = Math.min(even(fh * OUTH), even(OUTH - Y));
      if (W < 4 || H < 4) continue;
      blurs.push({ X, Y, W, H, at, end, sigma: (e.intensity && BLUR_SIGMA[e.intensity]) || 12 });
    }
  }

  // SPOTLIGHT-BLUR regions — a highlight with spotlight:'blur' blurs the WHOLE frame
  // except its box during the window (the inverse of a blur region), so the element pops.
  const spotBlurs: BlurRegion[] = [];
  for (const s of scenes) {
    for (const e of (s.effects || []).filter(
      (e): e is BoxEffect =>
        isBoxEffect(e) && e.fx === 'highlight' && e.spotlight === 'blur' && !!e.boxFrac,
    )) {
      const at = Math.max(0.2, mapT(s.startSec + (e.atSec ?? 0.5)));
      const end = Math.min(dur - 0.15, e.holdSec ? at + e.holdSec : mapT(s.endSec) - 0.15);
      if (end <= at) continue;
      const [fx, fy, fw, fh] = e.boxFrac!;
      const X = even(clamp(fx * OUTW, 0, OUTW - 4)),
        Y = even(clamp(fy * OUTH, 0, OUTH - 4));
      const W = Math.min(even(fw * OUTW), even(OUTW - X)),
        H = Math.min(even(fh * OUTH), even(OUTH - Y));
      if (W < 4 || H < 4) continue;
      spotBlurs.push({
        X,
        Y,
        W,
        H,
        at,
        end,
        sigma: (e.intensity && BLUR_SIGMA[e.intensity]) || 12,
      });
    }
  }

  // Render the CSS overlays (captions + highlight halos) to transparent PNGs.
  const overlays: OverlayItem[] = await renderOverlays({ scenes, jobPaths, OUTW, OUTH, mapT, dur });
  const highlights = overlays.filter((o) => o.layer === 'highlight');
  const captions = overlays.filter((o) => o.layer === 'caption');
  const inputIdx = new Map<OverlayItem, number>(overlays.map((o, k) => [o, k + 1])); // master is input 0

  // Assemble the timeline into a single continuous stream [seq]: each clip is a
  // master trim (play = re-timed by speed; hold = one frame frozen via tpad), then
  // concat. One straight 1× clip ⇒ a single trim, identical to the old single pass.
  const parts: string[] = [],
    labels: string[] = [];
  segs.forEach((sg, i) => {
    const lab = `c${i}`;
    if (sg.kind === 'hold')
      parts.push(
        `[0:v]trim=${sg.at.toFixed(3)}:${(sg.at + 0.067).toFixed(3)},setpts=PTS-STARTPTS,tpad=stop_duration=${Math.max(0.05, sg.dur - 0.067).toFixed(3)}:stop_mode=clone[${lab}]`,
      );
    else
      parts.push(
        `[0:v]trim=${sg.s.toFixed(3)}:${sg.e.toFixed(3)},setpts=(PTS-STARTPTS)/${sg.speed.toFixed(4)}[${lab}]`,
      );
    labels.push(`[${lab}]`);
  });
  let seq: string;
  if (segs.length === 1) {
    seq = labels[0].slice(1, -1);
  } else {
    parts.push(`${labels.join('')}concat=n=${segs.length}:v=1:a=0[seq]`);
    seq = 'seq';
  }

  // Build the filter graph: base → highlight overlays → zoom → caption overlays → fade.
  let fc = `${parts.join(';')};[${seq}]crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},scale=${OUTW}:${OUTH},setsar=1,fps=${FPS}[base]`;
  let cur = 'base',
    n = 0;
  // Blur regions first — part of the content, under the overlays and before the zoom.
  blurs.forEach((bl, i) => {
    const a = `bsa${i}`,
      b = `bsb${i}`,
      g = `bg${i}`,
      o = `bz${i}`;
    fc += `;[${cur}]split[${a}][${b}]`;
    fc += `;[${b}]crop=${bl.W}:${bl.H}:${bl.X}:${bl.Y},gblur=sigma=${bl.sigma}[${g}]`;
    fc += `;[${a}][${g}]overlay=${bl.X}:${bl.Y}:enable='between(t,${bl.at.toFixed(3)},${bl.end.toFixed(3)})'[${o}]`;
    cur = o;
  });
  // Spotlight-blur: blur the whole frame, keep the box sharp, overlay back only in-window.
  spotBlurs.forEach((bl, i) => {
    const b0 = `sp0${i}`,
      a = `spa${i}`,
      b = `spb${i}`,
      ab = `spab${i}`,
      sx = `spx${i}`,
      ex = `spex${i}`,
      o = `spo${i}`;
    fc += `;[${cur}]split=3[${b0}][${a}][${b}]`;
    fc += `;[${a}]gblur=sigma=${bl.sigma}[${ab}]`;
    fc += `;[${b}]crop=${bl.W}:${bl.H}:${bl.X}:${bl.Y}[${sx}]`;
    fc += `;[${ab}][${sx}]overlay=${bl.X}:${bl.Y}[${ex}]`; // blurred everywhere except the sharp box
    fc += `;[${b0}][${ex}]overlay=0:0:enable='between(t,${bl.at.toFixed(3)},${bl.end.toFixed(3)})'[${o}]`;
    cur = o;
  });
  const overlay = (o: OverlayItem): void => {
    const nx = `v${n++}`;
    fc += `;[${cur}][${inputIdx.get(o)}:v]overlay=0:0:format=auto:enable='between(t,${o.at},${o.end})'[${nx}]`;
    cur = nx;
  };
  for (const o of highlights) overlay(o); // before zoom → ring zooms WITH its element
  if (zoomFilter) {
    fc += `;[${cur}]${zoomFilter}[vz]`;
    cur = 'vz';
  }
  for (const o of captions) overlay(o); // after zoom → fixed, full-size
  const fades = [
    fadeIn ? 'fade=t=in:st=0:d=0.5' : null,
    fadeOut ? `fade=t=out:st=${(dur - 0.6).toFixed(2)}:d=0.6` : null,
  ].filter((x): x is string => Boolean(x));
  if (fades.length) fc += `;[${cur}]${fades.join(',')}[out]`;
  else fc += `;[${cur}]null[out]`;

  // Master opens WITHOUT -ss — clip in/out are encoded as absolute master-time
  // trims in the timeline, so the EDL controls all seeking.
  const inputs = ['-i', master];
  for (const o of overlays) inputs.push('-loop', '1', '-framerate', String(FPS), '-i', o.png);

  const out = outPath || path.join(outDir, 'walkthrough.mp4');
  // Segments concat by stream-copy, so every render MUST share encoder params and
  // start on a keyframe — force one at PTS 0 (-force_key_frames) and a closed GOP.
  // The graph carries one auto-inserted scale per overlay input; with default
  // threading every filter allocates a thread per core, and on a many-core host
  // a 20-overlay graph exhausts the container's thread quota (EAGAIN:
  // "Resource temporarily unavailable" while wiring auto_scale_N). Overlay
  // graphs are memory-bound, so a small cap costs nothing.
  await sh([
    '-y',
    '-filter_complex_threads',
    '4',
    ...inputs,
    '-t',
    String(dur),
    '-an',
    '-filter_complex',
    fc,
    '-map',
    '[out]',
    '-r',
    String(FPS),
    '-threads',
    '8',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-force_key_frames',
    '0',
    '-x264-params',
    'scenecut=0',
    out,
  ]);
  log.info('edited film', {
    out,
    durationSec: dur,
    captions: captions.length,
    highlights: highlights.length,
    zooms: zi,
    blurs: blurs.length,
    ...(range ? { range: [range.from, range.to] } : {}),
  });
  return {
    out,
    durationSec: dur,
    scenes: scenes.length,
    captions: captions.length,
    highlights: highlights.length,
    zooms: zi,
  };
}

// Build the per-scene segment ranges that tile the master contiguously: the first
// segment carries the lead-in pad, the last the tail pad, middles butt end-to-end at
// each scene boundary (no overlap, no gap).
function sceneRanges(manifest: Manifest): EditRange[] {
  const scenes = manifest.scenes || [];
  const fps = manifest.fps || 30;
  // SNAP every cut point to the frame grid. Segments are encoded independently and then
  // stream-copy concatenated; a boundary at a fractional frame (e.g. 8.417s @ 30fps) gives
  // a segment a non-integer frame count, so ffmpeg drops/dups a frame at the join — a
  // visible blink between scenes. Snapping guarantees integer-frame segments that abut
  // exactly. Contiguity is preserved: scene i's snapped end == scene i+1's snapped start.
  const snap = (t: number): number => Math.round(t * fps) / fps;
  const masterDur = manifest.masterDurationSec || (scenes[scenes.length - 1]?.endSec ?? 0) + 0.4;
  return scenes.map((s, i) => ({
    from: snap(i === 0 ? Math.max(0, (s.startSec ?? 0) - 0.3) : s.startSec),
    to: snap(
      i === scenes.length - 1 ? Math.min(masterDur, (s.endSec ?? masterDur) + 0.4) : s.endSec,
    ),
  }));
}

// A scene segment's pixels are fully determined by: the master file identity, the
// crop geometry (stage box), the segment's master range + fade flags, and the
// scene's own effects. Hash those → cache key. Editing scene 3's caption changes
// ONLY scene 3's key, so only its segment re-renders.
function segmentKey(
  manifest: Manifest,
  scene: Take,
  range: EditRange,
  fadeIn: boolean,
  fadeOut: boolean,
  masterStat: { size: number },
): string {
  const h = crypto.createHash('sha1');
  h.update(
    JSON.stringify({
      // Master identity must be STABLE across jobs (each re-edit re-fetches the master
      // to a fresh dir, so mtime changes every time — only size is invariant; the
      // master is immutable per job, and a reshoot changes its size → keys invalidate).
      master: { size: masterStat.size },
      stage: manifest.stage || null,
      range,
      fadeIn,
      fadeOut,
      scene: { startSec: scene.startSec, endSec: scene.endSec, effects: scene.effects || [] },
    }),
  );
  return h.digest('hex').slice(0, 16);
}

// EDIT with a per-scene segment cache. Each scene renders to an independently-encoded
// segment keyed by its content hash; unchanged segments are reused and the final film
// is assembled by stream-copy concat (NO re-encode). A small edit thus re-encodes only
// the touched scene's ~seconds instead of the whole video.
// `hooks` (optional) makes the cache survive across separate jobs/containers:
//   load(key, destPath)  — pull a cached segment from durable storage (throws on miss)
//   save(key, srcPath)   — push a freshly-rendered segment to durable storage
// keyed by content hash, so no index is needed — a hit is just "the file exists".
// Falls back to a single-pass editFilm when a custom EDL timeline is present (cut/
// speed/hold/trim can span scenes — handled by the proven whole-video path).
export async function editFilmCached({
  manifest,
  jobPaths,
  cacheDir,
  hooks = null,
}: {
  manifest: Manifest;
  jobPaths: JobPaths;
  cacheDir?: string;
  hooks?: SegCacheHooks | null;
}): Promise<EditFilmCachedResult> {
  if (manifest.timeline && manifest.timeline.length) {
    log.info('segment cache skipped — custom timeline; single-pass render');
    return editFilm({ manifest, jobPaths });
  }
  const scenes = manifest.scenes || [];
  if (scenes.length < 2) return editFilm({ manifest, jobPaths }); // nothing to cache

  const master = path.join(jobPaths.dir, manifest.master!);
  const masterStat = await fs.stat(master);
  const resolvedCacheDir =
    cacheDir || path.join(jobPaths.outDir || path.join(jobPaths.dir, 'out'), 'segcache');
  await fs.mkdir(resolvedCacheDir, { recursive: true });
  const outDir = jobPaths.outDir || path.join(jobPaths.dir, 'out');
  await fs.mkdir(outDir, { recursive: true });

  const ranges = sceneRanges(manifest);
  const exists = (p: string): Promise<boolean> =>
    fs
      .access(p)
      .then(() => true)
      .catch(() => false);
  const segs: string[] = [];
  let reused = 0,
    rendered = 0;
  for (let i = 0; i < scenes.length; i++) {
    const fadeIn = i === 0,
      fadeOut = i === scenes.length - 1;
    const key = segmentKey(manifest, scenes[i], ranges[i], fadeIn, fadeOut, masterStat);
    const segPath = path.join(resolvedCacheDir, `${key}.mp4`);
    let have = await exists(segPath);
    // Not on local disk → try durable storage (a prior job may have rendered it).
    if (!have && hooks?.load) {
      try {
        await hooks.load(key, segPath);
        have = await exists(segPath);
      } catch {
        await fs.rm(segPath, { force: true }).catch(() => {});
      } // miss → render below
    }
    if (have) {
      reused++;
    } else {
      // Render ONLY this scene over its master range as a standalone segment, then
      // push it to durable storage so the next edit reuses it.
      await editFilm({
        manifest: { ...manifest, scenes: [scenes[i]] },
        jobPaths,
        range: ranges[i],
        fadeIn,
        fadeOut,
        outPath: segPath,
      });
      rendered++;
      if (hooks?.save)
        await hooks.save(key, segPath).catch((e: unknown) =>
          log.warn('segment save failed', {
            key,
            err: e instanceof Error ? e.message : String(e),
          }),
        );
    }
    segs.push(segPath);
  }

  // Concat the segments by stream-copy — no re-encode of the reused parts.
  const listPath = path.join(outDir, 'segments.txt');
  await fs.writeFile(listPath, segs.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
  const out = path.join(outDir, 'walkthrough.mp4');
  await sh([
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    out,
  ]);

  const dims = await probeDims(out);
  const dur = await probeDur(out);
  log.info('edited film (segment-cached)', {
    out,
    scenes: scenes.length,
    rendered,
    reused,
    durationSec: dur,
    dims,
  });
  const count = (fx: 'caption' | 'highlight' | 'zoom'): number =>
    scenes.reduce(
      (n, s) =>
        n +
        (s.effects || []).filter(
          (e) => e.fx === fx && (fx === 'caption' || (isBoxEffect(e) && (e.boxFrac || e.box))),
        ).length,
      0,
    );
  return {
    out,
    durationSec: dur,
    scenes: scenes.length,
    captions: count('caption'),
    highlights: count('highlight'),
    zooms: count('zoom'),
    rendered,
    reused,
  };
}

function probeDur(file: string): Promise<number> {
  return new Promise((res) =>
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      (_e: ExecFileException | null, o: string) => res(+(parseFloat(o) || 0).toFixed(2)),
    ),
  );
}
