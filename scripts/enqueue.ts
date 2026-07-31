// Enqueue one walkthrough job onto the BullMQ queue (the same path the API uses),
// so we can exercise the worker without the HTTP layer. Usage:
//   node scripts/enqueue.js <url> "<brief>"
import { getQueue } from '../src/queue.js';

const url = process.argv[2] || 'https://pepperly.dev/';
const description =
  process.argv[3] || 'A quick tour of the landing page, ending on the primary call-to-action.';

const job = await getQueue().add('walkthrough', { url, description });
console.log('enqueued job', job.id, '→', url);
process.exit(0);
