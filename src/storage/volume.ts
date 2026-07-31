// Local-disk / Railway-volume storage. Simplest driver: write the MP4 into a
// directory the API also serves over HTTP. Single-node — fine to ship on, but
// it does NOT share across worker replicas, so switch to r2 before you scale
// the worker horizontally (see storage/r2.js).
import fs from 'fs/promises';
import path from 'path';
import { config } from '../config.js';
import type { Storage, ReelSummary } from './index.js';

export function makeVolumeStorage(): Storage {
  const dir = path.resolve(config.storage.dir);
  return {
    driver: 'volume',
    async put(key: string, srcPath: string) {
      await fs.mkdir(path.join(dir, path.dirname(key)), { recursive: true });
      await fs.copyFile(srcPath, path.join(dir, key));
      return `${config.storage.publicBaseUrl.replace(/\/$/, '')}/videos/${key}`;
    },
    // Used by the API to stream volume-stored files back out.
    localPath(key: string) {
      return path.join(dir, key);
    },
    // Pull a stored object back to a local path / read as text (for re-edits).
    async fetch(key: string, destPath: string) {
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      await fs.copyFile(path.join(dir, key), destPath);
    },
    async getText(key: string) {
      return fs.readFile(path.join(dir, key), 'utf8');
    },
    async exists(key: string) {
      try {
        await fs.access(path.join(dir, key));
        return true;
      } catch {
        return false;
      }
    },
    // Remove a stored object (e.g. a temp import upload after it's transcoded).
    async delete(key: string) {
      await fs.rm(path.join(dir, key), { force: true });
    },
    // Enumerate every reel on disk — a job folder is any directory with a
    // manifest (takes.json). Reads light metadata from each for the dashboard
    // list; folders without a manifest (raw scratch dirs) are skipped.
    async list() {
      let entries: import('fs').Dirent[] = [];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return [];
      }
      const reels = await Promise.all(
        entries
          .filter((e) => e.isDirectory())
          .map(async (e) => {
            const id = e.name;
            try {
              const [raw, stat] = await Promise.all([
                fs.readFile(path.join(dir, id, 'takes.json'), 'utf8'),
                fs.stat(path.join(dir, id, 'takes.json')),
              ]);
              // Light manifest fields we surface on the dashboard (takes.json).
              const t: {
                title?: string;
                startUrl?: string;
                masterDurationSec?: number;
                scenes?: unknown;
              } = JSON.parse(raw);
              let hasWalkthrough = false;
              try {
                await fs.access(path.join(dir, id, 'walkthrough.mp4'));
                hasWalkthrough = true;
              } catch {}
              return {
                id,
                title: t.title || '',
                url: t.startUrl || '',
                durationSec: t.masterDurationSec || 0,
                scenes: Array.isArray(t.scenes) ? t.scenes.length : 0,
                updatedAt: Math.round(stat.mtimeMs),
                hasWalkthrough,
              };
            } catch {
              return null;
            } // no manifest → not a reel
          }),
      );
      return reels
        .filter((r): r is ReelSummary => Boolean(r))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    },
  };
}
