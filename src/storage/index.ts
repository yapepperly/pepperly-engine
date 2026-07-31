// Storage driver selector. The pipeline only ever calls `put(key, srcPath)` and
// gets back a public URL — it never knows or cares which backend is live.
import { config } from '../config.js';
import { makeVolumeStorage } from './volume.js';
import { makeS3Storage } from './r2.js';

/** Light per-reel metadata for the dashboard list (volume driver's list()). */
export interface ReelSummary {
  id: string;
  title: string;
  url: string;
  durationSec: number;
  scenes: number;
  updatedAt: number;
  hasWalkthrough: boolean;
}

/** The storage surface the pipeline/API code against — shared by both drivers. */
export interface Storage {
  driver: string;
  /** Upload a local file under `key`; returns the public URL. */
  put(key: string, srcPath: string): Promise<string>;
  /** Pull a stored object back to a local path (for re-edits). */
  fetch(key: string, destPath: string): Promise<void>;
  /** Read a stored object as UTF-8 text (for re-edits). */
  getText(key: string): Promise<string>;
  exists(key: string): Promise<boolean>;
  /** Volume driver only: absolute on-disk path the API streams files from. */
  localPath?(key: string): string;
  /** Volume driver only: remove a stored object (e.g. a temp import upload). */
  delete?(key: string): Promise<void>;
  /** Volume driver only: enumerate every reel on disk for the dashboard. */
  list?(): Promise<ReelSummary[]>;
}

let _storage: Storage | undefined;
export function getStorage(): Storage {
  if (_storage) return _storage;
  const driver = config.storage.driver;
  if (driver === 'r2' || driver === 's3') _storage = makeS3Storage(driver);
  else _storage = makeVolumeStorage();
  return _storage;
}
