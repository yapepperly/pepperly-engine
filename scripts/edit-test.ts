// Assemble the finished film from takes.json. Usage: node scripts/edit-test.js [jobDir]
import fs from 'fs/promises';
import path from 'path';
import { editFilm } from '../src/pipeline/edit.js';
import type { Manifest } from '../src/types.js';

const jobDir = process.argv[2] || '.jobs/scout-test';
const manifest: Manifest = JSON.parse(await fs.readFile(path.join(jobDir, 'takes.json'), 'utf8'));
// Same shape makeJobDir() produces, built by hand (not via makeJobDir itself —
// that would wipe this already-scouted job dir via its fs.rm(recursive)).
const jobPaths = {
  dir: jobDir,
  targetsPath: path.join(jobDir, 'assets/targets.json'),
  publicDir: path.join(jobDir, 'public'),
  outDir: path.join(jobDir, 'out'),
  reviewDir: path.join(jobDir, 'review'),
};
const r = await editFilm({ manifest, jobPaths });
console.log(`\n=== FINISHED ===\n${r.scenes} scenes · ${r.durationSec}s\n→ ${r.out}`);
