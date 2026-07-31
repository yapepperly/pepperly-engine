// TIER-1 RE-EDIT — re-derive a finished video from its persisted artifacts by
// applying edit ops to the manifest (takes.json) and re-running ONLY editFilm.
// No re-shoot, no model calls — seconds. This is the cheap, high-value editing
// path (captions, effect intensity/timing, trims, title). Every render is kept
// as a numbered version so edits are undoable. See the video-editing design.
import fs from 'fs/promises';
import path from 'path';
import { makeJobDir } from './paths.js';
import { editFilmCached } from './edit.js';
import type { SegCacheHooks } from './edit.js';
import { getStorage } from '../storage/index.js';
import type { Storage } from '../storage/index.js';
import { logger } from '../logger.js';
import type {
  Manifest,
  Take,
  Effect,
  CaptionEffect,
  BoxEffect,
  BoxFx,
  EditOp,
  TimelineClip,
  Version,
  ReeditResult,
} from '../types.js';

const log = logger('reedit');

/** Working dir shape handed out by makeJobDir (paths.ts) — inferred, not re-declared. */
type JobPaths = Awaited<ReturnType<typeof makeJobDir>>;

/** reeditJob/reshootJob/revertJob all share this "resolved scene" op shape (any
 * EditOp variant that carries a scene index) — used only to type reqScene generically. */
interface SceneOp {
  op: string;
  scene: number;
}

const findScene = (m: Manifest, n: number): Take | undefined =>
  (m.scenes || []).find((s) => s.scene === n);
const captionOf = (s: Take): CaptionEffect | undefined =>
  (s.effects || []).find((e): e is CaptionEffect => e.fx === 'caption');
/** True for the box-anchored effect kinds (highlight/zoom/blur) — distinguishes from caption at the type level. */
const isBoxEffect = (e: Effect): e is BoxEffect =>
  e.fx === 'highlight' || e.fx === 'zoom' || e.fx === 'blur';
const matchEffect = (s: Take, fx: BoxFx, target?: string): BoxEffect | undefined =>
  (s.effects || []).find(
    (e): e is BoxEffect =>
      isBoxEffect(e) &&
      e.fx === fx &&
      (!target || (e.target || '').toLowerCase().includes(target.toLowerCase())),
  );

// --- TIMELINE (EDL) engine — TIME ops treat the master as raw footage. ---------
// A timeline is an ordered list of MASTER-time clips: play {s,e,speed} | hold
// {at,dur}. Absent in the manifest ⇒ a single 1× clip over the scene window (the
// same trim editFilm applies by default); we materialize that on first time op.
function defaultTimeline(m: Manifest): TimelineClip[] {
  const sc = m.scenes || [];
  const s = Math.max(0, (sc[0]?.startSec ?? m.leadInSec ?? 0.9) - 0.3);
  const e = Math.min(
    m.masterDurationSec || 1e9,
    (sc[sc.length - 1]?.endSec ?? m.masterDurationSec ?? 0) + 0.4,
  );
  return [{ kind: 'play', s: +s.toFixed(3), e: +e.toFixed(3), speed: 1 }];
}
const ensureTimeline = (m: Manifest): TimelineClip[] =>
  (m.timeline = m.timeline?.length ? m.timeline : defaultTimeline(m));
// Ensure a clip boundary exists at master time t (split the play clip spanning t).
function splitAt(tl: TimelineClip[], t: number): TimelineClip[] {
  const out: TimelineClip[] = [];
  for (const c of tl) {
    if (c.kind === 'play' && t > c.s + 1e-4 && t < c.e - 1e-4) {
      out.push({ kind: 'play', s: c.s, e: +t.toFixed(3), speed: c.speed });
      out.push({ kind: 'play', s: +t.toFixed(3), e: c.e, speed: c.speed });
    } else out.push(c);
  }
  return out;
}
const within = (c: TimelineClip, from: number, to: number): boolean =>
  c.kind === 'play' && c.s >= from - 1e-3 && c.e <= to + 1e-3;

// Apply an ordered list of edit ops to a manifest, returning a NEW manifest
// (input untouched) + a human-readable change log. Throws on an op that can't be
// applied (unknown op, missing scene/effect) so the caller/NL-agent gets feedback.
export function applyOps(
  manifest: Manifest,
  ops: EditOp[] = [],
): { manifest: Manifest; changes: string[] } {
  const m = JSON.parse(JSON.stringify(manifest)) as Manifest;
  const changes: string[] = [];
  const reqScene = (op: SceneOp): Take => {
    const s = findScene(m, op.scene);
    if (!s) throw new Error(`op ${op.op}: scene ${op.scene} not found`);
    return s;
  };
  for (const op of ops) {
    switch (op.op) {
      case 'setTitle':
        m.title = op.title;
        changes.push(`title → "${op.title}"`);
        break;
      case 'caption.setText': {
        const c = captionOf(reqScene(op));
        if (!c) throw new Error(`caption.setText: scene ${op.scene} has no caption`);
        c.text = op.text;
        changes.push(`scene ${op.scene} caption → "${op.text}"`);
        break;
      }
      case 'caption.setTiming': {
        const s = reqScene(op);
        const caps = (s.effects || []).filter((e): e is CaptionEffect => e.fx === 'caption');
        // target the specific caption when given its text (a scene may have several)
        const c =
          (op.matchText != null && caps.find((e) => (e.text || '') === op.matchText)) || caps[0];
        if (!c) throw new Error(`caption.setTiming: scene ${op.scene} has no caption`);
        if (op.atSec != null) c.atSec = op.atSec;
        if (op.holdSec != null) c.holdSec = op.holdSec;
        changes.push(`scene ${op.scene} caption timing → at ${c.atSec}+${c.holdSec}`);
        break;
      }
      case 'caption.add': {
        const s = reqScene(op);
        const cap: CaptionEffect = {
          fx: 'caption',
          text: op.text,
          pos: op.pos || 'bottom',
          atSec: op.atSec ?? 0.4,
          holdSec: op.holdSec ?? 3,
        };
        if (Array.isArray(op.posFrac)) {
          cap.posFrac = op.posFrac;
          delete cap.pos;
        } // free placement (drag)
        if (op.scale) cap.scale = +(+op.scale).toFixed(2); // text size (corner drag)
        if (op.color != null) cap.color = op.color; // style
        if (op.bg != null) cap.bg = op.bg;
        if (op.font != null) cap.font = op.font;
        if (op.bgAlpha != null) cap.bgAlpha = op.bgAlpha;
        if (op.bold != null) cap.bold = !!op.bold;
        if (op.italic != null) cap.italic = !!op.italic;
        if (op.underline != null) cap.underline = !!op.underline;
        if (op.strokeColor != null) cap.strokeColor = op.strokeColor;
        if (op.strokeW != null) cap.strokeW = +op.strokeW;
        (s.effects ||= []).push(cap);
        changes.push(`scene ${op.scene} + caption "${op.text}"`);
        break;
      }
      case 'caption.setStyle': {
        // text color / background / font / size / bold
        const s = reqScene(op);
        const caps = (s.effects || []).filter((e): e is CaptionEffect => e.fx === 'caption');
        const c =
          (op.matchText != null && caps.find((e) => (e.text || '') === op.matchText)) || caps[0];
        if (!c) throw new Error(`caption.setStyle: scene ${op.scene} has no caption`);
        if (op.color != null) c.color = op.color;
        if (op.bg != null) c.bg = op.bg;
        if (op.font != null) c.font = op.font;
        if (op.bgAlpha != null) c.bgAlpha = op.bgAlpha;
        if (op.scale != null) c.scale = +(+op.scale).toFixed(2);
        if (op.bold != null) c.bold = !!op.bold;
        if (op.italic != null) c.italic = !!op.italic;
        if (op.underline != null) c.underline = !!op.underline;
        if (op.strokeColor != null) c.strokeColor = op.strokeColor;
        if (op.strokeW != null) c.strokeW = +op.strokeW;
        changes.push(`scene ${op.scene} caption style`);
        break;
      }
      case 'caption.setPos': {
        // reposition a caption: free drag (posFrac) or a band (top/bottom)
        const c = captionOf(reqScene(op));
        if (!c) throw new Error(`caption.setPos: scene ${op.scene} has no caption`);
        if (Array.isArray(op.posFrac) && op.posFrac.length === 2) {
          const [x, y] = op.posFrac.map(Number);
          if (![x, y].every(Number.isFinite)) throw new Error('caption.setPos: invalid posFrac');
          c.posFrac = [Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))].map(
            (n) => +n.toFixed(4),
          ) as [number, number];
          changes.push(`scene ${op.scene} caption → free [${c.posFrac.join(', ')}]`);
          break;
        }
        if (op.pos !== 'top' && op.pos !== 'bottom')
          throw new Error('caption.setPos: needs pos "top"/"bottom" or posFrac [x,y]');
        c.pos = op.pos;
        delete c.posFrac; // snap back to a band clears any free placement
        changes.push(`scene ${op.scene} caption → ${op.pos}`);
        break;
      }
      case 'caption.setSize': {
        // scale a caption's text (drag its corner handle)
        const c = captionOf(reqScene(op));
        if (!c) throw new Error(`caption.setSize: scene ${op.scene} has no caption`);
        const sc = Number(op.scale);
        if (!Number.isFinite(sc) || sc < 0.4 || sc > 3)
          throw new Error('caption.setSize: scale must be 0.4–3');
        c.scale = +sc.toFixed(2);
        changes.push(`scene ${op.scene} caption size → ${c.scale}×`);
        break;
      }
      case 'effect.setIntensity': {
        const e = matchEffect(reqScene(op), op.fx, op.target);
        if (!e)
          throw new Error(
            `effect.setIntensity: scene ${op.scene} has no ${op.fx}${op.target ? ` for "${op.target}"` : ''}`,
          );
        e.intensity = op.intensity;
        changes.push(`scene ${op.scene} ${op.fx} intensity → ${op.intensity}`);
        break;
      }
      case 'effect.setTiming': {
        const e = matchEffect(reqScene(op), op.fx, op.target);
        if (!e) throw new Error(`effect.setTiming: scene ${op.scene} has no ${op.fx}`);
        if (op.atSec != null) e.atSec = op.atSec;
        if (op.holdSec != null) e.holdSec = op.holdSec;
        changes.push(`scene ${op.scene} ${op.fx} timing → at ${e.atSec}+${e.holdSec}`);
        break;
      }
      case 'effect.setBox': {
        // move/resize a highlight or zoom (drag on the frame)
        const e = matchEffect(reqScene(op), op.fx, op.target);
        if (!e)
          throw new Error(
            `effect.setBox: scene ${op.scene} has no ${op.fx}${op.target ? ` for "${op.target}"` : ''}`,
          );
        if (!Array.isArray(op.boxFrac) || op.boxFrac.length !== 4)
          throw new Error('effect.setBox: needs boxFrac [x,y,w,h] in 0–1 fractions');
        const [x, y, w, h] = op.boxFrac.map(Number);
        if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0)
          throw new Error('effect.setBox: invalid boxFrac');
        e.boxFrac = [x, y, w, h].map((n) => +n.toFixed(4)) as [number, number, number, number];
        // keep absolute box in sync when we know the canvas (render reads boxFrac; box is for legacy/zoom math)
        const vp = m.viewport;
        if (vp && vp.w && vp.h)
          e.box = [x * vp.w, y * vp.h, w * vp.w, h * vp.h].map(Math.round) as [
            number,
            number,
            number,
            number,
          ];
        changes.push(
          `scene ${op.scene} ${op.fx} box → [${e.boxFrac.map((n) => n.toFixed(2)).join(', ')}]`,
        );
        break;
      }
      case 'effect.setZoom': {
        // set a numeric punch-in factor on a zoom
        const e = matchEffect(reqScene(op), 'zoom', op.target);
        if (!e)
          throw new Error(
            `effect.setZoom: scene ${op.scene} has no zoom${op.target ? ` for "${op.target}"` : ''}`,
          );
        const z = Number(op.zoom);
        if (!Number.isFinite(z) || z < 1)
          throw new Error('effect.setZoom: zoom must be a number >= 1');
        e.zoom = +z.toFixed(3);
        changes.push(`scene ${op.scene} zoom punch-in → ${e.zoom}×`);
        break;
      }
      case 'effect.setHlStyle': {
        // restyle a highlight (border look / shape / colour)
        const e = matchEffect(reqScene(op), 'highlight', op.target);
        if (!e)
          throw new Error(
            `effect.setHlStyle: scene ${op.scene} has no highlight${op.target ? ` for "${op.target}"` : ''}`,
          );
        if (op.color != null) e.color = op.color;
        if (op.lineStyle != null) e.lineStyle = op.lineStyle;
        if (op.shape != null) e.shape = op.shape;
        if (op.spotlight != null) e.spotlight = op.spotlight;
        changes.push(
          `scene ${op.scene} highlight style → ${e.lineStyle || 'ring'}/${e.shape || 'rounded'}${e.spotlight && e.spotlight !== 'off' ? `/spotlight:${e.spotlight}` : ''}`,
        );
        break;
      }
      case 'effect.remove': {
        const s = reqScene(op);
        const before = (s.effects || []).length;
        s.effects = (s.effects || []).filter(
          (e) =>
            !(
              e.fx === op.fx &&
              (!op.target || (e.target || '').toLowerCase().includes(op.target.toLowerCase()))
            ),
        );
        if (s.effects.length === before)
          throw new Error(`effect.remove: scene ${op.scene} had no matching ${op.fx}`);
        changes.push(`scene ${op.scene} − ${op.fx}${op.target ? ` "${op.target}"` : ''}`);
        break;
      }
      case 'effect.removeOne': {
        // remove ONE specific effect (matched by fx + text/target + atSec)
        const s = reqScene(op);
        const arr = s.effects || [];
        const i = arr.findIndex(
          (e) =>
            e.fx === op.fx &&
            (op.text == null || ((e as CaptionEffect).text || '') === op.text) &&
            (op.target == null || ((e as BoxEffect).target || '') === op.target) &&
            (op.atSec == null || Math.abs((e.atSec || 0) - op.atSec) < 0.05),
        );
        if (i < 0) throw new Error(`effect.removeOne: no matching ${op.fx} in scene ${op.scene}`);
        const [r] = arr.splice(i, 1);
        changes.push(
          `scene ${op.scene} − ${r.fx}${(r as CaptionEffect).text ? ` "${(r as CaptionEffect).text}"` : ''}`,
        );
        break;
      }

      // --- TIME ops (post re-timing of the master — no reshoot) ----------------
      case 'time.setSpeed': {
        // speed up / slow down a master range
        const tl = splitAt(splitAt(ensureTimeline(m), op.from), op.to);
        let n = 0;
        for (const c of tl)
          if (within(c, op.from, op.to) && c.kind === 'play') {
            c.speed = op.speed;
            n++;
          }
        if (!n) throw new Error(`time.setSpeed: no footage in [${op.from}s–${op.to}s]`);
        m.timeline = tl;
        changes.push(`${op.speed}× over [${op.from}s–${op.to}s]`);
        break;
      }
      case 'time.cut': {
        // remove a master range
        let tl = splitAt(splitAt(ensureTimeline(m), op.from), op.to);
        const before = tl.length;
        tl = tl.filter((c) => !within(c, op.from, op.to));
        if (tl.length === before)
          throw new Error(`time.cut: no footage in [${op.from}s–${op.to}s]`);
        m.timeline = tl;
        changes.push(`cut [${op.from}s–${op.to}s]`);
        break;
      }
      case 'time.hold': {
        // freeze a frame for holdSec output seconds
        const tl = splitAt(ensureTimeline(m), op.at);
        const dur = op.holdSec ?? op.dur ?? 1.5;
        const idx = tl.findIndex((c) => c.kind === 'play' && Math.abs(c.e - op.at) < 1e-2);
        const hold: TimelineClip = { kind: 'hold', at: +op.at.toFixed(3), dur };
        if (idx >= 0) tl.splice(idx + 1, 0, hold);
        else tl.unshift(hold);
        m.timeline = tl;
        changes.push(`hold ${dur}s at ${op.at}s`);
        break;
      }
      case 'time.trim': {
        // set overall in/out (master seconds)
        let tl = ensureTimeline(m);
        if (op.startSec != null) tl = splitAt(tl, op.startSec);
        if (op.endSec != null) tl = splitAt(tl, op.endSec);
        const a = op.startSec ?? -1e9,
          b = op.endSec ?? 1e9;
        tl = tl.filter((c) =>
          c.kind === 'hold'
            ? c.at >= a - 1e-3 && c.at <= b + 1e-3
            : c.s >= a - 1e-3 && c.e <= b + 1e-3,
        );
        if (!tl.some((c) => c.kind === 'play'))
          throw new Error('time.trim: range removes all footage');
        m.timeline = tl;
        changes.push(`trim → [${op.startSec ?? 'start'}s–${op.endSec ?? 'end'}s]`);
        break;
      }
      case 'time.reset': {
        // back to the full straight cut
        delete m.timeline;
        changes.push('timeline reset (full master, 1×)');
        break;
      }

      // --- FRAME op: add a Ken-Burns zoom on the master (no reshoot) ------------
      case 'frame.zoom': {
        const s = reqScene(op);
        const sib = (s.effects || []).find(
          (e): e is BoxEffect =>
            isBoxEffect(e) &&
            !!(e.boxFrac || e.box) &&
            (!op.target ||
              (e.target || '').toLowerCase().includes((op.target || '').toLowerCase())),
        );
        // A zoom with no named element (or no box on it) is a whole-frame Ken-Burns
        // punch-in — centre it rather than failing, so "add a zoom to scene 1" works.
        const CENTER_BOX: [number, number, number, number] = [0.2, 0.2, 0.6, 0.6];
        const boxFrac = op.boxFrac || sib?.boxFrac || CENTER_BOX;
        (s.effects ||= []).push({
          fx: 'zoom',
          target: op.target || sib?.target,
          atSec: op.atSec ?? 0.5,
          holdSec: op.holdSec ?? 2,
          intensity: op.intensity || 'medium',
          zoom: op.zoom != null ? Number(op.zoom) : undefined,
          box: op.box || sib?.box,
          boxFrac,
        });
        changes.push(`scene ${op.scene} + zoom${op.target ? ` on "${op.target}"` : ''}`);
        break;
      }

      // --- FRAME op: add a blur region (no reshoot) -----------------------------
      case 'frame.blur': {
        const s = reqScene(op);
        const sib = (s.effects || []).find(
          (e): e is BoxEffect =>
            isBoxEffect(e) &&
            !!(e.boxFrac || e.box) &&
            (!op.target ||
              (e.target || '').toLowerCase().includes((op.target || '').toLowerCase())),
        );
        const boxFrac = op.boxFrac || sib?.boxFrac;
        if (!boxFrac)
          throw new Error(
            `frame.blur: scene ${op.scene} needs a boxFrac (or an existing effect on that target)`,
          );
        (s.effects ||= []).push({
          fx: 'blur',
          target: op.target || sib?.target,
          atSec: op.atSec ?? 0.5,
          holdSec: op.holdSec ?? 2,
          intensity: op.intensity || 'medium',
          box: op.box || sib?.box,
          boxFrac,
        });
        changes.push(`scene ${op.scene} + blur${op.target ? ` on "${op.target}"` : ''}`);
        break;
      }

      // --- FRAME op: add a highlight ring on a region (no reshoot) ---------------
      case 'frame.highlight': {
        const s = reqScene(op);
        const sib = (s.effects || []).find(
          (e): e is BoxEffect =>
            isBoxEffect(e) &&
            !!(e.boxFrac || e.box) &&
            (!op.target ||
              (e.target || '').toLowerCase().includes((op.target || '').toLowerCase())),
        );
        const boxFrac = op.boxFrac || sib?.boxFrac;
        if (!boxFrac)
          throw new Error(
            `frame.highlight: scene ${op.scene} needs a boxFrac (or an existing effect on that target)`,
          );
        (s.effects ||= []).push({
          fx: 'highlight',
          target: op.target || sib?.target,
          atSec: op.atSec ?? 0.5,
          holdSec: op.holdSec ?? 2,
          intensity: op.intensity || 'medium',
          color: op.color,
          lineStyle: op.lineStyle,
          shape: op.shape,
          spotlight: op.spotlight,
          box: op.box || sib?.box,
          boxFrac,
        });
        changes.push(`scene ${op.scene} + highlight${op.target ? ` on "${op.target}"` : ''}`);
        break;
      }

      default:
        throw new Error(`unknown edit op: ${(op as EditOp).op}`);
    }
  }
  return { manifest: m, changes };
}

export async function readJson(storage: Storage, key: string): Promise<unknown> {
  if (!(await storage.exists(key))) return null;
  return JSON.parse(await storage.getText(key));
}
export async function putJson(
  storage: Storage,
  key: string,
  obj: unknown,
  scratchDir: string,
): Promise<string> {
  const tmp = path.join(scratchDir, `_${path.basename(key)}`);
  await fs.writeFile(tmp, JSON.stringify(obj, null, 2));
  return storage.put(key, tmp);
}
// Copy a current artifact to an archive key (storage has no key→key copy, so
// round-trip through the local scratch dir).
export async function archive(
  storage: Storage,
  fromKey: string,
  toKey: string,
  scratchDir: string,
): Promise<void> {
  const tmp = path.join(scratchDir, `_arch_${path.basename(fromKey)}`);
  await storage.fetch(fromKey, tmp);
  await storage.put(toKey, tmp);
}

export async function listVersions(jobId: string): Promise<Version[]> {
  return ((await readJson(getStorage(), `${jobId}/versions.json`)) as Version[] | null) || [];
}

// Re-edit job <jobId> with <ops>: fetch its master + current manifest, apply the
// ops, re-render, and persist the new video + manifest as a NEW numbered version
// (and as the current copy). Returns the new video URL, version, and change log.
export async function reeditJob({
  jobId,
  ops = [],
  label,
}: {
  jobId: string;
  ops?: EditOp[];
  label?: string;
}): Promise<ReeditResult> {
  if (!ops.length) throw new Error('reeditJob: no ops');
  const storage = getStorage();
  const jobPaths: JobPaths = await makeJobDir(`${jobId}`); // fresh working dir (the original was cleaned)

  // Reconstruct the minimum editFilm needs: the current manifest + the master at
  // the path the manifest references (out/takes/master.mp4).
  const takesPath = path.join(jobPaths.dir, 'takes.json');
  await storage.fetch(`${jobId}/takes.json`, takesPath);
  const manifest = JSON.parse(await fs.readFile(takesPath, 'utf8')) as Manifest;
  await storage.fetch(`${jobId}/master.mp4`, path.join(jobPaths.dir, manifest.master!));

  // Seed version history: freeze the current (original) render as v1 the first time.
  let versions = ((await readJson(storage, `${jobId}/versions.json`)) as Version[] | null) || [];
  if (!versions.length) {
    await archive(storage, `${jobId}/walkthrough.mp4`, `${jobId}/v1/walkthrough.mp4`, jobPaths.dir);
    await archive(storage, `${jobId}/takes.json`, `${jobId}/v1/takes.json`, jobPaths.dir);
    versions = [{ v: 1, ts: new Date().toISOString(), changes: ['original'] }];
  }

  const { manifest: edited, changes } = applyOps(manifest, ops);
  await fs.writeFile(takesPath, JSON.stringify(edited, null, 2));
  log.info('applying re-edit', { jobId, ops: ops.length, changes });

  // Segment-cached render: only scenes whose content hash changed re-encode; the
  // rest are pulled from durable storage and stream-copied. Cache persists per job
  // under `<jobId>/segcache/<hash>.mp4` so edits compound (each one only touches its
  // own scene). Falls back to a full single-pass render when ops add an EDL timeline.
  const cacheDir = path.join(jobPaths.dir, 'segcache');
  await fs.mkdir(cacheDir, { recursive: true });
  const hooks: SegCacheHooks = {
    load: async (key: string, dest: string) => {
      await storage.fetch(`${jobId}/segcache/${key}.mp4`, dest);
    },
    save: async (key: string, src: string) => {
      await storage.put(`${jobId}/segcache/${key}.mp4`, src);
    },
  };
  const edit = await editFilmCached({ manifest: edited, jobPaths, cacheDir, hooks });
  log.info('re-edit render', { jobId, rendered: edit.rendered, reused: edit.reused });

  const v = versions.length + 1;
  await storage.put(`${jobId}/v${v}/walkthrough.mp4`, edit.out); // archive this version
  await storage.put(`${jobId}/v${v}/takes.json`, takesPath);
  const videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, edit.out); // update current
  await storage.put(`${jobId}/takes.json`, takesPath);
  versions.push({ v, ts: new Date().toISOString(), changes, label: label || null });
  await putJson(storage, `${jobId}/versions.json`, versions, jobPaths.dir);

  return {
    jobId,
    version: v,
    videoUrl,
    durationSec: edit.durationSec,
    changes,
    versions: versions.length,
  };
}

/** revertJob() result — undo/redo pointer write; not in the shared EditOp/Reshoot
 * result vocabulary in types.ts, so kept local (mirrors the object literally returned). */
interface RevertResult {
  jobId: string;
  revertedTo: number;
  videoUrl: string;
  versions: number;
}

// Undo/redo: make version <v> the current render again (records a new pointer
// entry rather than discarding history).
export async function revertJob({ jobId, v }: { jobId: string; v: number }): Promise<RevertResult> {
  const storage = getStorage();
  const jobPaths: JobPaths = await makeJobDir(`${jobId}`);
  const versions = ((await readJson(storage, `${jobId}/versions.json`)) as Version[] | null) || [];
  if (!versions.find((x) => x.v === v)) throw new Error(`revertJob: version ${v} not found`);
  // Pull version v's files down once, then put them as both the archive-current
  // and the canonical current (the put return value is the public URL).
  const vid = path.join(jobPaths.dir, '_revert.mp4');
  const man = path.join(jobPaths.dir, '_revert.json');
  await storage.fetch(`${jobId}/v${v}/walkthrough.mp4`, vid);
  await storage.fetch(`${jobId}/v${v}/takes.json`, man);
  const videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, vid);
  await storage.put(`${jobId}/takes.json`, man);
  versions.push({
    v: versions.length + 1,
    ts: new Date().toISOString(),
    changes: [`revert → v${v}`],
    revertOf: v,
  });
  await putJson(storage, `${jobId}/versions.json`, versions, jobPaths.dir);
  return { jobId, revertedTo: v, videoUrl, versions: versions.length };
}
