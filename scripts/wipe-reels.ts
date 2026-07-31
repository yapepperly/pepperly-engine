/**
 * One-shot cutover cleanup — delete all pre-auth reels so production starts clean.
 *
 * The old system stored anonymous, owner-less reels as `data/videos/<jobId>/`
 * directories. Once ownership lands there is no user to attribute them to, so we
 * wipe them rather than orphan them (decided during the production plan).
 *
 * Run once, deliberately: `npm run wipe:reels` (guarded by --yes so it can't fire
 * by accident). Not wired into any normal flow.
 */
import { rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../src/config.js';

async function main(): Promise<void> {
  if (!process.argv.includes('--yes')) {
    console.error('Refusing to wipe without --yes. Run: npm run wipe:reels -- --yes');
    process.exit(1);
  }

  if (config.storage.driver !== 'volume') {
    console.error(
      `[wipe] STORAGE_DRIVER=${config.storage.driver}: wipe the bucket/prefix from your ` +
        `object-storage console instead (the R2/S3 driver has no bulk delete here).`,
    );
    process.exit(1);
  }

  const dir = config.storage.dir;
  let entries: string[] = [];
  try {
    entries = await readdir(dir);
  } catch {
    console.log(`[wipe] nothing to do — ${dir} does not exist.`);
    return;
  }

  for (const name of entries) {
    await rm(join(dir, name), { recursive: true, force: true });
  }
  console.log(`[wipe] removed ${entries.length} reel dir(s) from ${dir}.`);
}

main().catch((err) => {
  console.error('[wipe] failed:', err);
  process.exit(1);
});
