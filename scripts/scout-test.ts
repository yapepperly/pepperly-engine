// Test the Scout headlessly. Usage: node scripts/scout-test.js <url> "<brief>"
import { makeJobDir } from '../src/pipeline/paths.js';
import { scoutSite } from '../src/pipeline/scout.js';
import type { Bible } from '../src/types.js';

const url = process.argv[2] || 'https://pepperly.dev/';
const brief = process.argv[3] || 'A quick tour of the landing page that ends on the signup button';
const jobId = process.argv[4] || 'scout-test';

const jobPaths = await makeJobDir(jobId);
const bible: Bible = await scoutSite({ url, description: brief, jobPaths });

console.log('\n=== ROUTE WALKED ===');
for (const r of bible.route)
  console.log(
    `  ${r.step}. [${r.status}] ${r.intent}  (${r.action.type}${r.action.target ? ' → ' + r.action.target : ''})${r.why ? '  ⚠ ' + r.why : ''}`,
  );
console.log('\n=== SCREENS ===');
for (const s of bible.screens)
  console.log(
    `  ${s.id}: ${s.title} — ${s.elements.length} elements, ${s.sections.length} sections, ${s.media.length} media  [${s.url}]`,
  );
console.log('\n=== UNKNOWNS ===', bible.unknowns.length ? bible.unknowns : '(none)');
console.log('\nsite-bible.json →', jobPaths.dir + '/site-bible.json');
