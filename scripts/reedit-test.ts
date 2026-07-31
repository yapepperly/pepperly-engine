// Test the Tier-1 re-edit: apply edit ops to a finished job's manifest and
// re-render (no shoot, no API). Usage:
//   node scripts/reedit-test.js <jobId> '[{"op":"caption.setText","scene":1,"text":"..."}]'
import { reeditJob } from '../src/pipeline/reedit.js';
import type { EditOp } from '../src/types.js';

const jobId = process.argv[2] || '9';
const ops: EditOp[] = process.argv[3]
  ? JSON.parse(process.argv[3])
  : [
      { op: 'caption.setText', scene: 1, text: 'Edited: ship product demos in minutes' },
      { op: 'effect.setIntensity', scene: 5, fx: 'highlight', intensity: 'medium' },
    ];

console.log(`re-editing job ${jobId} with ${ops.length} op(s)…`);
const result = await reeditJob({ jobId, ops });
console.log('\n=== RESULT ===\n' + JSON.stringify(result, null, 2));
