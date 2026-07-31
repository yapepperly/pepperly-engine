// Enqueue a REAL first-time walkthrough request onto the Redis queue and let the worker
// run it end-to-end — exactly what the UI's "New reel" submits. Nothing about any site or
// its credentials is baked in: you pass the URL and a plain-English brief at runtime, and
// any credentials go INSIDE the brief, the same way a real user writes the request.
//
//   node scripts/enqueue-agentic.js <url> "<brief>" [--classic]
//
// e.g. node scripts/enqueue-agentic.js https://example.com "Sign up and create a project"
//
// Defaults to the agentic shoot (self-plans + films live). Pass --classic for the frozen
// scout→screenplay→shoot pipeline instead.
import { getQueue } from '../src/queue.js';

const url = process.argv[2];
const description = process.argv[3];
const agentic = !process.argv.includes('--classic');
if (!url || !description) {
  console.error('usage: enqueue-agentic.js <url> "<brief>" [--classic]');
  process.exit(1);
}

const q = getQueue();
const job = await q.add(
  'walkthrough',
  { url, description, agentic },
  { attempts: 1, removeOnComplete: { age: 60 * 60 * 24 } },
);
console.log('enqueued', { jobId: job.id, url, agentic });
process.exit(0);
