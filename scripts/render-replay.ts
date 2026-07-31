// Standalone test for the guided-replay render path — no Redis/DB/queue needed.
//
//   tsx scripts/render-replay.ts <events.json> [out.mp4]
//
// <events.json> is an rrweb capture exported from the browser extension's replay
// page ("Download JSON"). Produces a smooth guided-walkthrough mp4 so you can
// eyeball the render before wiring it into the job pipeline.
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { recordGuidedReplay } from '../src/pipeline/replay/recorder.js';
import { editStudio } from '../src/pipeline/studio/edit.js';

async function main() {
  const eventsFile = process.argv[2];
  const outMp4 = path.resolve(process.argv[3] || 'guided-replay.mp4');
  if (!eventsFile) {
    console.error('usage: tsx scripts/render-replay.ts <events.json> [out.mp4]');
    process.exit(1);
  }

  const events = JSON.parse(await fs.readFile(eventsFile, 'utf8'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pepperly-replay-'));

  console.log(`recording guided replay (${events.length} events)…`);
  const rec = await recordGuidedReplay({ events, outDir });
  console.log(`recorded ${rec.viewport.width}x${rec.viewport.height} · ${rec.durationSec}s → ${rec.videoPath}`);

  console.log('encoding to mp4…');
  const ed = await editStudio({ videoPath: rec.videoPath, outPath: outMp4 });
  console.log(`done → ${ed.out} (${ed.durationSec}s)`);

  await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
