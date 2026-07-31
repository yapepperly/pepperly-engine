// TIER-2 RE-SHOOT — for edits that change what the cursor DOES (different click
// target, typed text, dropped scene, different ending). We patch the persisted
// screenplay, re-ground it against the bible (reusing the screenplay stage's
// deterministic grounding + continuity passes — no model call), then re-film.
//
// SCOPE: re-filming the whole walkthrough is wasteful when one scene changed, so
// we re-film only the affected scene(s) into a SEGMENT and SPLICE it back into the
// stored master:
//   • single / range  → re-film [from..to], keep the master's prefix AND suffix.
//   • toEnd           → structural change (remove/reorder) shifts later state, so
//                       re-film [from..last] and keep only the prefix.
//   • full            → fallback (no per-scene seam state recorded, or scene 1).
// Clean seams require the shoot to have recorded per-scene entry state (url/
// scrollY/cursor); jobs filmed before that fall back to a full reshoot.
import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import type { ExecFileException } from 'child_process';
import { makeJobDir } from './paths.js';
import {
  ground,
  fixCameraContinuity,
  fixScrollContinuity,
  applyEndingFix,
  preferContinuousScroll,
} from './screenplay.js';
import { shootFilm } from './shoot.js';
import { editFilm } from './edit.js';
import { readJson, putJson, archive } from './reedit.js';
import { getStorage } from '../storage/index.js';
import type { Storage } from '../storage/index.js';
import { logger } from '../logger.js';
import type {
  Bible,
  Screenplay,
  Scene,
  ScreenplayOp,
  Manifest,
  Take,
  SceneState,
  Version,
  ReshootResult,
  ReshootScopeMode,
} from '../types.js';

const log = logger('reshoot');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const sh = (args: string[]): Promise<string> =>
  new Promise((res, rej) =>
    execFile(
      FFMPEG,
      args,
      { maxBuffer: 1 << 27 },
      (e: ExecFileException | null, o: string, er: string) =>
        e ? rej(new Error((er || e.message).split('\n').slice(-4).join(' '))) : res(o),
    ),
  );
const probeDur = (file: string): Promise<number> =>
  new Promise((r) =>
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      (e: ExecFileException | null, o: string) => r(e ? 0 : parseFloat(o) || 0),
    ),
  );

/** Working dir shape handed out by makeJobDir (paths.ts) — inferred, not re-declared. */
type JobPaths = Awaited<ReturnType<typeof makeJobDir>>;

/** shoot.ts (shootFilm) is not yet migrated — its destructured params carry no
 * annotations, so TS infers `sceneRange`/`entryState` from their `= null` defaults
 * alone (type `null`), rejecting the real call-site values below. Locally re-typed
 * via cast (shoot.ts itself is out of scope for this pass) to match its documented
 * contract: screenplay.js → Manifest (takes.json), scoped by an optional scene range. */
type ShootFilmFn = (args: {
  screenplay: Screenplay;
  bible: Bible;
  jobPaths: JobPaths;
  sceneRange?: [number, number] | null;
  entryState?: SceneState | null;
}) => Promise<Manifest>;
const shootFilmTyped = shootFilm as ShootFilmFn;

/** MISMATCH (src/pipeline/reshoot.ts:88, scopeForOps): the structural check defensively
 * compares o.op against 'scene.reorder', but no such variant exists in the ScreenplayOp
 * union (src/types.ts) — there is no scene-reorder op anywhere in the codebase today.
 * Extended locally so the (currently always-false) check still type-checks; behavior
 * is unchanged since real callers never produce this op. */
type ScreenplayOpExt = ScreenplayOp | { op: 'scene.reorder'; scene: number };

// Apply shot-list ops to a screenplay (clone in, new screenplay + change log out).
export function applyScreenplayOps(
  screenplay: Screenplay,
  bible: Bible,
  ops: ScreenplayOp[] = [],
): { screenplay: Screenplay; changes: string[] } {
  const sp: Screenplay = JSON.parse(JSON.stringify(screenplay));
  const changes: string[] = [];
  const sceneAt = (n: number): Scene => {
    const s = (sp.scenes || [])[n - 1];
    if (!s) throw new Error(`scene ${n} not found`);
    return s;
  };
  const norm = (s?: string | null): string => (s || '').toLowerCase();
  for (const op of ops) {
    switch (op.op) {
      case 'scene.setTypedValue': {
        const s = sceneAt(op.scene);
        const a = (s.actions || []).find(
          (x) => x.op === 'type' && (!op.target || norm(x.target).includes(norm(op.target))),
        );
        if (!a)
          throw new Error(`scene.setTypedValue: scene ${op.scene} has no matching type action`);
        a.value = op.value;
        changes.push(`scene ${op.scene} typed value → "${op.value}"`);
        break;
      }
      case 'scene.setEnding': {
        if (!applyEndingFix(bible, sp, op.target))
          throw new Error(`scene.setEnding: "${op.target}" not found on any screen`);
        changes.push(`ending → "${op.target}"`);
        break;
      }
      case 'scene.setDuration': {
        sceneAt(op.scene).durationSec = op.durationSec;
        changes.push(`scene ${op.scene} duration → ${op.durationSec}s`);
        break;
      }
      case 'scene.remove': {
        sceneAt(op.scene);
        sp.scenes.splice(op.scene - 1, 1);
        changes.push(`removed scene ${op.scene}`);
        break;
      }
      case 'scene.setScrollAlign': {
        // RE-FRAME: change where a scene's scrollThrough lands its target in frame
        // (start=near top / center / end=near bottom). The shoot honors a.align.
        if (!['start', 'center', 'end', 'media'].includes(op.align))
          throw new Error(
            `scene.setScrollAlign: align must be start|center|end|media (got "${op.align}")`,
          );
        const s = sceneAt(op.scene);
        const a = (s.actions || []).find((x) => x.op === 'scrollThrough');
        if (!a)
          throw new Error(`scene.setScrollAlign: scene ${op.scene} has no scrollThrough action`);
        a.align = op.align;
        changes.push(`scene ${op.scene} scroll align → ${op.align}`);
        break;
      }
      case 'scene.addCaption': {
        // Fold a caption onto a scene's effects so it renders in the SAME pass as a
        // re-frame reshoot (one render does both).
        const s = sceneAt(op.scene);
        (s.effects ||= []).push({
          fx: 'caption',
          text: String(op.text).slice(0, 42),
          pos: op.pos === 'top' ? 'top' : 'bottom',
          atSec: 0.3,
          holdSec: 1.8,
        });
        changes.push(`scene ${op.scene} + caption "${String(op.text).slice(0, 42)}"`);
        break;
      }
      default:
        throw new Error(`unknown screenplay op: ${(op as ScreenplayOp).op}`);
    }
  }
  return { screenplay: sp, changes };
}

/** scopeForOps()'s verdict: how much of the master must be re-filmed. */
interface ReshootScope {
  mode: 'toEnd' | 'single' | 'range';
  from: number;
  to: number;
  hasSuffix: boolean;
}

// Decide the minimal re-film window from the ops. Structural ops (remove) shift
// every later scene's state → must re-film to the end. Others are self-contained
// → re-film just the touched scene(s), keeping the master's suffix.
export function scopeForOps(ops: ScreenplayOpExt[], sceneCount: number): ReshootScope {
  const selfContained = [
    'scene.setTypedValue',
    'scene.setEnding',
    'scene.setDuration',
    'scene.setScrollAlign',
    'scene.addCaption',
  ];
  const structural = ops.some(
    (o) => o.op === 'scene.remove' || o.op === 'scene.reorder' || !selfContained.includes(o.op),
  );
  const touched = ops
    .map((o) => (o.op === 'scene.setEnding' ? sceneCount : o.scene))
    .filter((n) => n >= 1);
  const from = touched.length ? Math.min(...touched) : 1;
  if (structural) return { mode: 'toEnd', from, to: sceneCount, hasSuffix: false };
  const to = touched.length ? Math.max(...touched) : sceneCount;
  return { mode: from === to ? 'single' : 'range', from, to, hasSuffix: to < sceneCount };
}

/** The pre-splice suffix range kept from the original master (untouched tail). */
interface SpliceSuffix {
  start: number;
  end: number;
}

// Splice the re-filmed segment into the stored master. All cut points are in
// master/segment seconds; concat re-encodes to a clean continuous file.
export async function spliceMaster({
  originalPath,
  segmentPath,
  prefixEnd,
  segStart,
  segEnd,
  suffix,
  outPath,
}: {
  originalPath: string;
  segmentPath: string;
  prefixEnd: number;
  segStart: number;
  segEnd: number;
  suffix?: SpliceSuffix | null;
  outPath: string;
}): Promise<void> {
  const parts = [
    `[0:v]trim=0:${prefixEnd.toFixed(3)},setpts=PTS-STARTPTS[a]`,
    `[1:v]trim=${segStart.toFixed(3)}:${segEnd.toFixed(3)},setpts=PTS-STARTPTS[b]`,
  ];
  let ins = '[a][b]',
    n = 2;
  if (suffix) {
    parts.push(
      `[0:v]trim=${suffix.start.toFixed(3)}:${suffix.end.toFixed(3)},setpts=PTS-STARTPTS[c]`,
    );
    ins = '[a][b][c]';
    n = 3;
  }
  const fc = `${parts.join(';')};${ins}concat=n=${n}:v=1:a=0[out]`;
  await sh([
    '-y',
    '-filter_complex_threads',
    '4',
    '-i',
    originalPath,
    '-i',
    segmentPath,
    '-filter_complex',
    fc,
    '-map',
    '[out]',
    '-r',
    '30',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'veryfast',
    '-crf',
    '18',
    outPath,
  ]);
}

// Recompute scene boundary timestamps for the spliced timeline.
export function recomputeBoundaries(
  orig: Manifest,
  seg: Manifest,
  from: number,
  to: number,
  hasSuffix: boolean,
): { boundaries: Take[]; cuts: { prefixEnd: number; segStart: number; segEnd: number } } {
  const o = orig.scenes;
  const prefixEnd = o[from - 1].startSec; // where scene `from` began in the master
  const segStart = seg.scenes[0].startSec; // segment lead-in cut point
  const segEnd = seg.scenes[seg.scenes.length - 1].endSec;
  const out: Take[] = [];
  for (let k = 0; k < from - 1; k++) out.push(o[k]); // unchanged prefix scenes
  for (const s of seg.scenes)
    out.push({
      ...s,
      startSec: +(prefixEnd + (s.startSec - segStart)).toFixed(2),
      endSec: +(prefixEnd + (s.endSec - segStart)).toFixed(2),
    });
  if (hasSuffix) {
    const shift = +(prefixEnd + (segEnd - segStart) - o[to - 1].endSec).toFixed(3);
    for (let k = to; k < o.length; k++)
      out.push({
        ...o[k],
        startSec: +(o[k].startSec + shift).toFixed(2),
        endSec: +(o[k].endSec + shift).toFixed(2),
      });
  }
  return { boundaries: out, cuts: { prefixEnd, segStart, segEnd } };
}

async function persistVersion(
  storage: Storage,
  jobId: string,
  {
    videoPath,
    takesPath,
    screenplayPath,
    masterPath,
    changes,
    label,
    reshoot,
  }: {
    videoPath: string;
    takesPath: string;
    screenplayPath?: string | null;
    masterPath?: string | null;
    changes: string[];
    label?: string;
    reshoot?: boolean;
  },
  scratchDir: string,
): Promise<{ v: number; videoUrl: string }> {
  let versions = ((await readJson(storage, `${jobId}/versions.json`)) as Version[] | null) || [];
  if (!versions.length) {
    await archive(storage, `${jobId}/walkthrough.mp4`, `${jobId}/v1/walkthrough.mp4`, scratchDir);
    await archive(storage, `${jobId}/takes.json`, `${jobId}/v1/takes.json`, scratchDir);
    versions = [{ v: 1, ts: new Date().toISOString(), changes: ['original'] }];
  }
  const v = versions.length + 1;
  await storage.put(`${jobId}/v${v}/walkthrough.mp4`, videoPath);
  await storage.put(`${jobId}/v${v}/takes.json`, takesPath);
  const videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, videoPath);
  await storage.put(`${jobId}/takes.json`, takesPath);
  if (masterPath) await storage.put(`${jobId}/master.mp4`, masterPath);
  if (screenplayPath) await storage.put(`${jobId}/screenplay.json`, screenplayPath);
  versions.push({
    v,
    ts: new Date().toISOString(),
    changes,
    label: label || null,
    reshoot: !!reshoot,
  });
  await putJson(storage, `${jobId}/versions.json`, versions, scratchDir);
  return { v, videoUrl };
}

export async function reshootJob({
  jobId,
  screenplayOps = [],
  label,
}: {
  jobId: string;
  screenplayOps?: ScreenplayOp[];
  label?: string;
}): Promise<ReshootResult> {
  if (!screenplayOps.length) throw new Error('reshootJob: no ops');
  const storage = getStorage();
  const jobPaths: JobPaths = await makeJobDir(`${jobId}`);

  const screenplay = (await readJson(storage, `${jobId}/screenplay.json`)) as Screenplay | null;
  const bible = (await readJson(storage, `${jobId}/site-bible.json`)) as Bible | null;
  const origManifest = (await readJson(storage, `${jobId}/takes.json`)) as Manifest | null;
  if (!screenplay || !bible || !origManifest)
    throw new Error(
      'reshootJob: screenplay.json/site-bible.json/takes.json not persisted for this job',
    );

  const { screenplay: edited, changes } = applyScreenplayOps(screenplay, bible, screenplayOps);
  ground(bible, edited);
  // No navigation-click enforcement needed: spine-authored screenplays already
  // carry the proven functional clicks (the spine is authoritative at authoring).
  preferContinuousScroll(edited);
  fixCameraContinuity(edited);
  fixScrollContinuity(edited);
  ground(bible, edited);
  await fs.writeFile(path.join(jobPaths.dir, 'screenplay.json'), JSON.stringify(edited, null, 2));

  // Can we scope? Need per-scene seam state on the affected scene, and not the
  // very first scene (scene 1's "prefix" is empty → just full).
  const scope = scopeForOps(screenplayOps, edited.scenes.length);
  const haveSeamState = !!(
    origManifest.scenes?.[scope.from - 1]?.state &&
    scope.from > 1 &&
    origManifest.scenes.length === screenplay.scenes.length
  ); // structure must still match
  log.info('re-shooting', {
    jobId,
    ops: screenplayOps.length,
    changes,
    scope: haveSeamState ? scope.mode : 'full',
    from: scope.from,
    to: scope.to,
  });

  let newMasterPath: string, newManifest: Manifest;
  if (!haveSeamState) {
    // FULL reshoot — film everything fresh.
    const m = await shootFilmTyped({ screenplay: edited, bible, jobPaths });
    newMasterPath = path.join(jobPaths.dir, m.master!);
    newManifest = m;
  } else {
    // SCOPED reshoot — film only [from..to] with the recorded entry state, then
    // splice into the stored master.
    const entryState = origManifest.scenes[scope.from - 1].state;
    const segPaths: JobPaths = await makeJobDir(`${jobId}-seg`);
    const seg = await shootFilmTyped({
      screenplay: edited,
      bible,
      jobPaths: segPaths,
      sceneRange: [scope.from, scope.to],
      entryState,
    });

    const origMasterPath = path.join(jobPaths.dir, 'master-orig.mp4');
    await storage.fetch(`${jobId}/master.mp4`, origMasterPath);
    const segMasterPath = path.join(segPaths.dir, seg.master!);

    const { boundaries, cuts } = recomputeBoundaries(
      origManifest,
      seg,
      scope.from,
      scope.to,
      scope.hasSuffix,
    );
    newMasterPath = path.join(jobPaths.dir, 'out', 'takes', 'master.mp4');
    await fs.mkdir(path.dirname(newMasterPath), { recursive: true });
    await spliceMaster({
      originalPath: origMasterPath,
      segmentPath: segMasterPath,
      prefixEnd: cuts.prefixEnd,
      segStart: cuts.segStart,
      segEnd: cuts.segEnd,
      suffix: scope.hasSuffix
        ? { start: origManifest.scenes[scope.to - 1].endSec, end: origManifest.masterDurationSec! }
        : null,
      outPath: newMasterPath,
    });
    newManifest = {
      ...origManifest,
      master: path.relative(jobPaths.dir, newMasterPath),
      masterDurationSec: +(await probeDur(newMasterPath)).toFixed(2),
      scenes: boundaries,
    };
    await fs.writeFile(path.join(jobPaths.dir, 'takes.json'), JSON.stringify(newManifest, null, 2));
  }

  const edit = await editFilm({ manifest: newManifest, jobPaths });
  const { v, videoUrl } = await persistVersion(
    storage,
    jobId,
    {
      videoPath: edit.out,
      takesPath: path.join(jobPaths.dir, 'takes.json'),
      screenplayPath: path.join(jobPaths.dir, 'screenplay.json'),
      masterPath: newMasterPath,
      changes,
      label,
      reshoot: true,
    },
    jobPaths.dir,
  );

  return {
    jobId,
    version: v,
    videoUrl,
    durationSec: edit.durationSec,
    changes,
    reshoot: true,
    scope: (haveSeamState ? scope.mode : 'full') as ReshootScopeMode,
  };
}
