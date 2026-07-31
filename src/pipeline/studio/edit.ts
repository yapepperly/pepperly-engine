// STUDIO SHOOT — the edit stage (ported from the skill's make-edit.cjs).
// Takes the recorder's webm + scenes/redactions and renders the final MP4 with:
//  • time-warped dead air (scenes report deadSec — page loads / dwells — and the
//    edit plays those stretches at TIMELAPSE_SPEED; captions and redactions are
//    remapped through the same piecewise-linear time map)
//  • pixelated redaction boxes (secret fields — for the window they're on screen)
//  • timed captions from each step's intent (bottom-center, boxed)
// Declarative → one ffmpeg filter graph → one encode.
import path from 'path';
import fs from 'fs/promises';
import { execFile } from 'child_process';
import { logger } from '../../logger.js';
import type { Redaction, RecorderScene } from '../../types.js';

const log = logger('edit-studio');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

const run = (cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 8 << 20 }, (err, so, se) =>
      err ? reject(new Error(`${cmd} failed: ${se?.slice(-400) || err.message}`)) : resolve(so),
    );
  });

// drawtext-safe text (same escapes the skill uses). Newlines are collapsed to a
// space FIRST: the filter graph is written to a line-based -filter_complex_script
// file, so a raw newline in caption text would break out of the drawtext directive
// and inject arbitrary filter lines.
const esc = (t: unknown): string =>
  String(t)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, '’')
    .replace(/:/g, '\\:')
    .replace(/%/g, '\\%');

async function findFont(): Promise<string | null> {
  const candidates = [
    process.env.CAPTION_FONT,
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/dejavu/DejaVuSans.ttf',
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  ].filter((f): f is string => !!f);
  for (const f of candidates) {
    try {
      await fs.access(f);
      return f;
    } catch {
      /* next */
    }
  }
  return null;
}

/** editStudio() args — the recorder's raw take plus the scenes/redactions it recorded. */
export interface EditStudioArgs {
  videoPath: string;
  scenes?: RecorderScene[];
  redactions?: Redaction[];
  outPath: string;
  fps?: number;
  /** Seconds to seek past at the FRONT of the source (drops blank lead-in frames). */
  trimStartSec?: number;
}

/** editStudio() result: rendered file + a few stats for the job summary. */
export interface EditStudioResult {
  out: string;
  durationSec: number;
  captions: number;
  highlights: number;
  zooms: number;
  redactions: number;
}

// ── Dead-air timelapse ─────────────────────────────────────────────────────────
// The recorder measures no-motion waits (page loads, dwells) per scene as deadSec,
// always at the START of the scene. Warp those stretches; keep a real-time head so
// the click result is seen landing and a tail so the reveal isn't clipped.
const DEAD_MIN_SEC = 4; // shorter waits read as natural pacing — leave them
const TIMELAPSE_SPEED = 8;
const WARP_HEAD_SEC = 0.5;
const WARP_TAIL_SEC = 0.4;

/** One source-time slice of the take; speed>1 = timelapse. `to` absent = till EOF. */
interface Segment {
  from: number;
  to?: number;
  speed: number;
}

function buildSegments(scenes: RecorderScene[], duration: number): Segment[] {
  const warps: Required<Segment>[] = [];
  for (const s of scenes || []) {
    const dead = s.deadSec || 0;
    if (dead < DEAD_MIN_SEC) continue;
    const a = s.startSec + WARP_HEAD_SEC;
    const b = Math.min(s.startSec + dead - WARP_TAIL_SEC, duration);
    if (b - a >= 1.5)
      warps.push({ from: +a.toFixed(2), to: +b.toFixed(2), speed: TIMELAPSE_SPEED });
  }
  warps.sort((x, y) => x.from - y.from);
  const segs: Segment[] = [];
  let cur = 0;
  for (const w of warps) {
    if (w.from <= cur + 0.05) continue; // overlapping/duplicate warp — skip
    segs.push({ from: cur, to: w.from, speed: 1 });
    segs.push(w);
    cur = w.to;
  }
  segs.push({ from: cur, speed: 1 }); // open-ended tail: never clip the last frames
  return segs;
}

/** Source-time → final-time mapper for a contiguous segment list. */
function timeMapper(segs: Segment[]): (t: number) => number {
  const acc: { from: number; to: number; speed: number; finalStart: number }[] = [];
  let f = 0;
  for (const s of segs) {
    acc.push({ from: s.from, to: s.to ?? Infinity, speed: s.speed, finalStart: f });
    if (s.to != null) f += (s.to - s.from) / s.speed;
  }
  return (t: number) => {
    for (let i = acc.length - 1; i >= 0; i--) {
      const s = acc[i];
      if (t >= s.from) return +(s.finalStart + (Math.min(t, s.to) - s.from) / s.speed).toFixed(2);
    }
    return +Math.max(0, t).toFixed(2);
  };
}

const probeDuration = (file: string): Promise<number> =>
  new Promise((r) =>
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      (e, o) => r(e ? 0 : parseFloat(o) || 0),
    ),
  );

// { videoPath, scenes, redactions, outPath, fps } → { out, durationSec, captions, redactions }
export async function editStudio({
  videoPath,
  scenes = [],
  redactions = [],
  outPath,
  fps = 30,
  trimStartSec = 0,
}: EditStudioArgs): Promise<EditStudioResult> {
  const font = await findFont();
  // Trim blank lead-in by seeking the input. Only safe when there's no scene-time
  // warping (dom-demo passes no scenes); scripted takes keep source-time offsets.
  const trim = scenes.length === 0 && trimStartSec > 0 ? +trimStartSec.toFixed(2) : 0;
  const srcDur = Math.max(0, (await probeDuration(videoPath)) - trim);
  const segs = srcDur > 0 ? buildSegments(scenes, srcDur) : [{ from: 0, speed: 1 } as Segment];
  const toFinal = timeMapper(segs);

  const lines: string[] = [];
  if (segs.length === 1) {
    lines.push(`[0:v]fps=${fps}[v0];`);
  } else {
    lines.push(`[0:v]split=${segs.length}${segs.map((_, j) => `[i${j}]`).join('')};`);
    segs.forEach((s, j) => {
      const trim = s.to != null ? `trim=${s.from}:${s.to}` : `trim=${s.from}`;
      const pts = s.speed === 1 ? 'setpts=PTS-STARTPTS' : `setpts=(PTS-STARTPTS)/${s.speed}`;
      lines.push(`[i${j}]${trim},${pts}[p${j}];`);
    });
    lines.push(
      `${segs.map((_, j) => `[p${j}]`).join('')}concat=n=${segs.length}:v=1:a=0,fps=${fps}[v0];`,
    );
    const warped = segs.filter((s) => s.speed > 1);
    const saved = warped.reduce((a, s) => a + (s.to! - s.from) * (1 - 1 / s.speed), 0);
    log.info('timelapse', { warps: warped.length, savedSec: +saved.toFixed(1) });
  }
  let cur = 'v0';

  (redactions || []).forEach((r, k) => {
    const bw = Math.max(2, Math.round(r.w / 18));
    const bh = Math.max(2, Math.round(r.h / 12));
    lines.push(`[${cur}]split[rb${k}][rt${k}];`);
    lines.push(
      `[rt${k}]crop=${r.w}:${r.h}:${r.x}:${r.y},scale=${bw}:${bh}:flags=area,scale=${r.w}:${r.h}:flags=neighbor[rp${k}];`,
    );
    // `to` is backfilled by the recorder (field left the screen, or end of take);
    // both ends are remapped from source time into the warped final timeline.
    lines.push(
      `[rb${k}][rp${k}]overlay=${r.x}:${r.y}:enable='between(t,${toFinal(r.from).toFixed(2)},${toFinal(r.to ?? srcDur).toFixed(2)})'[vr${k}];`,
    );
    cur = `vr${k}`;
  });

  // Captions: one per scene intent, shown over that step's window (min 1.6s so it's
  // readable), timed on the FINAL (warped) timeline.
  const caps = (scenes || [])
    .filter((s) => s.intent && s.endSec > s.startSec)
    .map((s) => {
      const from = toFinal(s.startSec);
      return { text: s.intent, from, to: Math.max(toFinal(s.endSec), from + 1.6) };
    });
  if (font && caps.length) {
    const chain = caps
      .map(
        (c) =>
          `drawtext=fontfile='${font}':fontcolor=white:fontsize=30:box=1:boxcolor=black@0.55:boxborderw=14:x=(w-text_w)/2:y=h-78:text='${esc(c.text)}':enable='between(t,${c.from.toFixed(2)},${c.to.toFixed(2)})'`,
      )
      .join(',');
    lines.push(`[${cur}]${chain}[vout]`);
  } else {
    lines.push(`[${cur}]null[vout]`);
    if (!font && caps.length) log.warn('no caption font found — rendering without captions');
  }

  const filterFile = path.join(path.dirname(outPath), 'edit.filter');
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(filterFile, lines.join('\n') + '\n');
  await run(FFMPEG, [
    '-y',
    '-filter_complex_threads',
    '4',
    ...(trim > 0 ? ['-ss', String(trim)] : []),
    '-i',
    videoPath,
    '-filter_complex_script',
    filterFile,
    '-map',
    '[vout]',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '18',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    outPath,
  ]);
  const dur = await probeDuration(outPath);
  log.info('studio edit rendered', {
    out: outPath,
    durationSec: +dur.toFixed(2),
    captions: caps.length,
    redactions: redactions.length,
  });
  return {
    out: outPath,
    durationSec: +dur.toFixed(2),
    captions: caps.length,
    highlights: 0,
    zooms: 0,
    redactions: redactions.length,
  };
}
