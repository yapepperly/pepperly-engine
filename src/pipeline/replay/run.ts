// 'dom-demo' job — a captured rrweb session becomes a clean guided walkthrough.
//
// The browser extension captures the DOM (rrweb events) and the API stores them at
// `${jobId}/events.json` and enqueues this job. Here we fetch the events, film the
// guided replay headless (recordGuidedReplay), encode to mp4 (editStudio), and drop
// the result into the same `${jobId}/walkthrough.mp4` + `takes.json` layout every
// other reel uses — so the dashboard, editor, share and analytics work unchanged.
import path from 'path';
import fs from 'fs/promises';
import { getStorage } from '../../storage/index.js';
import { makeJobDir, cleanupJobDir } from '../paths.js';
import { STAGES } from '../../queue.js';
import { recordGuidedReplay, inlineRemoteFonts } from './recorder.js';
import { editStudio } from '../studio/edit.js';
import { logger } from '../../logger.js';
import type { JobProgress } from '../../types.js';

const log = logger('dom-demo');

export interface DomDemoRunArgs {
  jobId: string;
  /** Storage key of the captured rrweb events JSON. */
  eventsKey: string;
  title?: string;
  captions?: boolean;
}

export interface DomDemoRunResult {
  videoUrl: string;
  durationSec: number;
  scenes: number;
}

export async function runDomDemoJob(
  { jobId, eventsKey, title }: DomDemoRunArgs,
  onProgress: (p: JobProgress) => void,
): Promise<DomDemoRunResult> {
  const t0 = Date.now();
  const storage = getStorage();
  const jobPaths = await makeJobDir(jobId);
  try {
    onProgress({ stage: STAGES.QUEUED, pct: 2 });

    // 1. fetch the captured session
    const rawEvents = JSON.parse(await storage.getText(eventsKey)) as unknown[];
    if (!Array.isArray(rawEvents) || rawEvents.length < 2) {
      throw new Error('dom-demo: captured events are empty or malformed');
    }

    // 1b. bake remote (CORS-less) web-fonts into the capture ONCE, so the MP4 render
    //     and the interactive embed both replay from the exact same self-contained
    //     events (identical typography, no network at play time).
    const events = await inlineRemoteFonts(rawEvents);
    const eventsPath = path.join(jobPaths.dir, 'events.json');
    await fs.writeFile(eventsPath, JSON.stringify(events));
    await storage.put(`${jobId}/events.json`, eventsPath);

    // 2. film the guided replay (headless Chromium + rrweb + regenerated motion)
    onProgress({ stage: STAGES.SHOOTING, pct: 20 });
    const rec = await recordGuidedReplay({ events, outDir: jobPaths.outDir });

    // 3. encode webm → mp4 (reuse the studio encoder; no timelapse/captions here)
    onProgress({ stage: STAGES.EDITING, pct: 65 });
    const outMp4 = path.join(jobPaths.outDir, 'walkthrough.mp4');
    // Trim the blank lead-in (white shell + player mount + font load), leaving a
    // small margin so we never clip into the first content frames.
    const trimStartSec = Math.max(0, rec.leadInSec - 0.2);
    const ed = await editStudio({ videoPath: rec.videoPath, outPath: outMp4, trimStartSec });

    // 4. manifest (takes.json) — the studio's editable description of the reel.
    //    The editor gates on scenes.length > 0 (a reel with no scenes is stuck on
    //    "Loading video…"), so a continuous recording gets ONE scene spanning the
    //    whole clip. viewport uses the studio's {w,h} shape. Effects are empty —
    //    the user adds captions/zoom/etc. in the editor.
    const takes = {
      title: title || 'Recorded walkthrough',
      startUrl: '',
      viewport: { w: rec.viewport.width, h: rec.viewport.height },
      masterDurationSec: ed.durationSec,
      scenes: [{ scene: 1, startSec: 0, endSec: ed.durationSec, effects: [] }],
      source: 'dom-demo' as const,
    };
    const takesPath = path.join(jobPaths.dir, 'takes.json');
    await fs.writeFile(takesPath, JSON.stringify(takes, null, 2));

    // 5. upload into the standard per-job layout. master.mp4 == walkthrough.mp4
    //    (no separate un-edited master here) so the editor's "Clean" view resolves.
    onProgress({ stage: STAGES.UPLOADING, pct: 90 });
    const videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, ed.out);
    await storage.put(`${jobId}/master.mp4`, ed.out);
    await storage.put(`${jobId}/takes.json`, takesPath);

    const stats = {
      jobId,
      totalSec: +((Date.now() - t0) / 1000).toFixed(1),
      videoDurationSec: ed.durationSec,
      domDemo: true,
    };
    const statsPath = path.join(jobPaths.dir, 'stats.json');
    await fs.writeFile(statsPath, JSON.stringify(stats, null, 2));
    await storage.put(`${jobId}/stats.json`, statsPath);

    onProgress({ stage: STAGES.DONE, pct: 100 });
    log.info('dom-demo done', { jobId, durationSec: ed.durationSec, totalSec: stats.totalSec });
    return { videoUrl, durationSec: ed.durationSec, scenes: 0 };
  } finally {
    await cleanupJobDir(jobId).catch(() => {});
  }
}
