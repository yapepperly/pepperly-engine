// PER-JOB LOG CAPTURE for post-render operations (edit / reshoot / direct / plan /
// import). runJob writes the job's original job.log itself; every LATER operation on
// that job runs through here so its log lines are APPENDED to the same artifact —
// one file accumulates the job's whole forensic history (original shoot, review
// fixes, Studio edits), separated by dated headers. Best-effort by design: logging
// must never fail the operation it records.
//
// Uses the process-global logger sink, which is correct only because the worker
// runs ONE job at a time (WORKER_CONCURRENCY=1) — same caveat as runJob's capture.
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { attachLogSink } from '../logger.js';
import { getStorage } from '../storage/index.js';
import { logger } from '../logger.js';

const log = logger('joblog');

// Append a section (dated header + captured lines) to the job's job.log artifact.
// Creates it if this is the job's first section. Returns the artifact's public URL,
// or null on failure (best-effort — never throws).
export async function appendJobLog(
  jobId: string,
  kind: string,
  lines: string[],
): Promise<string | null> {
  try {
    const storage = getStorage();
    const key = `${jobId}/job.log`;
    const prev = (await storage.exists(key)) ? await storage.getText(key) : '';
    const tmp = path.join(os.tmpdir(), `pepperly-joblog-${jobId}-${Date.now()}.log`);
    const header = `──── ${new Date().toISOString()} ${kind} ────`;
    await fs.writeFile(tmp, `${prev}${header}\n${lines.join('\n')}\n`);
    const url = await storage.put(key, tmp);
    await fs.rm(tmp, { force: true });
    return url;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('job.log append failed (non-fatal)', { jobId, kind, err: msg.split('\n')[0] });
    return null;
  }
}

export async function withJobLog<T>(
  { jobId, kind }: { jobId: string; kind: string },
  fn: () => Promise<T>,
): Promise<T> {
  const lines: string[] = [];
  const detach = attachLogSink((l) => lines.push(l));
  try {
    return await fn();
  } finally {
    detach();
    await appendJobLog(jobId, kind, lines);
  }
}
