// Local end-to-end test WITHOUT the queue: runs the full pipeline in-process for
// one URL and prints the resulting video URL. Needs ANTHROPIC_API_KEY set.
//   node scripts/smoke.js https://example.com "emphasize the pricing flow"
import { assertConfig } from '../src/config.js';
import { runJob } from '../src/pipeline/run.js';
import type { JobProgress } from '../src/types.js';

const url = process.argv[2];
const description = process.argv[3] || '';
if (!url) {
  console.error('usage: node scripts/smoke.js <url> [description]');
  process.exit(1);
}

assertConfig('worker');
process.env.KEEP_JOB_DIRS = '1'; // leave artifacts behind for inspection

// runJob's param object and onProgress callback are still untyped in
// src/pipeline/run.ts (mid-conversion elsewhere); pin this call to whatever
// that signature is today rather than guessing which fields it will make
// optional / what shape onProgress ends up with.
const result = await runJob(
  { jobId: `smoke-${Date.now()}`, url, description } as Parameters<typeof runJob>[0],
  ((p: JobProgress) => console.log('  progress:', p)) as Parameters<typeof runJob>[1],
);
console.log('\nDONE:', result);
