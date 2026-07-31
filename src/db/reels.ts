/**
 * Reel status writes (Prisma). The API inserts the row when a job is enqueued
 * (owner known there); the WORKER patches status/duration/scenes here when the
 * job finishes or fails — the durable record that outlives BullMQ's 7-day TTL.
 * The engine deliberately models only the `reel` table (see prisma/schema.prisma);
 * everything else in Postgres belongs to the API.
 */
import { Prisma, PrismaClient } from '@prisma/client';

let _prisma: PrismaClient | undefined;
function getPrisma(): PrismaClient {
  if (!_prisma) _prisma = new PrismaClient();
  return _prisma;
}

/** Fields the worker updates once a walkthrough/import finishes (or fails). */
export interface ReelStatusPatch {
  status?: string;
  durationSec?: number;
  scenes?: number;
  hasWalkthrough?: boolean;
  error?: string | null;
  title?: string;
  url?: string;
  /** Generation statistics (stats.json: totalSec, per-phase timing, tokens). */
  meta?: Prisma.InputJsonValue;
  // Flat cost columns (duplicated out of meta so cost queries are plain SQL).
  genSeconds?: number;
  tokensInput?: number;
  tokensCacheRead?: number;
  tokensCacheCreate?: number;
  tokensOutput?: number;
  tokensTotal?: number;
}

export async function markReelStatus(id: string, patch: ReelStatusPatch): Promise<void> {
  // updateMany: a missing row (e.g. a test job enqueued outside the API) is a
  // no-op rather than a thrown P2025 — matching the old drizzle behavior.
  await getPrisma().video.updateMany({
    where: { id },
    data: { ...patch, updatedAt: new Date() },
  });
}
