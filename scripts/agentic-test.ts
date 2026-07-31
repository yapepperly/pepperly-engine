// Drive the AGENTIC SHOOT end-to-end on one brief, then edit, without the queue.
//   node scripts/agentic-test.js "<startUrl>" "<brief>"  [jobId]
import path from 'path';
import fs from 'fs/promises';
import { makeJobDir } from '../src/pipeline/paths.js';
import { shootAgenticFilm } from '../src/pipeline/shootAgentic.js';
import { editFilm } from '../src/pipeline/edit.js';
import type { Manifest, Take } from '../src/types.js';

/** shootAgenticFilm's return type deliberately doesn't promote these agentic-only
 * per-scene fields to the shared Take type (see shootAgentic.ts), but the actual
 * scene objects it returns do carry them — this is just diagnostic logging. */
interface AgenticSceneDebug extends Take {
  status: string;
  changed: string | null;
}

const startUrl = process.argv[2];
const brief = process.argv[3];
const jobId = process.argv[4] || 'agentic';
if (!startUrl || !brief) {
  console.error('usage: agentic-test.js <startUrl> "<brief>" [jobId]');
  process.exit(1);
}

const jobPaths = await makeJobDir(jobId);
console.log('== AGENTIC SHOOT ==', { jobId, startUrl });
const manifest = await shootAgenticFilm({ brief, startUrl, jobPaths });
console.log('shot:', {
  scenes: manifest.scenes.length,
  dur: manifest.masterDurationSec,
  stopReason: manifest.stopReason,
});
console.log(
  'scenes:',
  (manifest.scenes as AgenticSceneDebug[])
    .map(
      (s) =>
        `${s.scene}. ${s.intent} [${s.status}${s.changed ? '/' + s.changed : ''}] ${s.state!.url}`,
    )
    .join('\n  '),
);

// shootAgenticFilm's stage.screenLogical is nullable (best-effort screenSize()
// lookup) where Manifest's is always concrete; editFilm only reads it when
// present, so this is a same-shape cast, not a real type change.
const edit = await editFilm({ manifest: manifest as Manifest, jobPaths });
console.log('edited:', { dur: edit.durationSec, captions: edit.captions, out: edit.out });

// publish to the served volume for viewing
const dst = path.resolve(process.env.STORAGE_DIR || './data/videos', jobId);
await fs.mkdir(dst, { recursive: true });
await fs.copyFile(edit.out, path.join(dst, 'walkthrough.mp4'));
await fs
  .copyFile(path.join(jobPaths.dir, 'takes.json'), path.join(dst, 'takes.json'))
  .catch(() => {});
console.log('published:', path.join(dst, 'walkthrough.mp4'));
process.exit(0);
