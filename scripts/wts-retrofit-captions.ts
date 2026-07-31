// Retrofit a delivered wts job: strip the burned-in captions by re-rendering on
// the walkthrough-studio side, download the clean master, rebuild takes.json with
// the captions as EDITABLE caption effects, and recomposite walkthrough.mp4 with
// the engine's renderer. Overwrites the job's published artifacts in place.
//   node scripts/wts-retrofit-captions.js <engineJobId>
import path from 'path';
import fs from 'fs/promises';
import { createWriteStream } from 'fs';
import { pipeline as streamPipeline } from 'stream/promises';
import { Readable } from 'stream';
import type { ReadableStream as NodeWebReadableStream } from 'stream/web';
import { execFile } from 'child_process';
import { makeJobDir } from '../src/pipeline/paths.js';
import { editFilm } from '../src/pipeline/edit.js';
import type { Manifest, Take, Effect } from '../src/types.js';

/** The wts editPlan DTO is opaque (Manifest.editPlan: unknown) — this is the
 * subset this retrofit reads/writes. */
interface WtsCaption {
  text?: string;
  from: number;
  to?: number;
}
interface WtsEditPlan {
  captions?: WtsCaption[];
  [k: string]: unknown;
}

const jobId = process.argv[2];
if (!jobId) {
  console.error('usage: wts-retrofit-captions.js <engineJobId>');
  process.exit(1);
}
const BASE = (process.env.WTS_URL || 'http://host.docker.internal:4000/api').replace(/\/$/, '');
const VID_DIR = path.resolve(process.env.STORAGE_DIR || './data/videos', jobId);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const takes: Manifest = JSON.parse(await fs.readFile(path.join(VID_DIR, 'takes.json'), 'utf8'));
const { wtsId } = takes;
const editPlan = takes.editPlan as WtsEditPlan | undefined;
const captions = editPlan?.captions || [];
if (!wtsId) {
  console.error('no wtsId in takes.json — not a wts job');
  process.exit(1);
}
console.log('retrofit', { jobId, wtsId, captions: captions.length });

// 1. strip captions on the service and wait for the re-render
if (captions.length) {
  const patch = await fetch(`${BASE}/videos/${wtsId}/edit-plan`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ editPlan: { ...editPlan, captions: [] } }),
  });
  if (!patch.ok) {
    console.error('PATCH failed', patch.status, await patch.text());
    process.exit(1);
  }
  for (let i = 0; i < 200; i++) {
    const dto = await (await fetch(`${BASE}/videos/${wtsId}`)).json();
    if (dto.stage === 'completed') break;
    if (dto.stage === 'failed') {
      console.error('re-render failed:', dto.error);
      process.exit(1);
    }
    if (i % 10 === 0) console.log('waiting…', dto.stage);
    await sleep(3000);
  }
}

// 2. rebuild the job dir: clean master + manifest with caption effects
const jobPaths = await makeJobDir(jobId);
const masterPath = path.join(jobPaths.dir, 'out', 'takes', 'master.mp4');
await fs.mkdir(path.dirname(masterPath), { recursive: true });
const fileRes = await fetch(`${BASE}/videos/${wtsId}/file`);
if (!fileRes.ok) {
  console.error('download failed', fileRes.status);
  process.exit(1);
}
if (!fileRes.body) {
  console.error('empty response body');
  process.exit(1);
}
// The global fetch Response.body is a DOM ReadableStream; Readable.fromWeb wants
// Node's stream/web ReadableStream. Same shape, different nominal type — bridge it.
await streamPipeline(
  Readable.fromWeb(fileRes.body as unknown as NodeWebReadableStream),
  createWriteStream(masterPath),
);
console.log('clean master:', (await fs.stat(masterPath)).size, 'bytes');

const dims = await new Promise<{ w: number; h: number } | null>((r) =>
  execFile(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      masterPath,
    ],
    (e, o) => {
      const [w, h] = String(o || '')
        .trim()
        .split(',')
        .map(Number);
      r(e || !w ? null : { w, h });
    },
  ),
);
// The filter narrows to BoxEffect[] (fx !== 'caption' excludes CaptionEffect from
// the union); cast back to Effect[] since caption effects are pushed back below.
const scenes = (takes.scenes || []).map((s: Take) => ({
  ...s,
  effects: (s.effects || []).filter((e: Effect) => e.fx !== 'caption') as Effect[],
}));
if (scenes.length) {
  scenes[0].startSec = 0;
  scenes[scenes.length - 1].endSec = takes.masterDurationSec ?? scenes[scenes.length - 1].endSec;
}
for (const c of captions) {
  if (!c?.text || !Number.isFinite(c.from)) continue;
  const sc =
    scenes.find((s) => c.from >= s.startSec && c.from < s.endSec) || scenes[scenes.length - 1];
  if (!sc) continue;
  sc.effects.push({
    fx: 'caption',
    text: c.text,
    pos: 'bottom',
    atSec: +(c.from - sc.startSec).toFixed(2),
    holdSec: +Math.max(1, (c.to ?? c.from + 3) - c.from).toFixed(2),
  });
}
const manifest: Manifest = {
  ...takes,
  viewport: dims || takes.viewport,
  stage: dims
    ? {
        contentBox: { left: 0, top: 0, innerW: dims.w, innerH: dims.h },
        screenLogical: { w: dims.w, h: dims.h },
        scrollbarW: 0,
      }
    : takes.stage,
  master: path.relative(jobPaths.dir, masterPath),
  scenes,
};
await fs.writeFile(path.join(jobPaths.dir, 'takes.json'), JSON.stringify(manifest, null, 2));

// 3. composite with the engine renderer and publish over the old artifacts
const ed = await editFilm({ manifest, jobPaths });
console.log('composited:', ed.durationSec, 'sec,', ed.captions, 'captions');
await fs.copyFile(ed.out, path.join(VID_DIR, 'walkthrough.mp4'));
await fs.copyFile(masterPath, path.join(VID_DIR, 'master.mp4'));
await fs.copyFile(path.join(jobPaths.dir, 'takes.json'), path.join(VID_DIR, 'takes.json'));
console.log('published over', VID_DIR);
process.exit(0);
