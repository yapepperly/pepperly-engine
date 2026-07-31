// Central, validated config. Reads from env (Railway injects these as service
// variables). Importing this throws early if something required is missing for
// the role being started, so we fail fast instead of mid-render.
import 'dotenv/config';
import os from 'os';

const num = (v: string | null | undefined, d: number): number =>
  v == null || v === '' ? d : Number(v);

/** S3-compatible bucket credentials/endpoints (Cloudflare R2 or AWS S3). */
export interface S3Config {
  bucket: string;
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl: string;
}

/** Storage backend selection + per-driver settings. `driver` is the raw
 * STORAGE_DRIVER env value ('volume' | 'r2' | 's3'; anything else falls back
 * to the volume driver in storage/index.ts). */
export interface StorageConfig {
  driver: string;
  dir: string;
  publicBaseUrl: string;
  s3: S3Config;
}

/** Shape of the exported `config` object (env-derived, validated by assertConfig). */
export interface Config {
  redisUrl: string;
  databaseUrl: string;
  workerConcurrency: number;
  anthropicApiKey: string;
  claudeOauthToken: string;
  authorModel: string;
  reviewModel: string;
  sceneReviewModel: string;
  planModel: string;
  maxReviewRounds: number;
  reviewVideo: boolean;
  goalReview: boolean;
  goalRounds: number;
  agenticShoot: boolean;
  /** 'wts' | 'studio' | 'agentic' | 'classic' (raw SHOOT_MODE env; null = unset). */
  shootMode: string | null;
  renderConcurrency: number;
  storage: StorageConfig;
  queueName: string;
  /** Fast LLM-only jobs (co-pilot plan turns) — served by the light worker. */
  lightQueueName: string;
}

export const config: Config = {
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  // Postgres — shared with the API, which owns the schema + migrations. The
  // worker only PATCHES reel status/metadata (see src/db/reels.ts).
  databaseUrl: process.env.DATABASE_URL || 'postgres://localhost:5432/pepperly',
  workerConcurrency: num(process.env.WORKER_CONCURRENCY, 1),

  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  // Subscription OAuth token from `claude setup-token`. When set, the engine
  // authenticates against your Claude Max plan instead of a metered API key.
  claudeOauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN || '',
  authorModel: process.env.AUTHOR_MODEL || 'claude-sonnet-4-6',
  reviewModel: process.env.REVIEW_MODEL || 'claude-sonnet-4-6',
  // Per-scene frame verdicts (is this frame well-framed / caption supported) are
  // simple vision checks — a faster model here halves review wall-clock. Goal
  // assessment (replans the shot-list) stays on reviewModel regardless.
  sceneReviewModel: process.env.SCENE_REVIEW_MODEL || process.env.REVIEW_MODEL || 'claude-sonnet-4-6',
  // STUDIO PLANNER model — the per-step observe→act→verify loop makes one call per step,
  // so this dominates studio-shoot wall-clock. Default = authorModel (reliable): fast
  // models (e.g. Haiku) tend to answer the heavy multimodal planner prompt in prose
  // instead of calling the tool, wasting a call before the built-in fallback kicks in.
  // Set STUDIO_PLAN_MODEL=claude-haiku-4-5-20251001 to try a fast model per-site — the
  // planner auto-falls-back to authorModel if it won't emit the tool call, so it's safe.
  planModel: process.env.STUDIO_PLAN_MODEL || process.env.AUTHOR_MODEL || 'claude-sonnet-4-6',
  maxReviewRounds: num(process.env.MAX_REVIEW_ROUNDS, 3),
  // VISUAL REVIEWER — one post-edit round that samples frames, judges each scene
  // against its intent + brief, and applies at most one round of caption/reframe
  // fixes. On by default; set REVIEW_VIDEO=0 to skip.
  reviewVideo: process.env.REVIEW_VIDEO !== '0',
  goalReview: process.env.GOAL_REVIEW !== '0', // goal-level judge + corrective reshoots
  goalRounds: num(process.env.GOAL_ROUNDS, 2), // max corrective replan+reshoot rounds
  agenticShoot: process.env.AGENTIC_SHOOT === '1', // route walkthroughs through the one-session agentic shoot (opt-in)
  // 'studio' | 'agentic' | 'classic' — which shoot pipeline walkthroughs use.
  // studio = plan headlessly once, then film a deterministic scripted take via
  // Playwright recordVideo + in-page cursor (fast, reliable finalize).
  shootMode: process.env.SHOOT_MODE || null,

  renderConcurrency: Math.min(
    8,
    Math.max(1, num(process.env.RENDER_CONCURRENCY, Math.max(1, os.cpus().length - 1))),
  ),

  storage: {
    driver: process.env.STORAGE_DRIVER || 'volume',
    dir: process.env.STORAGE_DIR || './data/videos',
    publicBaseUrl: process.env.PUBLIC_BASE_URL || 'http://localhost:8080',
    s3: {
      bucket: process.env.S3_BUCKET || '',
      endpoint: process.env.S3_ENDPOINT || '',
      region: process.env.S3_REGION || 'auto',
      accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
      publicBaseUrl: process.env.S3_PUBLIC_BASE_URL || '',
    },
  },

  // Shared queue contract with the API (pepperly-app/apps/api) — names must
  // match its config.
  queueName: 'walkthrough',
  lightQueueName: 'pepperly-light',
};

/** Process roles that have distinct env requirements. The engine is now a
 *  standalone worker service — 'worker' is the only role left; the HTTP API
 *  moved to the pepperly-app monorepo (NestJS). */
export type ConfigRole = 'worker';

// Assert the env a given role needs; call at process start.
export function assertConfig(role: ConfigRole): void {
  const missing: string[] = [];
  // The worker writes reel status/results to Postgres.
  if (!process.env.DATABASE_URL) missing.push('DATABASE_URL');
  if (role === 'worker') {
    if (!config.anthropicApiKey && !config.claudeOauthToken) {
      missing.push('ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN');
    }
    if (config.storage.driver !== 'volume') {
      const s = config.storage.s3;
      for (const [k, v] of Object.entries({
        S3_BUCKET: s.bucket,
        S3_ENDPOINT: s.endpoint,
        S3_ACCESS_KEY_ID: s.accessKeyId,
        S3_SECRET_ACCESS_KEY: s.secretAccessKey,
      })) {
        if (!v) missing.push(k);
      }
    }
  }
  if (missing.length) {
    throw new Error(`[config] missing required env for ${role}: ${missing.join(', ')}`);
  }
}
