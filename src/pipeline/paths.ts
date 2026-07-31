// Per-job working directory. Each job gets an isolated copy of the engine + its
// own spec/targets/screenshots, so any number of jobs can render concurrently
// without stepping on each other. The dir lives UNDER the package root so the
// copied engine resolves `remotion`/`react` from the shared node_modules.
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(__dirname, '../..');
const JOBS_ROOT = path.join(PKG_ROOT, '.jobs');

export async function makeJobDir(jobId: string | number) {
  const dir = path.join(JOBS_ROOT, String(jobId));
  await fs.rm(dir, { recursive: true, force: true });
  // public/ holds the scout's screenshots (public/scout/*.png); the rest are
  // working dirs for the shoot/edit. (The old Remotion render path also copied
  // Engine.tsx/Root.tsx/index.ts into src/ here — removed: the recording pipeline
  // never reads them, so we no longer generate per-job .tsx files.)
  for (const sub of ['assets', 'public', 'out', 'review']) {
    await fs.mkdir(path.join(dir, sub), { recursive: true });
  }
  return {
    dir,
    targetsPath: path.join(dir, 'assets/targets.json'),
    publicDir: path.join(dir, 'public'),
    outDir: path.join(dir, 'out'),
    reviewDir: path.join(dir, 'review'),
  };
}

export async function cleanupJobDir(jobId: string | number) {
  await fs.rm(path.join(JOBS_ROOT, String(jobId)), { recursive: true, force: true });
}
