// PLANNING SESSION state — the conversation + evolving shot-list for one co-pilot
// session, persisted to storage (`_plan/<id>.json`) so it's shared between the API
// process (which runs the conversation) and the worker (which runs the grounding
// scout + preview shoots). The scout writes the grounded bible to
// `_plan/<id>/site-bible.json`; the session points at it once ready.
import crypto from 'crypto';
import { getStorage } from '../storage/index.js';
import type { Storage } from '../storage/index.js';
import { logger } from '../logger.js';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import type { Bible, PlanSession } from '../types.js';

const log = logger('plan-session');
const keyFor = (id: string): string => `_plan/${id}.json`;
const bibleKeyFor = (id: string): string => `_plan/${id}/site-bible.json`;

async function readJson<T>(storage: Storage, key: string): Promise<T | null> {
  try {
    if (!(await storage.exists(key))) return null;
    return JSON.parse(await storage.getText(key)) as T;
  } catch {
    return null;
  }
}
async function writeJson<T>(storage: Storage, key: string, obj: T): Promise<string> {
  const tmp = path.join(os.tmpdir(), `wr-${key.replace(/[^a-z0-9]+/gi, '_')}-${Date.now()}.json`);
  await fs.writeFile(tmp, JSON.stringify(obj, null, 2));
  const url = await storage.put(key, tmp);
  await fs.rm(tmp, { force: true }).catch(() => {});
  return url;
}

export const sessionBibleKey = bibleKeyFor;

export async function createSession({
  ownerId,
  url,
  description,
}: {
  ownerId: string;
  url: string;
  description?: string | null;
}): Promise<PlanSession> {
  const id = crypto.randomBytes(8).toString('hex');
  const session: PlanSession = {
    id,
    ownerId,
    url,
    description: description || '',
    scoutStatus: 'pending', // pending | ready | failed
    scoutJobId: null,
    history: [], // [{ role:'user'|'assistant', text }]
    beats: [],
    colorScheme: null, // 'dark' | 'light' | null — theme chosen in chat
    status: 'asking', // asking | ready
    createdAt: new Date().toISOString(),
  };
  await writeJson(getStorage(), keyFor(id), session);
  log.info('session created', { id, url });
  return session;
}

export async function getSession(id: string): Promise<PlanSession | null> {
  return readJson<PlanSession>(getStorage(), keyFor(id));
}

export async function saveSession(session: PlanSession): Promise<PlanSession> {
  await writeJson(getStorage(), keyFor(session.id), session);
  return session;
}

// Load the grounded bible the scout wrote for this session (null until ready).
export async function getSessionBible(id: string): Promise<Bible | null> {
  return readJson<Bible>(getStorage(), bibleKeyFor(id));
}
