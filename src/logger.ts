// Tiny structured logger. Keeps job context on every line so worker output is
// greppable by jobId when many run concurrently. Never logs media buffers.
const ts = () => new Date().toISOString();

// Optional SINKS — a job run can capture every log line it emits (for the
// persisted per-job job.log) without changing any call site. Process-global,
// which is correct here because the worker films ONE job at a time (one physical
// screen; WORKER_CONCURRENCY defaults to 1). With concurrency >1, lines from
// parallel jobs would interleave into both sinks — revisit if that ever changes.
/** A log sink receives every fully-formatted log line (timestamp + level + scope + msg). */
export type LogSink = (line: string) => void;

/** The scoped logger returned by `logger(scope)`. */
export interface Logger {
  info(msg: string, extra?: unknown): void;
  warn(msg: string, extra?: unknown): void;
  error(msg: string, extra?: unknown): void;
  /** Derive a sub-scoped logger ('scope:sub'). */
  child(sub: string): Logger;
}

const sinks = new Set<LogSink>();
export function attachLogSink(fn: LogSink): () => void {
  sinks.add(fn);
  return () => sinks.delete(fn);
}

function emit(level: string, scope: string, msg: string, extra?: unknown): void {
  const base = `${ts()} ${level.toUpperCase()} [${scope}] ${msg}`;
  const line = extra !== undefined ? `${base} ${JSON.stringify(extra)}` : base;
  if (extra !== undefined) console.log(base, JSON.stringify(extra));
  else console.log(base);
  for (const sink of sinks) {
    try {
      sink(line);
    } catch {
      /* a sink must never break logging */
    }
  }
}

export function logger(scope: string): Logger {
  return {
    info: (msg, extra) => emit('info', scope, msg, extra),
    warn: (msg, extra) => emit('warn', scope, msg, extra),
    error: (msg, extra) => emit('error', scope, msg, extra),
    child: (sub) => logger(`${scope}:${sub}`),
  };
}
