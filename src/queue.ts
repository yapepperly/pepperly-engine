// Shared BullMQ wiring. The API (pepperly-app, separate repo) enqueues; the
// worker consumes. Two queues: the heavy render queue (`walkthrough`) and the
// light LLM-only queue (`pepperly-light`, co-pilot plan turns) that must never
// starve behind a 20-minute render.
import { Queue } from 'bullmq';
import type { ConnectionOptions } from 'bullmq';
import { Redis } from 'ioredis';
import { config } from './config.js';
import type { JobData, Stage } from './types.js';

// BullMQ requires maxRetriesPerRequest=null on the connection it blocks on.
// The instance satisfies BullMQ's ConnectionOptions; the cast bridges a version
// skew between the ioredis we import and the copy bundled with bullmq's types.
export function makeRedis(): ConnectionOptions {
  return new Redis(config.redisUrl, { maxRetriesPerRequest: null }) as unknown as ConnectionOptions;
}

let _queue: Queue<JobData> | undefined;
export function getQueue(): Queue<JobData> {
  if (!_queue) {
    _queue = new Queue<JobData>(config.queueName, { connection: makeRedis() });
  }
  return _queue;
}

let _lightQueue: Queue | undefined;
export function getLightQueue(): Queue {
  if (!_lightQueue) {
    _lightQueue = new Queue(config.lightQueueName, { connection: makeRedis() });
  }
  return _lightQueue;
}

// Job lifecycle stages, surfaced to the client via progress so the UI can show
// "writing the script", "rendering", etc. instead of an opaque spinner.
export const STAGES = {
  QUEUED: 'queued',
  // Film pipeline (scout → screenplay → shoot → edit).
  SCOUTING: 'scouting', // exploring the live site, building the bible
  SCREENWRITING: 'screenwriting', // turning the bible + brief into a shot list
  SHOOTING: 'shooting', // filming the real browser (continuous take)
  EDITING: 'editing', // crop/trim + captions/highlights/zoom + fades
  // Import pipeline (user's own recording → master).
  TRANSCODING: 'transcoding', // normalizing the upload to a clean H.264 master
  ANALYZING: 'analyzing', // vision pass → chapters + captions
  UPLOADING: 'uploading',
  DONE: 'done',
  FAILED: 'failed',
  // Legacy (old screenshot+Remotion pipeline) — kept for back-compat.
  CAPTURING: 'capturing',
  AUTHORING: 'authoring',
  RESOLVING: 'resolving',
  RENDERING: 'rendering',
  REVIEWING: 'reviewing',
} as const satisfies Record<string, Stage>;
