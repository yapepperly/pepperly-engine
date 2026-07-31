// Shoot the screenplay. Usage: node scripts/shoot-test.js [jobDir] [sceneNum]
// If sceneNum is given, films ONLY that scene (1-based) — handy for first runs.
import fs from 'fs/promises';
import path from 'path';
import { shootFilm } from '../src/pipeline/shoot.js';
import type { Bible, Manifest, Screenplay } from '../src/types.js';

const jobDir = process.argv[2] || '.jobs/scout-test';
const only = process.argv[3] ? parseInt(process.argv[3], 10) : null;

const screenplay: Screenplay = JSON.parse(
  await fs.readFile(path.join(jobDir, 'screenplay.json'), 'utf8'),
);
const bible: Bible = JSON.parse(await fs.readFile(path.join(jobDir, 'site-bible.json'), 'utf8'));
if (only) screenplay.scenes = [screenplay.scenes[only - 1]];

// shootFilm's param + return are still untyped in src/pipeline/shoot.ts
// (mid-conversion elsewhere); its documented contract is Manifest (see types.ts).
const manifest = (await shootFilm({
  screenplay,
  bible,
  jobPaths: { dir: jobDir, outDir: path.join(jobDir, 'out') },
} as Parameters<typeof shootFilm>[0])) as Manifest;

console.log(
  `\n=== MASTER === ${manifest.master} · ${manifest.masterDurationSec}s (continuous, ${manifest.scenes.length} scenes)`,
);
for (const s of manifest.scenes)
  console.log(
    `  scene ${s.scene} [${s.act}] ${s.startSec}s–${s.endSec}s  @${s.screen}  — ${s.intent}`,
  );
console.log('\ntakes.json →', jobDir + '/takes.json');
