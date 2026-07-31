// In-process token accounting for a single job. Worker concurrency is 1, so a
// module-level accumulator is effectively per-job as long as runJob() resets it
// at the start. callTool() feeds usage here; runJob() snapshots per phase.
let tokens = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, calls: 0 };

export function resetTokens() {
  tokens = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, calls: 0 };
}

// One Anthropic usage object (from an assistant SDK message). All fields
// optional/nullable since older SDK messages omit the cache counters.
interface Usage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

// Accumulate one Anthropic usage object (from an assistant SDK message).
export function addUsage(u: Usage | null | undefined) {
  if (!u) return;
  tokens.input += u.input_tokens || 0;
  tokens.output += u.output_tokens || 0;
  tokens.cacheRead += u.cache_read_input_tokens || 0;
  tokens.cacheCreate += u.cache_creation_input_tokens || 0;
}

export function bumpCalls() {
  tokens.calls += 1;
}

export function getTokens() {
  // IN = everything fed to the model (fresh input + cached input, read & written).
  // OUT = tokens the model generated. total = in + out.
  const inTokens = tokens.input + tokens.cacheRead + tokens.cacheCreate;
  return {
    ...tokens,
    in: inTokens,
    out: tokens.output,
    total: inTokens + tokens.output,
  };
}

// tokens spent since a prior snapshot (for per-phase deltas).
export function tokensSince(prev: ReturnType<typeof getTokens>) {
  const now = getTokens();
  return {
    in: now.in - prev.in,
    out: now.out - prev.out,
    input: now.input - prev.input, // fresh (uncached) input
    cacheRead: now.cacheRead - prev.cacheRead,
    cacheCreate: now.cacheCreate - prev.cacheCreate,
    calls: now.calls - prev.calls,
    total: now.total - prev.total,
  };
}
