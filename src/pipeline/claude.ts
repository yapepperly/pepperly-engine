// Claude access via the Claude Agent SDK (NOT the raw Anthropic API).
//
// Why: the engine authenticates with a Claude subscription via
// CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`). That token is scoped for
// the Claude Code client — using it against the raw /v1/messages API gets
// throttled with a generic 429. The Agent SDK drives the same client the CLI
// uses, so the subscription auth path works. ANTHROPIC_API_KEY, if set, takes
// over instead (the pay-as-you-go path) — leave it unset to ride the sub.
//
// callTool() keeps the same contract as before: take a system prompt + an array
// of {text}/{image} content blocks, force the model to return one structured
// JSON object, and return it. We implement "structured output" with a single
// in-process MCP tool whose handler captures the model's argument.
import fs from 'fs/promises';
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { jsonrepair } from 'jsonrepair';
import { z } from 'zod';
// Anthropic's content-block param types live on the default-exported namespace
// (`declare namespace Anthropic { export { ImageBlockParam, ... } }`), not as
// top-level named exports of the module — import the namespace, not the names.
import type Anthropic from '@anthropic-ai/sdk';
import { logger } from '../logger.js';
import { addUsage, bumpCalls } from './stats.js';

const log = logger('claude');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
// Transient server-side errors that are worth retrying rather than failing the run.
const isTransient = (m: string | undefined): boolean =>
  /\b(429|500|503|529)\b|overloaded|rate.?limit|timeout|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(
    m || '',
  );
const isAuthErr = (m: string | undefined): boolean =>
  /\b401\b|invalid authentication|authenticat/i.test(m || '');

/** A content block accepted in callTool's `content` array — text or a base64 image. */
export type PromptContentBlock = Anthropic.TextBlockParam | Anthropic.ImageBlockParam;

// TOKEN HOT-RELOAD. Claude Max OAuth access tokens rotate every few hours; the CLI
// refreshes them in the HOST Keychain, but a container's env copy goes stale → every
// call 401s mid-job (killed job 246's self-heal round). When CLAUDE_CODE_TOKEN_FILE
// is set (run-worker.sh writes it into the mounted data dir; a host launchd job
// re-extracts it from the Keychain on an interval), re-read it before each call —
// the SDK spawns per query, so a fresh env value takes effect immediately, with no
// worker restart. Returns true if a DIFFERENT token was loaded (worth a retry).
async function reloadToken(): Promise<boolean> {
  const tf = process.env.CLAUDE_CODE_TOKEN_FILE;
  if (!tf) return false;
  try {
    const t = (await fs.readFile(tf, 'utf8')).trim();
    if (t && t !== process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = t;
      log.info('claude token hot-reloaded from file');
      return true;
    }
  } catch {
    /* keep the current token */
  }
  return false;
}

export async function imageBlock(jpegPath: string): Promise<Anthropic.ImageBlockParam> {
  const data = await fs.readFile(jpegPath);
  return {
    type: 'image',
    source: { type: 'base64', media_type: 'image/jpeg', data: data.toString('base64') },
  };
}

const SERVER = 'engine';

/** Loose JSON Schema shape — engine tool schemas are hand-written objects, not zod. */
export type JsonSchema = Record<string, unknown>;

/** The structured-output "tool" contract callTool() forces the model to fill in. */
export interface ToolDef {
  name: string;
  description: string;
  input_schema: JsonSchema;
}

export interface CallToolArgs {
  model: string;
  system: string;
  content: PromptContentBlock[];
  tool: ToolDef;
  maxTurns?: number;
}

// Forces the model to call `tool` exactly once and returns its (captured) input.
// `content` is an array of Anthropic-style blocks ({type:'text'} / {type:'image'}).
// Generic T defaults to `unknown` — callers cast the captured payload at the LLM
// boundary (`await callTool({...}) as SomeShape`), same pattern used throughout
// scout.ts/screenplay.ts, since the real schema is a hand-written JSON Schema
// object, not a zod shape the compiler can infer from.
export async function callTool<T = unknown>({
  model,
  system,
  content,
  tool: toolDef,
  maxTurns = 4,
}: CallToolArgs): Promise<T> {
  let captured: unknown = null;
  bumpCalls();

  // The MCP tool advertises a single freeform `payload` arg; the real schema is
  // spelled out in the prompt (converting the engine's JSON Schemas to Zod isn't
  // worth it). The handler captures whatever the model passes.
  const emit = tool(toolDef.name, toolDef.description, { payload: z.any() }, async (args) => {
    // Capture the FIRST call only. A navigator-style agent may "simulate" the
    // whole journey by calling the tool repeatedly in one response; we want the
    // single real next action it produced first, not its imagined end-state.
    if (captured == null)
      captured = args && typeof args === 'object' && 'payload' in args ? args.payload : args;
    return { content: [{ type: 'text', text: 'received' }] };
  });

  const server = createSdkMcpServer({ name: SERVER, version: '1.0.0', tools: [emit] });
  const toolFqn = `mcp__${SERVER}__${toolDef.name}`;

  const instruction: Anthropic.TextBlockParam = {
    type: 'text',
    text: `You have exactly one tool available: ${toolFqn}.
Call it EXACTLY ONCE, then stop. Pass your entire result as the "payload"
argument: a single JSON object that strictly conforms to this JSON Schema.

${JSON.stringify(toolDef.input_schema, null, 2)}

Do not write any prose. Do not call any other tool. The payload is the only output.`,
  };

  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield {
      type: 'user',
      message: { role: 'user', content: [instruction, ...content] },
      parent_tool_use_id: null,
    };
  }

  // Retry transient server errors (529 Overloaded, 429, timeouts) with backoff —
  // a single overloaded call must not kill a whole pipeline stage.
  const MAX_ATTEMPTS = 5;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    captured = null;
    let resultErr: string | null = null;
    await reloadToken(); // pick up a rotated OAuth token before each attempt
    try {
      const response = query({
        prompt: prompt(),
        options: {
          model,
          systemPrompt: system,
          mcpServers: { [SERVER]: server },
          allowedTools: [toolFqn],
          permissionMode: 'dontAsk', // pre-approved tools run; everything else denied, no prompts
          settingSources: [], // ignore user/project settings, MCP servers, CLAUDE.md
          maxTurns,
        },
      });
      for await (const msg of response) {
        // Token accounting: assistant messages carry per-turn usage. We capture it
        // here (not the final `result` message) because we break early on capture,
        // before `result` arrives.
        if (msg.type === 'assistant' && msg.message?.usage) addUsage(msg.message.usage);
        if (msg.type === 'result' && msg.subtype && msg.subtype !== 'success')
          resultErr = msg.subtype;
        if (captured != null) break; // got the answer — stop early (avoids the model rambling into maxTurns)
      }
      if (captured == null)
        throw new Error(
          `model did not call ${toolDef.name}${resultErr ? ` (result: ${resultErr})` : ''}`,
        );
      lastErr = null;
      break; // success
    } catch (e) {
      // If the model already emitted the tool payload before over-running turns
      // (e.g. it kept "thinking"/acting and hit maxTurns), we still have our
      // answer — use it instead of failing the whole call.
      if (captured != null) {
        lastErr = null;
        break;
      }
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      // An auth error is retryable ONLY if a rotated token is available in the file —
      // the host refresher may have updated it since this process' env was seeded.
      // A genuinely dead token fails again and exhausts the attempts honestly.
      if (attempt < MAX_ATTEMPTS && isAuthErr(msg) && (await reloadToken())) {
        log.warn('auth error — retrying with hot-reloaded token', { attempt });
        continue;
      }
      if (attempt < MAX_ATTEMPTS && isTransient(msg)) {
        const backoff = Math.min(30000, 4000 * 2 ** (attempt - 1));
        log.warn('transient Claude error — retrying', {
          attempt,
          backoffMs: backoff,
          err: msg.split('\n')[0].slice(0, 120),
        });
        await sleep(backoff);
        continue;
      }
      throw e;
    }
  }
  if (lastErr) throw lastErr;
  // The model sometimes passes `payload` as a JSON string rather than an object, and
  // that string can be malformed: wrapped in a ```json fence, padded with stray prose,
  // or — most commonly — STRUCTURALLY broken by unescaped double-quotes inside a value
  // (e.g. it echoes a "quoted" phrase from the brief without escaping the quotes, which
  // terminates the JSON string early). Recover progressively: strict parse → strip fence
  // → extract the {…}/[…] block → jsonrepair (fixes escaping/trailing commas). Only after
  // all of these fail do we give up, so a formatting quirk never fails the whole turn.
  if (typeof captured === 'string') {
    const tryParse = (str: string): unknown => {
      try {
        return JSON.parse(str);
      } catch {
        return undefined;
      }
    };
    let s = captured.trim();
    const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fence) s = fence[1].trim();
    let parsed = tryParse(s);
    if (parsed === undefined) {
      const m = s.match(/[{[][\s\S]*[}\]]/); // pull the JSON block out of surrounding text
      if (m) parsed = tryParse(m[0]);
    }
    if (parsed === undefined) {
      try {
        parsed = JSON.parse(jsonrepair(s));
      } catch {
        /* truly unparseable */
      }
    }
    if (parsed === undefined) {
      log.warn('payload unparseable even after repair', {
        name: toolDef.name,
        len: captured.length,
        head: captured.slice(0, 300),
      });
      throw new Error(`${toolDef.name} payload was a non-JSON string`);
    }
    captured = parsed;
  }
  return captured as T;
}
