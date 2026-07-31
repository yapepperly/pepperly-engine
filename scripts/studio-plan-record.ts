// Stage 2 proof: PLAN the full flow headlessly, then RECORD the emitted step script.
//   node scripts/studio-plan-record.js "<startUrl>" "<brief>" [jobId]
import path from 'path';
import fs from 'fs/promises';
import { execFile } from 'child_process';
import { planFlow } from '../src/pipeline/studio/planner.js';
import { recordScripted } from '../src/pipeline/studio/recorder.js';
import type { PlannedFlow, RecordResult } from '../src/types.js';

const startUrl = process.argv[2];
const brief = process.argv[3];
const jobId = process.argv[4] || 'studioplan';
if (!startUrl || !brief) {
  console.error('usage: studio-plan-record.js <startUrl> "<brief>" [jobId]');
  process.exit(1);
}
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const viewport = { width: 1512, height: 957 };

const tPlan = Date.now();
console.log('== PLAN (headless) ==', { startUrl });
const plan: PlannedFlow = await planFlow({ brief, startUrl, viewport });
console.log('planned:', {
  steps: plan.steps.length,
  stopReason: plan.stopReason,
  planSec: ((Date.now() - tPlan) / 1000).toFixed(1),
});
console.log(
  'script:\n' +
    plan.steps
      .map(
        (s, i) =>
          `  ${i + 1}. ${s.op} ${s.target || s.url || ''}${s.box ? ' [vision-box]' : ''}${s.secret ? ' [secret]' : ''} — ${s.intent}`,
      )
      .join('\n'),
);

const outDir = path.resolve('./data/videos', jobId, 'take');
const tRec = Date.now();
console.log('\n== RECORD (headless) ==');
const res: RecordResult = await recordScripted({
  steps: plan.steps,
  startUrl,
  outDir,
  viewport,
  headless: true,
});
console.log('recorded:', {
  marks: res.marks.length,
  redactions: res.redactions.length,
  recSec: ((Date.now() - tRec) / 1000).toFixed(1),
});
if (!res.videoPath) {
  console.error('no video was recorded');
  process.exit(1);
}
const videoPath = res.videoPath;

const mp4 = path.resolve('./data/videos', jobId, 'walkthrough.mp4');
await new Promise<void>((resolve, reject) =>
  execFile(
    FFMPEG,
    [
      '-y',
      '-i',
      videoPath,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      mp4,
    ],
    (e) => (e ? reject(e) : resolve()),
  ),
);
const dur = await new Promise<number>((r) =>
  execFile(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mp4],
    (e, o) => r(e ? 0 : parseFloat(o) || 0),
  ),
);
console.log('mp4:', { out: mp4, durationSec: +dur.toFixed(2) });

const framesDir = path.resolve('./data/videos', jobId, 'frames');
await fs.mkdir(framesDir, { recursive: true });
for (const m of res.marks)
  await new Promise<void>((r) =>
    execFile(
      FFMPEG,
      [
        '-y',
        '-ss',
        String(Math.max(0, m.t - 0.2)),
        '-i',
        mp4,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        path.join(framesDir, `${m.name}.jpg`),
      ],
      () => r(),
    ),
  );
console.log('frames:', framesDir);
process.exit(0);
