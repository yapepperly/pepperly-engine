// LITERAL BRIEF MODE — parse an EXPLICIT shot-list brief into ordered camera/
// interaction beats so the pipeline can follow it LITERALLY (no injected hook/CTA,
// hovers stay hovers, no spurious clicks/navigation). For a vague/goal-only brief
// we return { explicit:false, beats:[] } so the EXISTING behavior runs unchanged.
//
// One Claude call, using the same callTool helper the scout/screenwriter use.
import { callTool } from './claude.js';
import type { JsonSchema, ToolDef } from './claude.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type { Beat, BeatOp, BriefPlan } from '../types.js';

const log = logger('brief');

const BEAT: JsonSchema = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['hover', 'scroll', 'wait', 'click', 'type', 'scrollTop'] },
    target: {
      type: 'string',
      description:
        'EXACT label/heading text the brief names (a menu item or section headline). null if the beat names no target (e.g. wait/scrollTop).',
    },
    to: {
      type: 'string',
      description:
        'For op:"hover" ONLY, when the brief says "hover EACH item from X to Y": set target=X and to=Y. The engine expands the in-between menu items from the live page (you cannot know them). Omit/null for a single hover.',
    },
    seconds: {
      type: 'number',
      description:
        'dwell/glide seconds if the brief states one ("stay 3s", "1s each"); null otherwise.',
    },
    value: { type: 'string', description: 'For op:"type" — the text to type; null otherwise.' },
    submit: {
      type: 'boolean',
      description:
        'For op:"type" ONLY — true if typing should be followed by pressing Enter to submit (load search results, run the query, submit the form). Default true for a SEARCH box or when the brief implies seeing results; false if the brief just fills a field without running it.',
    },
  },
  required: ['op'],
};

const BRIEF_TOOL: ToolDef = {
  name: 'emit_brief_plan',
  description:
    'Decide whether the brief is an explicit ordered shot list, and if so, parse it into ordered beats.',
  input_schema: {
    type: 'object',
    properties: {
      explicit: {
        type: 'boolean',
        description:
          'true ONLY when the brief is a concrete ORDERED list of camera/interaction directives the user clearly wants performed in sequence. false for vague/goal-only briefs.',
      },
      beats: {
        type: 'array',
        items: BEAT,
        description: 'The ordered beats. Empty when explicit=false.',
      },
    },
    required: ['explicit', 'beats'],
  },
};

const SYSTEM = `You parse a video BRIEF for a product-walkthrough engine into an ORDERED list of
camera/interaction beats — but ONLY when the brief is an explicit, step-by-step
shot list. Otherwise you decline.

DECIDE "explicit":
- explicit = true ONLY when the brief is a concrete ORDERED sequence of stage
  directions the user clearly wants performed in order — e.g. "hover each menu
  item from Products to Pricing, 1s each; then scroll down to section 'X', stay
  3s; then scroll up fast". A literal shot list.
- explicit = false for VAGUE or GOAL-ONLY briefs — e.g. "a quick tour ending on
  signup", "show off the product", "make it punchy". When false, return beats: [].

BEAT OPS (op):
- hover  — "hover/dwell/pause on X". target = the named item (e.g. a menu item).
- scroll — "scroll down to / go to section X". target = the named section/heading.
           "scroll to the END/BOTTOM of the page" → target = "bottom of the page"
           (keep this literal phrase — the shoot resolves it to the page bottom).
- wait   — a "stay/hold N seconds" instruction. Emit it as a SEPARATE beat placed
           IMMEDIATELY AFTER the beat it modifies; seconds = N.
- scrollTop — "scroll up / scroll back (fast / to the top)". target = null.
- click  — an EXPLICIT "click X". target = the named control.
- type   — an EXPLICIT "type ..." . value = the text to type; target = the field the
           brief names — ALWAYS copy it ("type X in the SEARCH BOX" → target="search box";
           "type X in the EMAIL field" → target="email field"). Only null if no field is named.
           Set submit=true when the typed text should be RUN (a search box — "type X in
           the search box" almost always means search and SEE RESULTS; or the brief then
           refers to results/a results page). Set submit=false for a field that's just
           filled (a name/email in a form) with no run implied.
           CHAINED PAIRS: a brief that lists several field:value pairs in one breath —
           "type ur: https://x.com desc: amazing", "email: a@b.c password: hunter2" —
           is ONE type beat PER pair: {target:"ur", value:"https://x.com"},
           {target:"desc", value:"amazing"}. A pair's value STOPS at the next
           "word:" — NEVER run the following pair into the value.

FIELDS:
- target = the EXACT label/heading text the brief names (copy it verbatim), else null.
- seconds = the dwell/glide seconds the brief states ("stay 3s" -> 3; "1s each" -> 1
  on each hover beat), else null.
- value = text to type for type ops, else null.

RULES:
- "hover (on) EACH/EVERY item from A to B" → ONE hover beat with target=A and to=B.
  Do NOT try to list the items in between — you cannot see the page's menu; the
  engine expands every nav item from A through B from the live page. (A plain
  single "hover X" is just a hover beat with target=X and no "to".)
- A "stay/hold Ns" after a scroll becomes its OWN wait beat right after that scroll.
- Do NOT invent steps the brief did not ask for. Do NOT add a hook or CTA.
- Preserve the brief's ORDER exactly.`;

/** The model's raw captured beat, before validation/coercion into `Beat`. */
interface RawBeat {
  op?: unknown;
  target?: unknown;
  to?: unknown;
  seconds?: unknown;
  value?: unknown;
  submit?: unknown;
}

/** The model's raw captured payload for emit_brief_plan. */
interface RawBriefPlan {
  explicit?: unknown;
  beats?: unknown;
}

const VALID_OPS = new Set<BeatOp>(['hover', 'scroll', 'wait', 'click', 'type', 'scrollTop']);

// Parse a brief into an ordered beat list. DEFENSIVE: any error / unparseable
// result yields { explicit:false, beats:[] } so the pipeline falls back to the
// existing (vague-brief) behavior.
export async function planBrief({ brief }: { brief?: string | null }): Promise<BriefPlan> {
  try {
    if (!brief || !String(brief).trim()) return { explicit: false, beats: [] };
    const parseOnce = async (note?: string): Promise<{ explicit: boolean; beats: Beat[] }> => {
      const r = await callTool<RawBriefPlan>({
        model: config.authorModel,
        system: SYSTEM,
        content: [{ type: 'text', text: `BRIEF:\n${brief}${note ? `\n\n${note}` : ''}` }],
        tool: BRIEF_TOOL,
      });
      const explicit = r?.explicit === true;
      const rawBeats = explicit && Array.isArray(r?.beats) ? (r.beats as RawBeat[]) : [];
      const beats: Beat[] = rawBeats
        .filter((b): b is RawBeat & { op: BeatOp } => !!b && VALID_OPS.has(b.op as BeatOp))
        .map((b) => ({
          op: b.op,
          target: b.target != null ? String(b.target) : null,
          to: b.op === 'hover' && b.to != null ? String(b.to) : null,
          seconds: typeof b.seconds === 'number' ? b.seconds : null,
          value: b.value != null ? String(b.value) : null,
          // search boxes almost always submit; default true for a type beat unless the
          // model explicitly said false (a plain form fill).
          submit: b.op === 'type' ? b.submit !== false : undefined,
        }));
      return { explicit, beats };
    };
    let { explicit, beats } = await parseOnce();
    // PAIR SPLITTER — deterministic net under the prompt rule: a type value that
    // swallowed the NEXT field:value pair ("ur: https://x.com desc: amazing" all
    // in one beat → the whole string typed into the url field, job 11). Only
    // split on a recognizable field word so prose values with colons survive.
    const FIELD_WORDS =
      /\s+((?:desc|description|url|ur|link|email|e-mail|password|pass|name|title|subject|search|query|user|username|message|comment)):\s*/i;
    const splitChained = (list: Beat[]): Beat[] =>
      list.flatMap((b) => {
        if (b.op !== 'type' || !b.value) return [b];
        const m = FIELD_WORDS.exec(b.value);
        if (!m || m.index === 0) return [b];
        const head = { ...b, value: b.value.slice(0, m.index).trim(), submit: false };
        const rest: Beat = {
          op: 'type',
          target: m[1],
          to: null,
          seconds: null,
          value: b.value.slice(m.index + m[0].length).trim(),
          submit: b.submit,
        };
        return [head, ...splitChained([rest])];
      });
    beats = splitChained(beats);
    // COVERAGE GUARD — the parse is an LLM call and can drop imperatives (job 9:
    // 'type ur: ... desc: ...' parsed to scroll beats only, so the film never
    // typed). Cheap deterministic check: an explicit brief that says type/click
    // must yield type/click beats; one corrective retry, else fall through with
    // whatever we have (the miss is logged for forensics).
    if (explicit && beats.length) {
      const briefLC = String(brief).toLowerCase();
      const missing: string[] = [];
      if (/\btype\b/.test(briefLC) && !beats.some((b) => b.op === 'type')) missing.push('type');
      if (/\bclick\b/.test(briefLC) && !beats.some((b) => b.op === 'click')) missing.push('click');
      if (missing.length) {
        log.warn('brief parse dropped imperatives — retrying once', { missing });
        const retry = await parseOnce(
          `NOTE: your previous parse of this brief MISSED its "${missing.join('", "')}" instruction(s). The brief explicitly asks for them — every imperative in the brief must become a beat. Re-parse the FULL brief.`,
        );
        if (retry.explicit && missing.every((op) => retry.beats.some((b) => b.op === op))) {
          ({ explicit, beats } = retry);
        } else {
          log.warn('retry still missing imperatives — keeping first parse', { missing });
        }
      }
    }
    const plan: BriefPlan = {
      explicit: explicit && beats.length > 0,
      beats: explicit ? beats : [],
    };
    log.info('planned brief', { explicit: plan.explicit, beats: plan.beats.length });
    return plan;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.warn('brief planning failed — falling back to default behavior', {
      err: msg.split('\n')[0],
    });
    return { explicit: false, beats: [] };
  }
}
