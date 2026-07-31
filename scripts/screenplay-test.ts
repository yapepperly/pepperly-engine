// Build the screenplay from an existing site-bible.json.
// Usage: node scripts/screenplay-test.js [jobDir]
import fs from 'fs/promises';
import path from 'path';
import { writeScreenplay } from '../src/pipeline/screenplay.js';
import type { Bible, Screenplay } from '../src/types.js';

const jobDir = process.argv[2] || '.jobs/scout-test';
const bible: Bible = JSON.parse(await fs.readFile(path.join(jobDir, 'site-bible.json'), 'utf8'));
// writeScreenplay's params + return are still untyped in src/pipeline/screenplay.ts
// (mid-conversion elsewhere); its documented contract is Screenplay (see types.ts).
const sp = (await writeScreenplay({ bible, jobPaths: { dir: jobDir } } as Parameters<
  typeof writeScreenplay
>[0])) as Screenplay;

console.log(
  `\n=== SCREENPLAY: ${sp.title} === (${sp.totalDurationSec}s, ${sp.scenes.length} scenes${sp.revised ? ', revised' : ''})`,
);
for (const [i, s] of sp.scenes.entries()) {
  console.log(`\nSCENE ${i + 1} [${s.act}] @${s.screen} — ${s.intent}  (${s.durationSec}s)`);
  for (const a of s.actions || [])
    console.log(
      `   · ${a.op}${a.target ? ' "' + a.target + '"' : ''}${a.value ? ' = "' + a.value + '"' : ''}${a.box ? ' ✓box' : a.target && ['click', 'moveTo', 'hover', 'scroll', 'type'].includes(a.op) ? ' ✗UNRESOLVED' : ''}`,
    );
  for (const e of s.effects || [])
    console.log(
      `   ◇ fx:${e.fx}${e.text ? ' "' + e.text + '"' : ''}${e.target ? ' →' + e.target : ''}${e.box ? ' ✓box' : e.target ? ' ✗UNRESOLVED' : ''}`,
    );
}
console.log('\n=== SKEPTIC ===', sp.critique?.ok ? 'OK' : 'REVISED', '—', sp.critique?.verdict);
for (const i of sp.critique?.issues || []) console.log(`   [${i.severity}] ${i.note}`);
console.log(
  '\n=== UNRESOLVED ===',
  sp.unresolved?.length ? sp.unresolved : '(none — every target grounded)',
);
console.log('\nscreenplay.json →', jobDir + '/screenplay.json');
