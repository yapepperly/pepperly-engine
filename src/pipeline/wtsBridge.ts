// WALKTHROUGH-STUDIO BRIDGE — delegate the whole video generation to the
// walkthrough-studio service (~/work/walkthrough-studio: NestJS api + worker,
// the productized version of the walkthrough-video skill). The engine keeps its
// public API/queue/storage contracts; this bridge is just a client:
//   POST /api/videos {url, description} → poll GET /api/videos/:id (stage) →
//   download /api/videos/:id/file → hand the MP4 back to runJob to persist.
//
// The engine worker runs in Docker; the studio API runs on the host, so the
// default base URL goes through host.docker.internal.
import path from 'path';
import fs from 'fs/promises';
import { createWriteStream } from 'fs';
import { pipeline as streamPipeline } from 'stream/promises';
import { Readable } from 'stream';
import { logger } from '../logger.js';
import { STAGES } from '../queue.js';
import type { ColorScheme, CursorStyle, Stage } from '../types.js';

const log = logger('wts-bridge');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const BASE = (process.env.WTS_URL || 'http://host.docker.internal:4000/api').replace(/\/$/, '');

// ── walkthrough-studio HTTP DTOs — external service, not in src/types.ts ─────

/** One burned-in caption the service composited (mapped to a caption EFFECT here). */
interface WtsCaption {
  text: string;
  from: number;
  to: number;
}

/** One burned-in redaction (pixelation) the service composited (mapped to a blur effect). */
interface WtsRedaction {
  x: number;
  y: number;
  w: number;
  h: number;
  from: number;
  to?: number;
  style?: string;
}

/** A named timeline mark the service recorded (scene boundary). */
interface WtsMark {
  name: string;
  t: number;
}

/** Opaque non-destructive edit-plan DTO the service round-trips; we only touch captions/redactions. */
interface WtsEditPlan {
  captions?: WtsCaption[];
  redactions?: WtsRedaction[];
  [key: string]: unknown;
}

/** Agent generation stats the service reports (surfaced in the Studio TopBar). */
interface WtsAgentStats {
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  turns?: number;
  agentSeconds?: number;
  phaseSeconds?: Record<string, number> | null;
  recordRuns?: number | null;
}

/** GET /videos/:id response shape. */
interface WtsVideoDto {
  id: string;
  stage: string;
  fileUrl?: string;
  error?: string;
  durationSeconds?: number;
  marks?: WtsMark[];
  editPlan?: WtsEditPlan | null;
  warnings?: string[];
  stats?: WtsAgentStats | null;
}

/** An error surfaced from a failed wts job, carrying a blocker for the run's failure report. */
interface WtsJobError extends Error {
  blocker?: { type: string; reason: string; message: string };
}

// walkthrough-studio stage → engine stage + rough percent for the UI progress bar.
const STAGE_MAP: Record<string, [Stage, number]> = {
  queued: [STAGES.QUEUED, 5],
  scouting: [STAGES.SCOUTING, 15],
  planning: [STAGES.SCREENWRITING, 30],
  recording: [STAGES.SHOOTING, 55],
  verifying: [STAGES.SHOOTING, 70],
  editing: [STAGES.EDITING, 80],
  rendering: [STAGES.EDITING, 88],
};

async function api(pathname: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`${BASE}${pathname}`, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(
      `walkthrough-studio ${init?.method || 'GET'} ${pathname} → ${res.status}: ${body.slice(0, 300)}`,
    );
  }
  return res;
}

/** Progress callback shape shared with runJob's onProgress. */
export type WtsOnProgress = (p: { stage: Stage; pct: number }) => void;

// Poll a wts video until it reaches a terminal stage, reporting stage changes.
async function waitTerminal(
  wtsId: string,
  {
    timeoutMs,
    onProgress,
    from = null,
  }: { timeoutMs: number; onProgress: WtsOnProgress; from?: string | null },
): Promise<WtsVideoDto> {
  const t0 = Date.now();
  let dto: WtsVideoDto,
    lastStage = from;
  while (true) {
    if (Date.now() - t0 > timeoutMs)
      throw new Error(
        `walkthrough-studio job ${wtsId} timed out after ${Math.round(timeoutMs / 1000)}s (stage ${lastStage})`,
      );
    dto = (await (await api(`/videos/${wtsId}`)).json()) as WtsVideoDto;
    if (dto.stage !== lastStage) {
      lastStage = dto.stage;
      log.info('wts stage', { wtsId, stage: dto.stage });
      const m = STAGE_MAP[dto.stage];
      if (m) onProgress({ stage: m[0], pct: m[1] });
    }
    if (dto.stage === 'completed') return dto;
    if (dto.stage === 'failed') {
      const err: WtsJobError = new Error(
        `walkthrough-studio could not produce the video: ${dto.error || 'unknown error'}`,
      );
      err.blocker = {
        type: 'action_failed',
        reason: dto.error || 'generation failed',
        message: err.message,
      };
      throw err;
    }
    await sleep(3000);
  }
}

async function download(wtsId: string, dest: string): Promise<number> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const fileRes = await api(`/videos/${wtsId}/file`);
  if (!fileRes.body) throw new Error(`walkthrough-studio file response for ${wtsId} had no body`);
  await streamPipeline(
    Readable.fromWeb(fileRes.body as import('stream/web').ReadableStream<Uint8Array>),
    createWriteStream(dest),
  );
  const st = await fs.stat(dest);
  if (!st.size) throw new Error(`downloaded video for ${wtsId} is empty`);
  return st.size;
}

export interface RunWtsJobArgs {
  url: string;
  description?: string;
  jobPaths: { dir: string };
  cursorStyle?: CursorStyle;
  colorScheme?: ColorScheme | null;
  onProgress?: WtsOnProgress;
  /** 'sample' scouts on the cheap model for the free no-card preview. */
  quality?: 'standard' | 'premium' | 'sample';
}

/** runWtsJob() result: clean master + the service's original captions/redactions as data (not burned in). */
export interface WtsJobResult {
  masterPath: string;
  durationSec: number;
  marks: WtsMark[];
  /** original service captions {text, from, to} on the final timeline */
  captions: WtsCaption[];
  /** original service redactions {x,y,w,h,from,to,style} — become blur effects */
  redactions: WtsRedaction[];
  /** the ORIGINAL plan (with captions) for round-trip breadcrumbs */
  editPlan: WtsEditPlan | null;
  warnings: string[];
  /** { tokensIn, tokensOut, costUsd, turns, agentSeconds } */
  agentStats: WtsAgentStats | null;
  wtsId: string;
  /** Set by run.ts after compositing captions over the master (not from the service). */
  videoPath?: string;
  renderDurationSec?: number;
}

// Generate a video via walkthrough-studio and download CLEAN master footage.
// The service burns its captions AND its password redactions (pixelation) into
// the render; both must instead be editable effects in the engine's manifest
// (so the Studio user can remove/add captions, and remove the blur over a
// secret field if they want it visible). Its edit-plan is non-destructive, so
// after generation we PATCH the plan with captions + redactions stripped, let
// it re-render from the raw footage, and take THAT as the master; the original
// captions/redactions are returned for the engine to composite as effects.
export async function runWtsJob({
  url,
  description,
  jobPaths,
  cursorStyle = 'arrow',
  colorScheme = 'light',
  onProgress = () => {},
  quality,
}: RunWtsJobArgs): Promise<WtsJobResult> {
  const timeoutMs = Math.max(120000, +(process.env.WTS_TIMEOUT_MS || 20 * 60 * 1000)); // whole generation
  const created = (await (
    await api('/videos', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url,
        description: description || `A walkthrough of ${url}`,
        cursorStyle,
        colorScheme,
        ...(quality ? { quality } : {}),
      }),
    })
  ).json()) as { id: string };
  const wtsId = created.id;
  log.info('wts job created', { wtsId, url });

  let dto = await waitTerminal(wtsId, { timeoutMs, onProgress });
  if (!dto.fileUrl) throw new Error(`walkthrough-studio job ${wtsId} completed without a file`);

  const plan = dto.editPlan || null;
  const captions = plan?.captions || [];
  const redactions = plan?.redactions || [];
  if (captions.length || redactions.length) {
    log.info('stripping burned captions/redactions via re-render', {
      wtsId,
      captions: captions.length,
      redactions: redactions.length,
    });
    await api(`/videos/${wtsId}/edit-plan`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ editPlan: { ...plan, captions: [], redactions: [] } }),
    });
    dto = await waitTerminal(wtsId, {
      timeoutMs: Math.max(300000, timeoutMs / 2),
      onProgress,
      from: 'completed',
    });
  }

  const masterPath = path.join(jobPaths.dir, 'out', 'takes', 'master.mp4');
  const bytes = await download(wtsId, masterPath);
  log.info('wts master downloaded', {
    wtsId,
    bytes,
    durationSec: dto.durationSeconds,
    clean: captions.length + redactions.length > 0,
  });

  return {
    masterPath,
    durationSec: dto.durationSeconds || 0,
    marks: dto.marks || [],
    captions,
    redactions,
    editPlan: plan,
    warnings: dto.warnings || [],
    agentStats: dto.stats || null,
    wtsId,
  };
}
