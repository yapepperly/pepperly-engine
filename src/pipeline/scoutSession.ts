// GROUNDING SCOUT for a planning session. Runs in the worker (it needs a real
// browser), explores the page, and writes the site bible to the session's bible key
// so the conversational planner can ask questions grounded in what's actually there.
// This is just the scout stage — no screenplay/shoot. Failure is non-fatal: the
// session falls back to planning from the user's words alone.
import path from 'path';
import { makeJobDir } from './paths.js';
import { scoutSite } from './scout.js';
import { planBrief } from './brief.js';
import { getStorage } from '../storage/index.js';
import { getSession, saveSession, sessionBibleKey } from './planSession.js';
import { logger } from '../logger.js';
import type { PlanSession, ScoutBlocker } from '../types.js';

const log = logger('scout-session');

// src/types.ts mismatch: `PlanSession` has no `scoutBlockers` field, but this is
// the only writer of it (grep shows no reader anywhere in the repo) — extend
// locally rather than edit types.ts.
type SessionWithScoutBlockers = PlanSession & { scoutBlockers?: ScoutBlocker[] };

export interface ScoutSessionResult {
  sessionId: string;
  scoutStatus: PlanSession['scoutStatus'];
  screens?: number;
}

export async function scoutSession({
  sessionId,
}: {
  sessionId: string;
}): Promise<ScoutSessionResult> {
  const session = await getSession(sessionId);
  if (!session) throw new Error(`scoutSession: no session ${sessionId}`);
  const jobPaths = await makeJobDir(`plan-${sessionId}`);
  try {
    // Ground the brief if it's explicit (so the scout walks the named targets); else
    // an adaptive explore. Either way we get an inventory of real elements.
    const briefPlan = await planBrief({ brief: session.description }).catch(() => ({
      explicit: false,
      beats: [],
    }));
    const bible = await scoutSite({
      url: session.url,
      description: session.description,
      jobPaths,
      briefPlan,
    });
    // Persist the bible to the session's bible key for the planner to read.
    await getStorage().put(sessionBibleKey(sessionId), path.join(jobPaths.dir, 'site-bible.json'));
    const fresh = ((await getSession(sessionId)) || session) as SessionWithScoutBlockers;
    fresh.scoutStatus = bible?.blockers?.length ? 'failed' : 'ready';
    fresh.scoutBlockers = bible?.blockers || [];
    await saveSession(fresh);
    log.info('session scouted', {
      sessionId,
      screens: bible?.screens?.length,
      status: fresh.scoutStatus,
    });
    return { sessionId, scoutStatus: fresh.scoutStatus, screens: bible?.screens?.length || 0 };
  } catch (e) {
    const fresh = ((await getSession(sessionId)) || session) as SessionWithScoutBlockers;
    fresh.scoutStatus = 'failed';
    await saveSession(fresh);
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('session scout failed', { sessionId, err: msg.split('\n')[0] });
    return { sessionId, scoutStatus: 'failed' };
  }
}
