// Run the FULL wired pipeline (runJob) once, without Redis/the worker — the same
// code the worker executes per job. Usage:
//   node scripts/run-test.js <url> "<brief>" [jobId]
// On macOS the shoot films the real screen; in the worker container it uses Xvfb.
import { runJob } from '../src/pipeline/run.js';
import type { JobProgress } from '../src/types.js';

const url = process.argv[2] || 'https://pepperly.dev/';
const description =
  process.argv[3] || 'A quick tour of the landing page, ending on the primary call-to-action.';
const jobId = process.argv[4] || 'run-test';

// runJob's param object and onProgress callback are still untyped in
// src/pipeline/run.ts (mid-conversion elsewhere); pin this call to whatever
// that signature is today rather than guessing which fields it will make
// optional / what shape onProgress ends up with.
const result = await runJob(
  { jobId, url, description } as Parameters<typeof runJob>[0],
  ((p: JobProgress) => console.log('  progress', JSON.stringify(p))) as Parameters<
    typeof runJob
  >[1],
);
console.log('\n=== RESULT ===\n' + JSON.stringify(result, null, 2));
