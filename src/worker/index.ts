// The WORKER — the whole engine process. Pulls jobs off Redis and runs the full
// pipeline. This is the only CPU/RAM-heavy service — scale throughput by running
// more replicas of THIS (the API in pepperly-app stays a single cheap process).
// Keep WORKER_CONCURRENCY low; one render already saturates a couple of cores.
//
// Two BullMQ workers live in this process:
//   • heavy (`walkthrough` queue) — browser/ffmpeg renders, concurrency 1-ish.
//   • light (`pepperly-light` queue) — co-pilot plan turns (one LLM call, I/O
//     bound), so a chat turn never waits behind a 20-minute render.
import { Worker, UnrecoverableError } from 'bullmq';
import type { Prisma } from '@prisma/client';
import { config, assertConfig } from '../config.js';
import { makeRedis } from '../queue.js';
import { runJob } from '../pipeline/run.js';
import { runDomDemoJob } from '../pipeline/replay/run.js';
import { reeditJob } from '../pipeline/reedit.js';
import { reshootJob } from '../pipeline/reshoot.js';
import { importJob } from '../pipeline/importVideo.js';
import { directEdit, planEdit } from '../pipeline/director.js';
import { scoutSession } from '../pipeline/scoutSession.js';
import { getSession, saveSession, getSessionBible } from '../pipeline/planSession.js';
import { planTurn } from '../pipeline/planner.js';
import { withJobLog } from '../pipeline/joblog.js';
import { getStorage } from '../storage/index.js';
import { markReelStatus } from '../db/reels.js';
import { STAGES } from '../queue.js';
import { logger } from '../logger.js';
import type {
  JobData,
  JobName,
  JobProgress,
  WalkthroughJobData,
  EditJobData,
  ReshootJobData,
  DirectJobData,
  PlanJobData,
  ImportJobData,
  PlanScoutJobData,
  DomDemoJobData,
} from '../types.js';

assertConfig('worker');
const log = logger('worker');
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Reel-creating job names — their id IS a reel row (created by the API at enqueue). */
const isReelJob = (name: string): boolean =>
  name === 'walkthrough' || name === 'import' || name === 'dom-demo';

/**
 * After a reel finishes, patch its DB row from the freshly-written manifest so the
 * dashboard reflects real duration/scenes/title without a filesystem scan. Mirrors
 * the fields volume.list() used to read from takes.json.
 */
async function patchReelMetaOnDone(jobId: string, finalDurationSec?: number): Promise<void> {
  const storage = getStorage();
  let meta: { durationSec?: number; scenes?: number; title?: string } = {};
  try {
    const t = JSON.parse(await storage.getText(`${jobId}/takes.json`)) as {
      title?: string;
      masterDurationSec?: number;
      scenes?: unknown;
    };
    meta = {
      title: t.title || undefined,
      // Prefer the SHIPPED video's duration (pipeline result) — the master runs
      // ~0.5-1s longer (lead-in/tail pads the edit trims), and that gap showed
      // up as "0:14 / 0:15" in the player.
      durationSec: finalDurationSec || t.masterDurationSec || 0,
      scenes: Array.isArray(t.scenes) ? t.scenes.length : 0,
    };
  } catch {
    /* no manifest — leave metadata as-is, still mark done */
  }
  // Generation statistics (render wall-clock, per-phase timing, token usage) —
  // persisted on the row so the dashboard/API can show them without S3 reads.
  let stats: Prisma.InputJsonObject | undefined;
  try {
    stats = JSON.parse(await storage.getText(`${jobId}/stats.json`)) as Prisma.InputJsonObject;
  } catch {
    /* imports and older jobs have no stats.json */
  }
  const hasWalkthrough = await storage.exists(`${jobId}/walkthrough.mp4`).catch(() => false);
  // Flat cost columns alongside the full breakdown in meta.
  const tok = (stats?.tokens ?? {}) as Record<string, number | undefined>;
  const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);
  await markReelStatus(jobId, {
    status: STAGES.DONE,
    hasWalkthrough,
    error: null,
    ...meta,
    ...(stats
      ? {
          meta: { stats },
          genSeconds: num(stats.totalSec),
          tokensInput: num(tok.input),
          tokensCacheRead: num(tok.cacheRead),
          tokensCacheCreate: num(tok.cacheCreate),
          tokensOutput: num(tok.output),
          tokensTotal: num(tok.total),
        }
      : {}),
  });
}

// The queue payload seen as one loose bag: the processor dispatches on job.name,
// but the shared `d` below is read across branches (log line + per-branch args),
// so type it as the intersection of every variant's optional fields.
type AnyJobData = Partial<WalkthroughJobData> &
  Partial<EditJobData> &
  Partial<ReshootJobData> &
  Partial<DirectJobData> &
  Partial<PlanJobData> &
  Partial<ImportJobData> &
  Partial<PlanScoutJobData> &
  Partial<DomDemoJobData>;

const worker = new Worker<JobData, unknown, JobName>(
  config.queueName,
  async (job) => {
    // Dispatch by job name: the original walkthrough, or an edit/reshoot/NL-edit
    // of an existing one. Edits reference the source job's persisted artifacts.
    const d = (job.data || {}) as AnyJobData;
    log.info('processing', { jobId: job.id, kind: job.name, source: d.sourceJobId, url: d.url });
    let result;
    try {
      // Post-render ops on an existing job append their log lines to that job's
      // job.log artifact (dated section per op) — same forensic record runJob keeps
      // for the original walkthrough. plan-scout has no jobId, so it stays unlogged.
      // Each branch reads the payload as its specific variant; the dispatch on
      // job.name guarantees the shape the enqueuer wrote.
      if (job.name === 'edit') {
        const e = job.data as EditJobData;
        result = await withJobLog(
          { jobId: e.sourceJobId, kind: `edit${e.label ? ` (${e.label})` : ''}` },
          () => reeditJob({ jobId: e.sourceJobId, ops: e.ops, label: e.label }),
        );
      } else if (job.name === 'import') {
        const im = job.data as ImportJobData;
        result = await withJobLog({ jobId: job.id!, kind: 'import' }, () =>
          importJob(
            { jobId: job.id, uploadKey: im.uploadKey, title: im.title, aiCaptions: im.aiCaptions },
            (p: JobProgress) => job.updateProgress(p),
          ),
        );
      } else if (job.name === 'reshoot') {
        const rs = job.data as ReshootJobData;
        result = await withJobLog(
          { jobId: rs.sourceJobId, kind: `reshoot${rs.label ? ` (${rs.label})` : ''}` },
          () => reshootJob({ jobId: rs.sourceJobId, screenplayOps: rs.ops, label: rs.label }),
        );
      } else if (job.name === 'direct') {
        const dr = job.data as DirectJobData;
        result = await withJobLog(
          { jobId: dr.sourceJobId, kind: `direct "${(dr.instruction || '').slice(0, 60)}"` },
          () => directEdit({ jobId: dr.sourceJobId, instruction: dr.instruction }),
        );
      } else if (job.name === 'plan') {
        const pl = job.data as PlanJobData;
        result = await withJobLog(
          { jobId: pl.sourceJobId, kind: `plan "${(pl.instruction || '').slice(0, 60)}"` },
          () => planEdit({ jobId: pl.sourceJobId, instruction: pl.instruction }),
        );
      } else if (job.name === 'plan-scout') {
        const ps = job.data as PlanScoutJobData;
        result = await scoutSession({ sessionId: ps.sessionId });
      } else if (job.name === 'dom-demo') {
        const dd = job.data as DomDemoJobData;
        result = await withJobLog({ jobId: job.id!, kind: 'dom-demo' }, () =>
          runDomDemoJob(
            { jobId: job.id!, eventsKey: dd.eventsKey, title: dd.title, captions: dd.captions },
            (p: JobProgress) => job.updateProgress(p),
          ),
        );
      } else {
        const w = job.data as WalkthroughJobData;
        result = await runJob(
          {
            jobId: job.id!,
            url: w.url,
            description: w.description,
            beats: w.beats,
            steps: w.steps,
            planSessionId: w.planSessionId,
            colorScheme: w.colorScheme,
            agentic: w.agentic,
            mode: w.mode,
            cursorStyle: w.cursorStyle,
            captions: w.captions,
            sample: w.sample,
          },
          (p: JobProgress) => job.updateProgress(p),
        );
      }
    } catch (e) {
      // Mark the reel failed so the dashboard shows it (BullMQ's failed record
      // expires in 7 days; the DB row is the durable status).
      if (isReelJob(job.name) && job.id) {
        await markReelStatus(job.id, { status: STAGES.FAILED, error: errMsg(e) }).catch(() => {});
      }
      // A blocker (e.g. the brief loops the navigator) is a user-fixable problem,
      // not a transient fault — fail it for good so BullMQ doesn't burn a retry
      // re-running the whole scout to hit the same wall.
      const err = e as Error & { blocker?: unknown };
      if (err.blocker) throw new UnrecoverableError(err.message);
      throw e;
    }
    if (isReelJob(job.name) && job.id) {
      const finalDur = (result as { durationSec?: number } | undefined)?.durationSec;
      await patchReelMetaOnDone(job.id, finalDur).catch((e) =>
        log.error('reel meta update failed', { jobId: job.id, err: errMsg(e) }),
      );
    }
    log.info('completed', { jobId: job.id, kind: job.name, ...result });
    return result;
  },
  {
    connection: makeRedis(),
    concurrency: config.workerConcurrency,
    // A walkthrough can take minutes; don't let BullMQ consider it stalled.
    lockDuration: 15 * 60 * 1000,
    // maxStalledCount:0 — if the worker dies mid-job (e.g. a rebuild/restart, or a
    // crash), FAIL that job rather than silently re-running the whole 20-min pipeline
    // 15 min later. Auto-resurrection produced "zombie" reruns that clogged the worker
    // every time the image was redeployed. A genuinely needed rerun is an explicit
    // re-enqueue, not a surprise.
    maxStalledCount: 0,
  },
);

worker.on('failed', (job, err) => log.error('job failed', { jobId: job?.id, err: err?.message }));
worker.on('error', (err) => log.error('worker error', { err: err?.message }));

// ── LIGHT worker: co-pilot plan turns ─────────────────────────────────────────
// One conversation turn: load the session, append the user message, run the
// planner LLM (grounded by the scout bible if ready), save, and return the turn
// payload — the API awaits this result and relays it as the HTTP response.
// I/O-bound (a single Claude call), so it co-runs fine with a heavy render.
const lightWorker = new Worker(
  config.lightQueueName,
  async (job) => {
    if (job.name !== 'plan-turn') throw new Error(`unknown light job: ${job.name}`);
    const { sessionId, text } = job.data as { sessionId: string; text: string };
    const session = await getSession(sessionId);
    if (!session) throw new UnrecoverableError(`plan-turn: session ${sessionId} not found`);
    const bible = await getSessionBible(session.id); // null until the scout finishes
    session.history.push({ role: 'user', text });
    const turn = await planTurn({
      bible,
      url: session.url,
      description: session.description,
      scoutStatus: session.scoutStatus,
      history: session.history.slice(0, -1),
      userText: text,
    });
    session.history.push({ role: 'assistant', text: turn.reply });
    // On a failed turn (malformed model output) PRESERVE the prior shot-list +
    // status rather than wiping it — the user can just retry their message.
    if (turn.ok) {
      session.beats = turn.beats;
      session.status = turn.status;
      if (turn.colorScheme) session.colorScheme = turn.colorScheme;
    }
    await saveSession(session);
    return {
      reply: turn.reply,
      beats: session.beats,
      status: session.status,
      colorScheme: session.colorScheme || null,
      scoutStatus: session.scoutStatus,
    };
  },
  {
    connection: makeRedis(),
    concurrency: Number(process.env.LIGHT_WORKER_CONCURRENCY) || 4,
    lockDuration: 2 * 60 * 1000,
  },
);

lightWorker.on('failed', (job, err) =>
  log.error('light job failed', { jobId: job?.id, err: err?.message }),
);
lightWorker.on('error', (err) => log.error('light worker error', { err: err?.message }));

const shutdown = async () => {
  log.info('shutting down');
  await Promise.allSettled([worker.close(), lightWorker.close()]);
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

log.info('worker up', {
  concurrency: config.workerConcurrency,
  queue: config.queueName,
  lightQueue: config.lightQueueName,
});
