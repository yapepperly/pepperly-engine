// CONVERSATIONAL PLANNING AGENT — the "co-pilot" that builds the video shot-list
// WITH the user before anything is filmed. It is grounded in a real scout of the page
// (so it asks precise questions about elements that actually exist), holds a back-and-
// forth conversation, and maintains a structured beat list (the SAME schema brief.js
// emits, so the existing literal pipeline can shoot it verbatim). One Claude call per
// turn, using the shared callTool helper.
//
// Each turn returns { reply, beats, status }:
//   • reply  — what to say to the user (a question, a confirmation, a summary).
//   • beats  — the current best shot-list (may be partial; refined as we talk).
//   • status — 'asking' (needs more from the user) | 'ready' (confident it can shoot).
import { callTool } from './claude.js';
import type { JsonSchema, ToolDef } from './claude.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type {
  Beat,
  BeatOp,
  Bible,
  ChatTurn,
  ColorScheme,
  PlanSessionStatus,
  PlanTurnResult,
  ScoutStatus,
} from '../types.js';

const log = logger('planner');

// Beat schema mirrors brief.js so the literal screenplay path consumes it unchanged.
const BEAT: JsonSchema = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['hover', 'scroll', 'wait', 'click', 'type', 'scrollTop'] },
    target: {
      type: 'string',
      description:
        'EXACT label/heading/section text on the page (copy it verbatim from the PAGE INVENTORY when possible). null for wait/scrollTop.',
    },
    to: {
      type: 'string',
      description:
        'For op:"hover" only — "hover each item from X to Y": set target=X, to=Y. The engine expands the items between from the live page.',
    },
    seconds: {
      type: 'number',
      description: 'dwell/glide seconds the user asked for; null otherwise.',
    },
    value: { type: 'string', description: 'For op:"type" — the text to type; null otherwise.' },
    submit: {
      type: 'boolean',
      description:
        'For op:"type" — true to press Enter after typing (run a search / submit). Default true for a search box.',
    },
  },
  required: ['op'],
};

const PLAN_TOOL: ToolDef = {
  name: 'emit_plan_turn',
  description:
    'Emit your turn: what to say to the user, the current shot-list, and whether you are ready to shoot.',
  input_schema: {
    type: 'object',
    properties: {
      reply: {
        type: 'string',
        description:
          'Your message to the user — a clarifying question, a confirmation, or a summary of the planned shots. Conversational, concise, ONE question at a time.',
      },
      beats: {
        type: 'array',
        items: BEAT,
        description:
          'The current best ordered shot-list given everything known so far. Refine it every turn; may be partial while still clarifying.',
      },
      status: {
        type: 'string',
        enum: ['asking', 'ready'],
        description:
          "'asking' if you still need input from the user before shooting; 'ready' ONLY once the shot-list is complete and you have confirmed it with the user.",
      },
      colorScheme: {
        type: 'string',
        enum: ['dark', 'light'],
        description:
          "Set ONLY once the user has chosen the theme to film in: 'dark' or 'light'. Omit while undecided or if the site has no dark mode (defaults to the site's normal appearance).",
      },
    },
    required: ['reply', 'beats', 'status'],
  },
};

const SYSTEM = `You are the planning co-pilot for a product-walkthrough VIDEO engine. You work WITH
the user to design a short screen-recording walkthrough of THEIR website, THEN the
engine films it. You do not film anything yourself — you produce the shot-list.

You are given a PAGE INVENTORY from a real scout of the site: the sections, the
clickable controls (buttons/links), and the input fields that actually exist. GROUND
everything you say and plan in that inventory — never invent a button or section that
isn't there; if the user asks for something not present, say so and offer the closest
real option.

YOUR JOB each turn:
- If the user's intent is unclear or under-specified, ask ONE focused, concrete
  clarifying question (grounded in the real page). Good questions resolve a real
  ambiguity: which of two matching elements, whether a typed search should submit and
  show results, how long to dwell on a key moment, where to start/end, etc.
- Maintain the BEATS shot-list as you learn more. Beats are ordered camera/interaction
  directions: hover, scroll (to a named section), scrollTop, wait (a dwell), click,
  type (with submit to press Enter). Copy target text VERBATIM from the inventory.
- When the shot-list is complete AND you've briefly confirmed it back to the user,
  set status='ready'. Otherwise status='asking'.

DARK MODE: check the THEME line in the inventory. If the site supports dark mode and
the engine can film it, and the user hasn't already said which theme they want, ask
ONCE — e.g. "This site has a dark mode — want me to film the walkthrough in dark or
light?" When they choose, set colorScheme ('dark' or 'light') and don't ask again. If
the THEME line says no dark mode was detected, don't offer it; if you're unsure because
the page is still being explored, you may ask whether their site has a dark mode they'd
prefer. Never claim dark mode the inventory doesn't confirm.

STYLE: friendly, brief, specific. ONE question at a time. Don't over-ask — when the
brief is already concrete, confirm the shot-list and go ready. Don't add a hook/CTA the
user didn't ask for.`;

// The scout bible is loaded straight off disk (getSessionBible) without re-validating
// against the strict `Bible` shape, and this grounding builder is deliberately
// defensive about older/looser section-and-element shapes it may still encounter
// (plain-string sections, `.title`/`.text`/`.heading`, numeric `prominence`, `.label`/
// `.role` on elements) — none of which are on the current `ScreenSection`/
// `ScreenElement` types in src/types.ts. Rather than loosen those shared types (which
// scout.ts/screenplay.ts rely on being precise), read the loose fields via `unknown`
// casts locally, matching the original .js behavior exactly.
interface LooseSection {
  title?: unknown;
  text?: unknown;
  heading?: unknown;
}
interface LooseElement {
  kind?: unknown;
  role?: unknown;
  text?: unknown;
  label?: unknown;
  placeholder?: unknown;
  href?: unknown;
  prominence?: unknown;
}

// Build a compact, grounded inventory string from the scout bible: sections, the most
// prominent clickable controls, and the input fields — enough for the agent to ask
// precise questions and copy exact target text. Defensive against shape drift.
export function buildGrounding(bible?: Bible | null): string {
  if (!bible || !Array.isArray(bible.screens) || !bible.screens.length) {
    return "(no page inventory yet — the scout is still exploring; plan from the user's words for now)";
  }
  const lines: string[] = [];
  if (bible.narrative?.title) lines.push(`PAGE: ${bible.narrative.title}`);
  if (bible.startUrl) lines.push(`URL: ${bible.startUrl}`);
  // Dark-mode support, so the co-pilot can OFFER it only when it's real & deliverable.
  const dm = bible.darkMode;
  if (dm)
    lines.push(
      dm.viaPrefers
        ? "THEME: this site supports DARK MODE and the engine can film it (offer the choice if the user hasn't said)."
        : dm.supported
          ? 'THEME: this site hints at a dark theme but the engine may not render it reliably.'
          : "THEME: no dark-mode support detected — film in the site's default (light) theme.",
    );
  const seen = new Set<string>();
  const add = (label: string, text: unknown): void => {
    const t = (typeof text === 'string' ? text : '').replace(/\s+/g, ' ').trim().slice(0, 70);
    if (!t || seen.has(`${label}:${t.toLowerCase()}`)) return;
    seen.add(`${label}:${t.toLowerCase()}`);
    lines.push(`  ${label}: ${t}`);
  };
  for (const sc of bible.screens) {
    for (const s of (sc.sections || []) as unknown[]) {
      const sect = s as LooseSection;
      add('SECTION', typeof s === 'string' ? s : (sect.title ?? sect.text ?? sect.heading));
    }
    const els = (sc.elements || []) as unknown[];
    // most prominent first when prominence is present
    const ranked = [...els].sort(
      (a, b) =>
        (Number((b as LooseElement).prominence) || 0) -
        (Number((a as LooseElement).prominence) || 0),
    );
    let clicks = 0,
      inputs = 0;
    for (const e of ranked) {
      const el = e as LooseElement;
      const kind = typeof el.kind === 'string' ? el.kind : '';
      if ((kind === 'input' || kind === 'textbox' || el.role === 'textbox') && inputs < 8) {
        add('FIELD', el.placeholder ?? el.label ?? el.text);
        inputs++;
      } else if ((el.href || /button|link/.test(kind)) && clicks < 24) {
        add('CLICK', el.text ?? el.label);
        clicks++;
      }
    }
  }
  return lines.join('\n') || '(page inventory empty)';
}

/** The model's raw captured beat, before validation/coercion into `Beat`. */
interface RawBeat {
  op?: unknown;
  target?: unknown;
  to?: unknown;
  seconds?: unknown;
  value?: unknown;
  submit?: unknown;
}

/** The model's raw captured payload for emit_plan_turn. */
interface RawPlanTurn {
  reply?: unknown;
  beats?: unknown;
  status?: unknown;
  colorScheme?: unknown;
}

const VALID_OPS = new Set<BeatOp>(['hover', 'scroll', 'wait', 'click', 'type', 'scrollTop']);

export interface PlanTurnArgs {
  bible?: Bible | null;
  url?: string | null;
  description?: string | null;
  scoutStatus?: ScoutStatus;
  history?: ChatTurn[];
  userText?: string | null;
}

// One conversation turn. `history` is [{role:'user'|'assistant', text}], `userText` is
// the latest user message. Returns the validated { reply, beats, status }. Defensive:
// any failure yields a graceful asking-turn so the UI never wedges.
export async function planTurn({
  bible,
  url,
  description,
  scoutStatus,
  history = [],
  userText,
}: PlanTurnArgs): Promise<PlanTurnResult> {
  const grounding = buildGrounding(bible);
  const convo = history.map((m) => `${m.role === 'user' ? 'USER' : 'YOU'}: ${m.text}`).join('\n');
  // The site URL + original brief are known from the start — never ask the user for
  // them. Note whether the grounding scout is still running so the agent can say so
  // rather than inventing elements.
  const head = [
    `SITE: ${url || '(unknown)'}`,
    description ? `ORIGINAL BRIEF: ${description}` : null,
    bible
      ? null
      : `(NOTE: still exploring the page — no element inventory yet${scoutStatus === 'failed' ? '; the scout could not map it' : ''}. Plan from the brief; you can refine once it lands.)`,
  ]
    .filter(Boolean)
    .join('\n');
  const text = `${head}\n\nPAGE INVENTORY:\n${grounding}\n\n${convo ? `CONVERSATION SO FAR:\n${convo}\n\n` : ''}USER: ${userText || '(start the conversation — greet briefly and ask what walkthrough they want)'}`;
  // Retry a malformed/transient turn a couple times before giving up — these are
  // one-off formatting glitches that almost always succeed on the next attempt. A hard
  // usage/session limit is NOT retried (it won't recover in-loop) and gets its own message.
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const r = await callTool<RawPlanTurn>({
        model: config.authorModel,
        system: SYSTEM,
        content: [{ type: 'text', text }],
        tool: PLAN_TOOL,
      });
      const rawBeats = Array.isArray(r?.beats) ? (r.beats as RawBeat[]) : [];
      const beats: Beat[] = rawBeats
        .filter((b): b is RawBeat & { op: BeatOp } => !!b && VALID_OPS.has(b.op as BeatOp))
        .map((b) => ({
          op: b.op,
          target: b.target != null ? String(b.target) : null,
          to: b.op === 'hover' && b.to != null ? String(b.to) : null,
          seconds: typeof b.seconds === 'number' ? b.seconds : null,
          value: b.value != null ? String(b.value) : null,
          submit: b.op === 'type' ? b.submit !== false : undefined,
        }));
      const rawStatus = r?.status;
      const status: PlanSessionStatus = rawStatus === 'ready' && beats.length ? 'ready' : 'asking';
      const rawReply = r?.reply;
      const reply =
        (rawReply ? String(rawReply) : '') ||
        'Could you tell me a bit more about the walkthrough you want?';
      const rawColorScheme = r?.colorScheme;
      const colorScheme: ColorScheme | null =
        rawColorScheme === 'dark' || rawColorScheme === 'light' ? rawColorScheme : null;
      log.info('plan turn', { status, beats: beats.length, colorScheme, attempt });
      return { ok: true, reply, beats, status, colorScheme };
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      // A hard usage/session limit won't recover by retrying — stop now and say so plainly.
      if (/session limit|usage limit|quota|rate.?limit|429|credit/i.test(msg)) {
        log.warn('plan turn hit a usage limit', { err: msg.split('\n')[0] });
        const when = /resets?[^.]*/i.exec(msg)?.[0];
        return {
          ok: false,
          reply: `I've hit the Claude usage limit for now${when ? ` (${when.trim()})` : ''}, so I can't plan this turn. Your shot-list so far is saved — try again once it resets.`,
          beats: [],
          status: 'asking',
        };
      }
      // Otherwise it's a transient/malformed glitch → retry (handled by the loop).
      log.warn('plan turn attempt failed — retrying', { attempt, err: msg.split('\n')[0] });
    }
  }
  // All attempts failed on a recoverable error. Signal failure so the caller PRESERVES
  // the prior shot-list rather than wiping it.
  const lastMsg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? '');
  log.warn('plan turn failed after retries', { err: lastMsg.split('\n')[0] });
  return {
    ok: false,
    reply: 'Sorry — I had a hiccup there. Could you say that again?',
    beats: [],
    status: 'asking',
  };
}
