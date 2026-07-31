// STAGE 2 — SCREENPLAY (Pre-production). Turns the site bible (route + narrative
// + grounded elements) into an executable SHOT LIST: ordered scenes, each a
// single continuous take. Every scene is grounded — its actions reference only
// real elements the scout saw, and we deterministically resolve each target to
// its document-space box so the SHOOT (Stage 3) can put the real cursor there.
// A skeptic challenges executability/pacing before we commit (one capped fix).
//
// Split of concerns (per the agreed design):
//   • actions[] = what the controller physically DOES on screen during the take
//                 (drift / moveTo / click / type / hover / scroll / wait)
//   • effects[] = POST overlays added in the EDIT stage (caption / zoom /
//                 highlight) — re-editable without a reshoot.
import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { callTool, imageBlock } from './claude.js';
import type { PromptContentBlock, ToolDef } from './claude.js';
import { buildSpine, buildSkeleton, assembleScreenplay } from './spine.js';
import type { AssembledScreenplay, DecoratedScreenplay } from './spine.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type {
  Bible,
  BoxPx,
  BriefPlan,
  CritiqueIssue,
  Scene,
  SceneAction,
  ScoutScreen,
  Screenplay,
  ScreenplayCritique,
  ScreenplayEffect,
  SkeletonScene,
  UnresolvedTarget,
  VisualVerdict,
} from '../types.js';

const log = logger('screenplay');
/** Error → message string at `catch (e: unknown)` boundaries. */
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const sh = (args: string[]): Promise<void> =>
  new Promise((res, rej) =>
    execFile(FFMPEG, args, (e, _o, er) => (e ? rej(new Error(er || e.message)) : res())),
  );

const ACTION = {
  type: 'object',
  properties: {
    op: {
      type: 'string',
      enum: ['drift', 'moveTo', 'click', 'type', 'hover', 'scroll', 'scrollThrough', 'wait'],
    },
    target: {
      type: 'string',
      description:
        "EXACT visible text / section label / input placeholder from the cast sheet for this scene's screen. Omit for drift/wait. For scrollThrough, the section/element to LAND on.",
    },
    value: {
      type: 'string',
      description: 'For op:"type" — the realistic text to type (e.g. a real URL for a URL field).',
    },
    durationSec: { type: 'number' },
  },
  required: ['op'],
};

const EFFECT = {
  type: 'object',
  properties: {
    fx: { type: 'string', enum: ['caption', 'zoom', 'highlight'] },
    text: { type: 'string', description: 'For fx:"caption" — <=42 chars.' },
    target: {
      type: 'string',
      description: 'For zoom/highlight — element/section text to frame (resolved to a box).',
    },
    pos: { type: 'string', enum: ['top', 'bottom'] },
    atSec: {
      type: 'number',
      description:
        "When the effect STARTS, in seconds from this scene's start. For zoom/highlight, time it to the HOLD (after any type/scroll completes), not the scene start.",
    },
    holdSec: {
      type: 'number',
      description: 'How long the effect lasts. Zooms read best at >=1.5s.',
    },
    intensity: {
      type: 'string',
      enum: ['subtle', 'medium', 'strong'],
      description:
        'For zoom: how far to punch in (subtle≈1.25x, medium≈1.55x, strong≈2x). For highlight: ring prominence. Pick STRONG to make a single key element pop; SUBTLE for a gentle emphasis.',
    },
  },
  required: ['fx'],
};

const SCENE = {
  type: 'object',
  properties: {
    act: { type: 'string', enum: ['hook', 'show', 'reveal', 'cta'] },
    screen: {
      type: 'string',
      description: 'screen id from the cast sheet where this take is filmed',
    },
    intent: { type: 'string' },
    actions: { type: 'array', items: ACTION },
    effects: { type: 'array', items: EFFECT },
    durationSec: { type: 'number' },
  },
  required: ['act', 'screen', 'intent', 'actions', 'durationSec'],
};

const SCREENPLAY_TOOL: ToolDef = {
  name: 'emit_screenplay',
  description: 'Produce the ordered shot list, grounded strictly in the cast sheet.',
  input_schema: {
    type: 'object',
    properties: { title: { type: 'string' }, scenes: { type: 'array', items: SCENE } },
    required: ['title', 'scenes'],
  },
};

const SYSTEM = `You are the SCREENWRITER for a real-screen product-walkthrough shoot. You turn a
SITE BIBLE (narrative arc + a CAST SHEET of real, scouted elements per screen)
into an executable SHOT LIST. A camera films a real browser while a controller
performs your actions with a real cursor and keyboard; effects are added later
in the edit.

HARD RULES
- GROUNDING: every action/effect "target" MUST be the EXACT text of an element,
  section, or input that exists in the cast sheet FOR THAT SCENE'S SCREEN. Never
  invent UI. If you need to act on element X, the scene's "screen" must be the
  screen that contains X.
- FOUR ACTS, in order: hook -> show -> reveal -> cta.
  1. HOOK (3-5s): cursor drifts across the hero; a caption states the value prop.
  2. SHOW (8-12s, the heart): if a screen has a text input, you MUST include a
     \`type\` action with a realistic \`value\` (for a URL field, a real URL). Then
     hover/scroll to a key feature.
  3. REVEAL (4-6s): scroll/zoom to the output/examples; frame it with a caption.
  4. CTA (2-3s, last thing on screen): the final scene ends on the brief's CTA —
     a \`click\` on the real CTA element (it may transition to another screen).
- The CTA is the LAST scene. Never end elsewhere.
- ENDING TARGET — be exact about WHICH element you end on:
  - If the brief NAMES the final element ("end on the action button", "the signup
    button"), the final scene MUST end on the element whose visible text best
    matches that name.
  - If a scene fills a FORM (type beats), the final scene MUST end on THAT form's
    own submit/primary button — the button adjacent to those inputs — NOT a
    different CTA elsewhere on the page. Never scroll away from a form you just
    filled to end on an unrelated button.
- actions = physical (drift/moveTo/click/type/hover/scroll/scrollThrough/wait).
  effects = post overlays (caption <=42 chars on a safe band; zoom frames a target
  box; highlight ring-pulses a target).
- CONTINUOUS MOTION — the camera should almost always be MOVING. For any scene
  that tours or scrolls the page (most SHOW/REVEAL beats), use ONE \`scrollThrough\`
  action that spans the WHOLE scene duration and lands on the section you want to
  arrive at — NOT a quick \`scroll\` followed by \`wait\`s or per-card \`hover\`s that
  leave the page frozen. A quick scroll then a static hold reads as a broken,
  lifeless video. \`scrollThrough\` glides the page the entire time.
  • On a continuously-scrolling scene, prefer a single \`caption\`. Put \`highlight\`/
    \`zoom\` effects only on scenes that SETTLE on one element (the page must be
    parked on that element for a ring/punch-in to land) — i.e. the hook hero, the
    filled form, and the final CTA. Don't ring things you scroll past.
  • Reserve STILL moments for exactly those settle scenes; everywhere else, glide.
- HONOR EXPLICIT BRIEF CHOREOGRAPHY — the "one scrollThrough per scene" default above
  is for GENERIC tours. When the requester gives specific stage directions, follow them
  LITERALLY even if they conflict with the default style:
  • "hover (on) each menu item / dwell 1s on each" → a \`hover\` beat on EACH named
    item (durationSec ≈ 1 each), NOT a scrollThrough. These are nav/menu hovers —
    never \`click\` them (clicking a nav link navigates away and breaks the tour).
  • "scroll down to <section>, stay/hold Ns" → a \`scrollThrough\` landing on that
    section followed by a \`wait\` of ~N seconds.
  • "scroll up/back fast (without stopping)" → a single short \`scrollThrough\` back
    toward the top. The requester's explicit words always win over the default.
- DIRECT YOUR EFFECTS — you decide intensity AND timing, like a real editor:
  • intensity: 'strong' to make ONE hero moment pop (the key feature, the filled
    form, the final CTA); 'medium' for normal emphasis; 'subtle' for a light touch.
    Don't make everything 'strong' — contrast is what makes a punch-in land.
  • TIME effects to the HOLD: set atSec to AFTER the scene's type/scroll finishes
    (roughly the action seconds), and holdSec >= 1.5 for a zoom. A zoom at atSec=0
    fires before the form is even filled — wrong. Aim the eye at the RESULT.
  • A zoom and a highlight on the same target in one scene reinforce each other.
- PACING: total of all durationSec ≈ 26-30s. 4-7 scenes. Keep every \`wait\`/hold
  ≤ 2s and scroll beats snappy — trim dead time; momentum reads as quality. Punchy,
  Loom-energy.
- Use the narrative arc as your spine; expand each beat into a scene.`;

// Build the compact cast sheet the writer reasons over (texts only).
function castSheet(bible: Bible) {
  return {
    brief: bible.brief,
    narrative: bible.narrative,
    route: bible.route.map((r) => ({
      step: r.step,
      intent: r.intent,
      action: r.action,
      status: r.status,
      screen: r.screen,
    })),
    screens: bible.screens.map((s) => ({
      id: s.id,
      url: s.url,
      sections: s.sections.map((x) => x.label),
      controls: s.elements.filter((e) => e.kind !== 'input').map((e) => e.text),
      inputs: s.elements.filter((e) => e.kind === 'input').map((e) => e.placeholder),
      motion: s.media.map((m) => m.kind),
      reveals: s.reveals || [],
    })),
  };
}

// Among same-text matches (e.g. a CTA that appears in BOTH the sticky nav and the
// page body), `prefer` decides which instance to ground to:
//   'low'  -> lowest on the page (largest center-Y) — the body CTA. Used for the
//             closing scene so the camera settles on the real in-page CTA, never
//             the top sticky-nav duplicate at y≈0.
//   number -> the instance whose center-Y is nearest this doc-space Y.
//   default-> first match in scout order (prior behaviour) — unchanged.
const _cyOf = (b: BoxPx | undefined): number =>
  Array.isArray(b) && b.length === 4 ? b[1] + b[3] / 2 : 0;
/** What resolveTarget()/resolveTargetAnywhere() disambiguate a same-text match by. */
type Prefer = 'low' | number | undefined;
function pickByPrefer<T extends { box: BoxPx }>(list: T[], prefer: Prefer): T | null {
  if (list.length <= 1 || prefer == null) return list[0] || null;
  const s = [...list];
  if (prefer === 'low') s.sort((a, b) => _cyOf(b.box) - _cyOf(a.box));
  else s.sort((a, b) => Math.abs(_cyOf(a.box) - prefer) - Math.abs(_cyOf(b.box) - prefer));
  return s[0];
}

/** resolveTarget()/resolveTargetAnywhere()'s hit: the grounded box + what matched. */
interface ResolvedTarget {
  box: BoxPx;
  kind: string;
  matched: string;
}

// Deterministically resolve a target text to a real box within a screen. Collects
// ALL matches in the strongest matching tier, then disambiguates with `prefer`.
function resolveTarget(
  bible: Bible,
  screenId: string | null | undefined,
  target: string | null | undefined,
  prefer: Prefer,
): ResolvedTarget | null {
  if (!target) return null;
  const screen = bible.screens.find((s) => s.id === screenId);
  if (!screen) return null;
  const needle = target.trim().toLowerCase();
  const norm = (s: string | null | undefined) => (s || '').trim().toLowerCase();
  // elements (controls + inputs) — exact text/placeholder, else substring, else reverse-substring.
  const exact = screen.elements.filter(
    (e) => norm(e.text) === needle || norm(e.placeholder) === needle,
  );
  const inc = exact.length
    ? []
    : screen.elements.filter((e) => norm(e.text).includes(needle) && needle.length > 2);
  const rev =
    exact.length || inc.length
      ? []
      : screen.elements.filter((e) => needle.includes(norm(e.text)) && norm(e.text).length > 2);
  const hit = pickByPrefer(exact.length ? exact : inc.length ? inc : rev, prefer);
  if (hit) return { box: hit.box, kind: hit.kind, matched: hit.text || hit.placeholder || '' };
  // sections
  const secExact = screen.sections.filter((x) => norm(x.label) === needle);
  const secInc = secExact.length
    ? []
    : screen.sections.filter((x) => norm(x.label).includes(needle) && needle.length > 2);
  const sec = pickByPrefer(secExact.length ? secExact : secInc, prefer);
  if (sec) return { box: sec.box, kind: 'section', matched: sec.label };
  return null;
}

// Resolve on the scene's own screen first; for PROVEN (spine) actions, fall back
// to any captured screen — redirects/lazy rendering mean a proven element's box
// may have been captured on a neighbouring screen. The shoot resolves live anyway,
// so this only feeds effect placement / continuity / the unresolved report.
function resolveTargetAnywhere(
  bible: Bible,
  screenId: string | null | undefined,
  target: string | null | undefined,
  prefer: Prefer,
): ResolvedTarget | null {
  const here = resolveTarget(bible, screenId, target, prefer);
  if (here) return here;
  for (const s of bible.screens || []) {
    if (s.id === screenId) continue;
    const r = resolveTarget(bible, s.id, target, prefer);
    if (r) return r;
  }
  return null;
}

// Attach resolved boxes; collect unresolved targets for the skeptic + report.
export function ground(bible: Bible, screenplay: AssembledScreenplay): UnresolvedTarget[] {
  const unresolved: UnresolvedTarget[] = [];
  const scenes = screenplay.scenes || [];
  for (const [si, sc] of scenes.entries()) {
    // The closing CTA scene must settle on the IN-PAGE call-to-action, not a
    // same-named sticky-nav button pinned to the top. Prefer the lowest instance.
    const prefer: Prefer = si === scenes.length - 1 && sc.act === 'cta' ? 'low' : undefined;
    const tag = (kind: UnresolvedTarget['kind'], idx: number, target: string) => {
      unresolved.push({ scene: si + 1, screen: sc.screen, kind, idx, target });
    };
    if (!bible.screens.find((s) => s.id === sc.screen))
      unresolved.push({ scene: si + 1, screen: sc.screen, kind: 'screen', target: sc.screen });
    for (const [ai, a] of (sc.actions || []).entries()) {
      const resolve = (t: string) =>
        a.verify
          ? resolveTargetAnywhere(bible, sc.screen, t, prefer)
          : resolveTarget(bible, sc.screen, t, prefer);
      if (['click', 'moveTo', 'hover', 'scroll', 'scrollThrough'].includes(a.op) && a.target) {
        const r = resolve(a.target);
        if (r) {
          a.box = r.box;
          a.resolvedKind = r.kind;
        } else tag('action', ai, a.target);
      }
      if (a.op === 'type' && a.target) {
        const r = resolve(a.target);
        if (r) a.box = r.box;
        else tag('type', ai, a.target);
      }
    }
    for (const [ei, e] of (sc.effects || []).entries()) {
      if ((e.fx === 'zoom' || e.fx === 'highlight') && e.target) {
        const r = resolveTarget(bible, sc.screen, e.target, prefer);
        if (r) e.box = r.box;
        else tag('effect', ei, e.target);
      }
    }
  }
  return unresolved;
}

// ── skeptic ──
/** castSheet()'s return — the compact per-screen summary the writer/skeptic reason over. */
type CastSheet = ReturnType<typeof castSheet>;
/** write()'s revision-round feedback (writeScreenplayFreeform's retry loop). */
interface WriteFeedback {
  priorIssues: CritiqueIssue[];
  unresolvedTargets: UnresolvedTarget[];
}

const SKEPTIC_TOOL: ToolDef = {
  name: 'emit_screenplay_critique',
  description: 'Adversarially challenge the shot list for executability, grounding, and pacing.',
  input_schema: {
    type: 'object',
    properties: {
      ok: {
        type: 'boolean',
        description: 'false if the screenplay has shoot-breaking problems and should be rewritten',
      },
      issues: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            severity: { type: 'string', enum: ['blocker', 'warn', 'nit'] },
            note: { type: 'string' },
          },
          required: ['severity', 'note'],
        },
      },
      verdict: { type: 'string' },
    },
    required: ['ok', 'issues', 'verdict'],
  },
};
const SKEPTIC_SYSTEM = `You are the SCREENPLAY SKEPTIC — a line producer who kills problems before the
shoot. Given the CAST SHEET, the SHOT LIST, and a list of UNRESOLVED TARGETS
(actions referencing UI that does NOT exist on the named screen), challenge hard.

A BLOCKER is anything that makes the footage broken or unusable. These ARE
blockers — set ok=false (the screenplay will be rewritten to fix them):
- Any UNRESOLVED target (the controller can't act on UI that isn't there).
- Interacting with a form/submit element on a screen that HAS inputs WITHOUT
  preceding \`type\` actions filling those inputs — clicking Submit on a blank
  form looks broken on camera. Require realistic \`type\` beats first.
- A final-scene action that SUBMITS or NAVIGATES AWAY (e.g. clicking a Submit/CTA
  as the very last action) — it destroys the intended last frame. The video must
  HOLD on its final frame: end the last scene on a \`hover\`/\`moveTo\` over the CTA
  (button glowing), never a \`click\` that triggers submission/redirect.
- CTA is not the LAST scene, or the four-act order is broken.
- CAMERA SNAP: within ONE scene, a scroll/zoom anchor and the element the scene
  then clicks/types/hovers sit far apart on the page (their grounded box Y values
  differ by more than ~half a viewport). The camera would lurch across the page
  mid-scene — broken footage. A scene must settle near ONE location: scroll to
  the very element it acts on, not to a distant heading.
- CAMERA TELEPORT between scenes: a scene's first scroll target is a long way
  (more than ~a viewport) from where the previous scene left the camera, AND the
  scene then scrolls back toward the previous position — an out-and-back detour
  (e.g. bottom of page -> hero headline at the top -> back to the middle). Drop
  the detour; scenes must flow continuously, not bounce across the page.
- BRIEF COVERAGE: if the BRIEF explicitly asks to scroll through the whole page /
  every section / "down to the end", the shot list MUST actually reach the page's
  LAST section (the bottom-most section in the cast sheet), pausing on the
  sections in between. A tour that stops partway — never reaching the final
  section the brief asked for — is a blocker: the video doesn't do what was asked.
  (This was previously only a warning and shipped incomplete tours.)

- DEAD AIR / FROZEN PAGE: a SHOW/REVEAL scene meant to tour or scroll that uses a
  quick \`scroll\` then \`wait\`s or per-card \`hover\`s, leaving the page STATIC for
  more than ~2-3s, reads as a frozen, lifeless video. Tour scenes must keep the
  page moving with a single \`scrollThrough\` spanning the scene. (\`scrollThrough\`
  is the intended continuous-scroll op — it is NOT a camera teleport even when it
  travels far; that's the glide.) Only the hook hero, the filled form, and the CTA
  may hold still.

Warnings/nits (ok stays true): minor redundancy, small pacing drift. Total
duration should be ≈ 26-30s. Be specific in every note.`;

function userContent(extra: string): PromptContentBlock[] {
  return [{ type: 'text', text: extra }];
}

async function write(
  cast: CastSheet,
  feedback: WriteFeedback | null,
  prev: AssembledScreenplay | null,
): Promise<AssembledScreenplay> {
  // On a revision, hand back the PREVIOUS draft and require minimal edits — else
  // the model regenerates from scratch and oscillates (fixing one blocker drops
  // a prior fix). Edit, don't rewrite.
  let fb = '';
  if (feedback) {
    fb = `\n\nYOUR PREVIOUS DRAFT — revise it IN PLACE. Keep every scene, action,
and effect that is already fine; change ONLY what the issues below require, and
do NOT undo fixes from earlier rounds (e.g. if you added type beats, keep them):
${JSON.stringify(prev, null, 2)}

ISSUES TO FIX (every "blocker" is mandatory and must be resolved):
${JSON.stringify(feedback, null, 2)}`;
  }
  // Cast at the LLM boundary: callTool returns the model's captured tool input,
  // which strictly conforms to SCREENPLAY_TOOL's input_schema (title + scenes[]).
  return callTool<AssembledScreenplay>({
    model: config.authorModel,
    system: SYSTEM,
    content: userContent(`SITE BIBLE / CAST SHEET:\n${JSON.stringify(cast, null, 2)}${fb}`),
    tool: SCREENPLAY_TOOL,
  });
}

async function critique(
  cast: CastSheet,
  screenplay: AssembledScreenplay,
  unresolved: UnresolvedTarget[],
): Promise<ScreenplayCritique> {
  // Cast at the LLM boundary: callTool returns the model's captured tool input,
  // which strictly conforms to SKEPTIC_TOOL's input_schema.
  return callTool<ScreenplayCritique>({
    model: config.reviewModel || config.authorModel,
    system: SKEPTIC_SYSTEM,
    content: userContent(
      `CAST SHEET:\n${JSON.stringify(cast, null, 2)}\n\nSHOT LIST:\n${JSON.stringify(screenplay, null, 2)}\n\nUNRESOLVED TARGETS (shoot-breaking):\n${JSON.stringify(unresolved, null, 2)}`,
    ),
    tool: SKEPTIC_TOOL,
  });
}

// ── VISUAL skeptic — sees the ending the way a human does ────────────────────
// Text review is blind to WHERE on the page a button is. This marks the final
// scene's target on the real screenshot (a red box = "the video ends here") and
// asks a vision model the exact question a human asks: does this match the brief?
const VISUAL_TOOL: ToolDef = {
  name: 'emit_visual_verdict',
  description: 'Judge whether the RED-BOXED ending fulfills the brief.',
  input_schema: {
    type: 'object',
    properties: {
      observed: { type: 'string', description: 'what UI element the red box is on' },
      matchesBrief: { type: 'boolean' },
      issue: { type: 'string', description: 'if it does not match: what is wrong' },
      correctTarget: {
        type: 'string',
        description:
          'if it does not match: the EXACT visible text of the element the video SHOULD end on (copy it verbatim from the screenshot, e.g. a button label)',
      },
    },
    required: ['observed', 'matchesBrief'],
  },
};
const VISUAL_SYSTEM = `You are the SCREENPLAY's VISUAL SKEPTIC. You see a page screenshot with a RED BOX
marking exactly where the video will END — the cursor holds there on the final
frame. Judge ONLY the ending against the BRIEF, like a human reviewer would:
- If the brief names a specific ending element/button, is the red box ON that element?
- If the brief ends right after an action (e.g. filling a form), is the box on the
  natural follow-through — that form's OWN button — not an unrelated CTA elsewhere?
Report what the box is on (observed), whether it matches the brief (matchesBrief),
and if not, set correctTarget to the EXACT visible text of the element it SHOULD
end on (copy the label verbatim from the screenshot).`;

// Deterministically rewrite the final scene to END on `target` — don't rely on
// the LLM to obey the visual feedback. Finds which screen actually has the
// element (prefers the current final screen) and rebuilds the ending beats.
export function applyEndingFix(
  bible: Bible,
  screenplay: AssembledScreenplay,
  target: string,
): boolean {
  const norm = (s: string | null | undefined) => (s || '').trim().toLowerCase();
  const has = (s: ScoutScreen) =>
    s.elements.some(
      (e) =>
        norm(e.text) === norm(target) ||
        (norm(target).length > 2 && norm(e.text).includes(norm(target))),
    );
  const last = screenplay.scenes[screenplay.scenes.length - 1];
  let screenId = last.screen;
  if (!bible.screens.find((s) => s.id === screenId && has(s))) {
    const sc = bible.screens.find(has);
    if (!sc) return false; // target not on any scouted screen — can't fix
    screenId = sc.id;
  }
  last.screen = screenId;
  last.act = 'cta';
  last.intent = `Hold on the "${target}" button — the brief's intended ending.`;
  // PRESERVE the scene's functional actions (e.g. the form's type steps) — without
  // them the form never gets filled. Keep them, THEN glide the cursor to the target
  // button and hold. Only a non-functional ending scene is replaced outright.
  const functional = (last.actions || []).filter(
    (a) => a.op === 'type' || a.op === 'click' || a.op === 'navigate',
  );
  // GLIDE onto the CTA, never snap. Leaving the camera wherever the previous scene
  // ended and then `moveTo` the CTA causes a reverse lurch whenever the CTA sits
  // above that point (the tour scrolled past it). A `scrollThrough` to the SAME
  // target eases the camera onto the CTA first; the `moveTo` then lands without a
  // jump. scrollThrough target == moveTo target == CTA, so there's no intra-scene gap.
  last.actions = [
    ...functional,
    { op: 'scrollThrough', target, durationSec: 2.2 },
    { op: 'moveTo', target, durationSec: 0.8 },
    { op: 'wait', durationSec: 1.5 },
  ];
  last.durationSec = Math.max(
    last.durationSec || 0,
    last.actions.reduce((t, a) => t + (a.durationSec || 0.6), 0),
  );
  const caption = (last.effects || []).find((e) => e.fx === 'caption');
  last.effects = [{ fx: 'highlight', target }, ...(caption ? [caption] : [])];
  return true;
}

// FAITHFUL NAVIGATION — the writer (tuned for marketing reels) sometimes scripts
// a step that must SELECT/ACTIVATE something as a `moveTo`/`hover` (just point at
// it) instead of a `click`, so the flow never advances (e.g. it hovered the
// company card without selecting it, so the doc-list never loaded). The SCOUT
// already PROVED which clicks cause a real transition (status ok, url/dom change).
// We upgrade any matching moveTo/hover in the screenplay to a click — deterministic,
// generic, and not page-specific. The FINAL scene is never touched: the CTA must
// HOLD on its frame (a click there would navigate away).
export function enforceNavigationClicks(bible: Bible, screenplay: AssembledScreenplay): number {
  const norm = (s: string | null | undefined) => (s || '').toLowerCase().replace(/[\s\W]+/g, '');
  const navTargets = (bible.route || [])
    .filter(
      (w) =>
        w.status === 'ok' &&
        w.action?.type === 'click' &&
        w.action?.target &&
        /url|dom/.test(w.changed || ''),
    )
    .map((w) => norm(w.action.target))
    .filter((t) => t.length >= 3);
  if (!navTargets.length) return 0;
  const scenes = screenplay.scenes || [];
  let fixed = 0;
  for (let i = 0; i < scenes.length - 1; i++) {
    // never the final (CTA hold) scene
    for (const a of scenes[i].actions || []) {
      if ((a.op === 'moveTo' || a.op === 'hover') && a.target) {
        const t = norm(a.target);
        if (navTargets.some((n) => n.includes(t) || t.includes(n))) {
          a.op = 'click';
          fixed++;
        }
      }
    }
  }
  return fixed;
}

// CAMERA CONTINUITY — the bug I caught by eye: a scene scrolls/zooms to a
// heading at one end of the page, then acts on an element ~2,200px away, so the
// camera violently snaps mid-scene. Within a scene the camera must settle near
// ONE place. We detect a large doc-space vertical gap between a scroll/zoom
// anchor and the element the scene actually interacts with, and retarget the
// anchor to that element so the camera lands where the action is. Deterministic
// (boxes are grounded) — we don't trust the writer to re-anchor on request.
const SNAP_PX = 400; // a jump larger than ~half a viewport reads as broken
const boxCenterY = (b: BoxPx | null | undefined) => (b && b.length === 4 ? b[1] + b[3] / 2 : null);
export function fixCameraContinuity(screenplay: AssembledScreenplay): number {
  let fixes = 0;
  for (const sc of screenplay.scenes || []) {
    // The element the camera must rest on: the first real interaction in the scene,
    // ELSE (for a hold scene that only scrolls + highlights, like a CTA on the spine
    // path) the highlighted/zoomed element. Without this fallback a scene that
    // scrollThroughs to one place (e.g. the closing section) but highlights a button
    // elsewhere settles away from it — the ring ends up off-screen.
    const anchor: SceneAction | ScreenplayEffect | undefined =
      (sc.actions || []).find(
        (a) => ['click', 'moveTo', 'hover', 'type'].includes(a.op) && a.box,
      ) || (sc.effects || []).find((e) => (e.fx === 'highlight' || e.fx === 'zoom') && e.box);
    if (!anchor) continue;
    const ay = boxCenterY(anchor.box);
    const retarget = (item: SceneAction | ScreenplayEffect) => {
      const iy = boxCenterY(item.box);
      // `ay` mirrors the JS's implicit `iy - null → iy - 0` coercion (boxCenterY can
      // return null defensively; in practice anchor.box is always a real BoxPx here).
      if (iy == null || Math.abs(iy - (ay ?? 0)) <= SNAP_PX) return;
      item.target = anchor.target;
      item.box = anchor.box;
      fixes++;
    };
    // scrollThrough is a scroll too — if the scene glides to one place (e.g. the
    // page-bottom closing section) then acts on an element far above it (the CTA),
    // the moveTo whips the camera back. Re-anchor the glide to the acted-on element
    // so the camera settles ON it. (Previously only 'scroll' was reconciled, so CTA
    // scenes that used scrollThrough kept a large reverse lurch.)
    for (const a of sc.actions || [])
      if ((a.op === 'scroll' || a.op === 'scrollThrough') && a.box) retarget(a);
    for (const e of sc.effects || [])
      if ((e.fx === 'zoom' || e.fx === 'highlight') && e.box) retarget(e);
  }
  return fixes;
}

// SCROLL CONTINUITY across the whole film. fixCameraContinuity handles a snap
// WITHIN a scene (scroll anchor far from the element the scene acts on). This
// handles the other case I saw at the scene 2->3 boundary: the camera teleports
// across the page between scenes — scene 2 ends at the page bottom, scene 3
// opens by scrolling back to the hero headline at the very top, then down again.
// We flatten every camera-moving beat in order and drop "detour" scrolls: a
// scroll that lands far from BOTH the beat before and the beat after it, where
// those two neighbours are closer to each other than to the detour (an
// out-and-back spike). Only scroll beats are ever dropped — never interactions.
const SPIKE_PX = 700; // ~ a viewport height; a reverse jump larger than this is a teleport
/** One camera-moving beat flattened across the whole film (fixScrollContinuity). */
interface ContinuityBeat {
  sc: Scene;
  a: SceneAction;
  y: number;
}
export function fixScrollContinuity(screenplay: AssembledScreenplay): number {
  const beats: ContinuityBeat[] = [];
  for (const sc of screenplay.scenes || [])
    for (const a of sc.actions || [])
      if (['scroll', 'scrollThrough', 'moveTo', 'hover', 'click', 'type'].includes(a.op) && a.box)
        beats.push({ sc, a, y: a.box[1] + a.box[3] / 2 });
  let dropped = 0;
  for (let i = 1; i < beats.length - 1; i++) {
    const cur = beats[i];
    if (cur.a.op !== 'scroll') continue; // only drop scroll detours, never an interaction
    const prevY = beats[i - 1].y,
      nextY = beats[i + 1].y,
      y = cur.y;
    const spike =
      Math.abs(y - prevY) > SPIKE_PX &&
      Math.abs(y - nextY) > SPIKE_PX &&
      Math.abs(prevY - nextY) < Math.abs(y - prevY);
    if (!spike) continue;
    const acts = cur.sc.actions,
      idx = acts.indexOf(cur.a);
    if (idx < 0) continue;
    acts.splice(idx, 1);
    if (acts[idx] && acts[idx].op === 'wait') acts.splice(idx, 1); // its paired hold
    dropped++;
    beats.splice(i, 1);
    i--; // re-evaluate neighbours against the now-removed beat
  }
  return dropped;
}

// CONTINUOUS MOTION (deterministic safety net for the writer prompt). A SHOW/
// REVEAL scene that scrolls but doesn't click/type used to scroll for ~0.4s (the
// browser's built-in smooth scroll) and then sit FROZEN for the rest of the scene
// while the cursor hovered cards — that's the "barely scrolls / 15s static" bug
// the user saw. Collapse such a TOUR scene to ONE `scrollThrough` that glides to
// its deepest scroll target across the whole scene, so the page is in motion the
// entire time. Settle scenes (hook hero, any scene that clicks/types — the form,
// the CTA) are left untouched: they're SUPPOSED to hold still. Effects stay; they
// get measured at the scene's final (landed) position by the shoot.
export function preferContinuousScroll(screenplay: AssembledScreenplay): number {
  let converted = 0;
  for (const sc of screenplay.scenes || []) {
    if (sc.act === 'hook' || sc.act === 'cta') continue;
    const acts = sc.actions || [];
    if (acts.some((a) => a.op === 'click' || a.op === 'type')) continue; // settle scene
    // A scene that punches in / rings an element, or ends on a deliberate hold, IS a
    // settle scene (e.g. "scroll to section X, stop 2s, zoom X") — keep its
    // scroll-in→hold structure so the zoom has a still frame to land on. Collapsing
    // it to one continuous glide would remove the hold and the zoom would miss.
    if ((sc.effects || []).some((e) => e.fx === 'zoom' || e.fx === 'highlight')) continue;
    if (acts.length && acts[acts.length - 1].op === 'wait') continue;
    const scrolls = acts.filter((a) => a.op === 'scroll' || a.op === 'scrollThrough');
    if (!scrolls.length) continue; // not a tour scene
    if (acts.length === 1 && acts[0].op === 'scrollThrough') continue; // already a glide
    const dest = scrolls[scrolls.length - 1]; // glide to the deepest point of the tour
    const span = Math.max(
      2.5,
      sc.durationSec || acts.reduce((t, a) => t + (a.durationSec || 0.6), 0),
    );
    sc.actions = [
      {
        op: 'scrollThrough',
        target: dest.target,
        box: dest.box,
        resolvedKind: dest.resolvedKind,
        durationSec: +span.toFixed(1),
      },
    ];
    converted++;
  }
  return converted;
}

/** The slice of makeJobDir()'s result (paths.js) this stage uses — not in types.ts. */
interface JobPathsLike {
  dir: string;
}

async function visualFinalCheck(
  bible: Bible,
  screenplay: AssembledScreenplay,
  jobPaths: JobPathsLike,
): Promise<VisualVerdict> {
  try {
    const scenes = screenplay.scenes || [];
    const last = scenes[scenes.length - 1];
    if (!last) return { matchesBrief: true };
    const targets: Array<SceneAction | ScreenplayEffect> = [
      ...(last.actions || []),
      ...(last.effects || []),
    ].filter((t) => t.box);
    const tgt = targets[targets.length - 1]; // where the cursor finally rests
    const screen = bible.screens.find((s) => s.id === last.screen);
    if (!tgt || !screen?.screenshot) return { matchesBrief: true };
    const shot = path.join(jobPaths.dir, 'public', screen.screenshot);
    const [x, y, w, h] = tgt.box!.map((v) => Math.round(v * 2)); // scout screenshots are dsf 2 (tgt filtered by t.box above)
    const marked = path.join(jobPaths.dir, 'screenplay-final-frame.jpg');
    await sh([
      '-y',
      '-i',
      shot,
      '-vf',
      `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=red@1.0:t=10,scale=1100:-2`,
      '-frames:v',
      '1',
      marked,
    ]);
    const img = await imageBlock(marked);
    // Cast at the LLM boundary: callTool returns the model's captured tool input.
    const v = await callTool<VisualVerdict>({
      model: config.reviewModel || config.authorModel,
      system: VISUAL_SYSTEM,
      content: [
        {
          type: 'text',
          text: `BRIEF: ${bible.brief || '(none)'}\n\nThe RED BOX is where the video ENDS (final scene intent: "${last.intent}"). Judge the ending against the brief.`,
        },
        img,
      ],
      tool: VISUAL_TOOL,
    });
    log.info('visual skeptic', {
      matchesBrief: v.matchesBrief,
      observed: (v.observed || '').slice(0, 70),
      issue: (v.issue || '').slice(0, 90),
    });
    return v;
  } catch (e) {
    log.warn('visual skeptic skipped', { err: errMsg(e).split('\n')[0] });
    return { matchesBrief: true };
  }
}

// ── DECORATION — the LLM's job in the new architecture ───────────────────────
// The functional path is LOCKED (the proven spine). The LLM only adds
// cinematography on top: pacing, captions, zoom/highlight, and presentation-only
// beats. It physically cannot drop or downgrade a real click — so the film always
// performs the flow the brief required.
const DECOR_BEAT = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['drift', 'moveTo', 'hover', 'scroll', 'scrollThrough', 'wait'] },
    target: {
      type: 'string',
      description: "exact element/section text from this scene's screen (omit for drift/wait)",
    },
    durationSec: { type: 'number' },
  },
  required: ['op'],
};
// A standalone PRESENTATION scene — pure camera/cursor work (no functional action),
// inserted relative to the functional skeleton. This is how a JOURNEY the brief asks
// for (scroll the page, STOP on a section, ZOOM into some text) becomes a sequence of
// short scenes that each SETTLE on ONE element — so a zoom/highlight lands on the
// thing it names instead of cramming many scrolls into one giant scene.
const PRESENTATION_SCENE = {
  type: 'object',
  properties: {
    afterIdx: {
      type: 'integer',
      description:
        'Insert this scene AFTER the functional skeleton scene with this index. Use -1 to place it BEFORE the first functional action (right after any hook). Scenes with the same afterIdx play in array order.',
    },
    screen: { type: 'string', description: 'screen id from the cast sheet this beat is filmed on' },
    act: { type: 'string', enum: ['hook', 'show', 'reveal', 'cta'] },
    intent: { type: 'string' },
    durationSec: { type: 'number' },
    actions: {
      type: 'array',
      items: DECOR_BEAT,
      description:
        'camera/cursor only (drift/moveTo/hover/scroll/scrollThrough/wait). To STOP on a section, scrollThrough to it then a short wait. NEVER clicks/types.',
    },
    effects: { type: 'array', items: EFFECT },
  },
  required: ['afterIdx', 'actions'],
};
const DECOR_TOOL = {
  name: 'emit_decoration',
  description:
    'Add cinematography to a LOCKED functional shot list. You may NOT add/remove/reorder clicks, types, or navigations — those are fixed. You MAY add presentation-only scenes (scroll/hold/zoom) around them.',
  input_schema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      hook: {
        type: 'object',
        description: 'OPTIONAL 2-4s opening beat on the start screen (presentation only).',
        properties: {
          intent: { type: 'string' },
          durationSec: { type: 'number' },
          actions: { type: 'array', items: DECOR_BEAT },
          effects: { type: 'array', items: EFFECT },
        },
      },
      presentationScenes: {
        type: 'array',
        items: PRESENTATION_SCENE,
        description:
          'OPTIONAL standalone scroll/hold/zoom scenes interleaved with the functional ones (by afterIdx). Use these for a touring JOURNEY the brief describes — one scene per STOP, each settling on the element it emphasizes.',
      },
      scenes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            idx: { type: 'integer', description: 'the skeleton scene index this decorates' },
            act: { type: 'string', enum: ['hook', 'show', 'reveal', 'cta'] },
            intent: { type: 'string' },
            durationSec: { type: 'number' },
            leadBeats: {
              type: 'array',
              items: DECOR_BEAT,
              description:
                'presentation beats BEFORE the functional action (drift/scrollThrough to reach it)',
            },
            trailBeats: {
              type: 'array',
              items: DECOR_BEAT,
              description:
                'presentation beats AFTER (e.g. a `wait` to HOLD an opened dropdown ~1s)',
            },
            effects: { type: 'array', items: EFFECT },
          },
          required: ['idx'],
        },
      },
    },
    required: ['scenes'],
  },
};
const DECOR_SYSTEM = `You are the CINEMATOGRAPHER for a product-walkthrough shoot. You are given a
LOCKED functional shot list — the exact, PROVEN steps the video must perform
(clicks, typing, navigation), each on a known screen. These are FIXED: you may
NOT add, remove, reorder, or change any functional action. Your job is to make
the walkthrough look good and read clearly, per the BRIEF.

For each skeleton scene (by idx) set:
- durationSec — pace it. A login/form ~3-4s. A single click that REVEALS something
  (a dropdown / menu / panel) ~1.2-1.6s so the viewer SEES the result before moving
  on. If the brief says to show each item ~1 second, give each such scene ~1.2-1.5s
  AND add a short \`wait\` trailBeat so the opened element holds on screen.
- act (hook/show/reveal/cta — the LAST scene is the ending), and a one-sentence intent.
- effects: a \`caption\` (<=42 chars) narrating the step in the brief's language.
  Add \`zoom\`/\`highlight\` ONLY on scenes that settle on one element; the effect
  target MUST be exact text from THAT scene's screen in the cast sheet; time atSec
  AFTER the action and holdSec>=1.5 for zooms; don't over-use 'strong'.
- leadBeats (motion BEFORE the action — a drift, or a scrollThrough to bring the
  target into view) and trailBeats (AFTER — a wait to hold the result). These may
  ONLY be drift/moveTo/hover/scroll/scrollThrough/wait — NEVER clicks/types.

JOURNEYS → SEPARATE SCENES (important). When the brief describes a TOUR before or
after a functional action — "scroll down, stop on section X, zoom into text Y, keep
scrolling to the end, then scroll back up" — do NOT cram all that scrolling into one
scene's leadBeats. That makes one long scene with many scroll positions, and a zoom
can only be measured at ONE position, so it lands on the wrong thing. Instead emit a
\`presentationScenes\` entry for each DISTINCT STOP, anchored with \`afterIdx\` (use -1
to place a scene before the first functional action). Each such scene SETTLES on one
element:
  • to stop on a section: one \`scrollThrough\` to that section's exact text, then a
    short \`wait\` (~2s) — and a \`caption\` naming it.
  • to ZOOM/HIGHLIGHT a specific text: a scene whose scrollThrough LANDS on that exact
    text AND whose zoom/highlight \`target\` is that SAME exact text. The scroll target
    and the effect target MUST match — that is what makes the punch-in frame it.
  • a pure "keep scrolling to the bottom" or "scroll back to the top" leg is its own
    scene with a single scrollThrough (target the last/first section) and no zoom.
Order scenes the way the brief narrates the journey. A zoom/highlight belongs ONLY on
a scene that settles on its target — never on a scene that is still scrolling past it.

Optionally add a 'hook' opening beat (2-4s, presentation only) on the start screen.
Keep it tight and energetic. Return decoration for EVERY scene idx.`;

async function decorateScreenplay(
  bible: Bible,
  skeleton: SkeletonScene[],
): Promise<DecoratedScreenplay> {
  const view = skeleton.map((sk, idx) => ({
    idx,
    kind: sk.kind,
    screen: sk.screen,
    functional: sk.functional.map((f) => ({ op: f.op, target: f.target })),
  }));
  const cast = castSheet(bible);
  return callTool<DecoratedScreenplay>({
    model: config.authorModel,
    system: DECOR_SYSTEM,
    content: [
      {
        type: 'text',
        text: `BRIEF: ${bible.brief || '(none)'}\n\nLOCKED FUNCTIONAL SKELETON (decorate by idx; do NOT change these actions):\n${JSON.stringify(view, null, 2)}\n\nCAST SHEET (for caption/effect target grounding):\n${JSON.stringify(cast, null, 2)}`,
      },
    ],
    tool: DECOR_TOOL,
  });
}

// Map each redacted type field to the real text to type, taken from the brief.
const TYPEVALUES_TOOL = {
  name: 'emit_type_values',
  description: 'Map each input field to the exact text to type, per the brief.',
  input_schema: {
    type: 'object',
    properties: {
      values: {
        type: 'array',
        items: {
          type: 'object',
          properties: { field: { type: 'string' }, value: { type: 'string' } },
          required: ['field', 'value'],
        },
      },
    },
    required: ['values'],
  },
};
// Levenshtein edit distance (small strings only) — for the verbatim-snap below.
function editDistance(a: string, b: string) {
  const m = a.length,
    n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

// The model occasionally mis-transcribes a value the brief QUOTES verbatim (we saw
// "add jellyfish" typed as "add jellysh"). When the brief quotes a phrase and the
// returned value is an exact-or-near match of it, snap to the quote so what's typed
// on screen matches what the user asked for. Conservative: only snaps to a quoted
// phrase, only on an exact normalized match or a small edit distance (≤25% of length).
function snapToBriefQuotes(value: string, brief: string | null | undefined) {
  if (!value || !brief) return value;
  const quotes = [...brief.matchAll(/["“”']([^"“”']{2,80})["“”']/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  if (!quotes.length) return value;
  const norm = (s: string) => s.toLowerCase().replace(/[\s\W]+/g, '');
  const nv = norm(value);
  if (!nv) return value;
  for (const q of quotes) if (norm(q) === nv) return q; // exact (ignoring case/spacing)
  for (const q of quotes) {
    const nq = norm(q);
    if (
      Math.abs(nq.length - nv.length) <= 4 &&
      editDistance(nq, nv) <= Math.max(1, Math.round(nq.length * 0.25))
    )
      return q;
  }
  return value;
}

async function resolveTypeValues(
  brief: string | null | undefined,
  fields: (string | undefined)[],
): Promise<Record<string, string>> {
  const r = await callTool<{ values?: { field: string; value: string }[] }>({
    model: config.authorModel,
    system:
      'Given a BRIEF and a list of input FIELD labels, return the exact text to type into each, taken VERBATIM from the brief — copy quoted phrases, credentials, URLs, and search terms character-for-character (do not paraphrase, correct, or re-spell them). Match by meaning: a login ID / number to an ID field, a password to a password field. If the brief gives no value for a field, return an empty string.',
    content: [
      {
        type: 'text',
        text: `BRIEF: ${brief || '(none)'}\n\nFIELDS:\n${JSON.stringify(fields, null, 2)}`,
      },
    ],
    tool: TYPEVALUES_TOOL,
  });
  const map: Record<string, string> = {};
  for (const v of r.values || []) map[v.field] = snapToBriefQuotes(v.value, brief);
  return map;
}

// LITERAL path: an EXPLICIT shot-list brief is followed verbatim. We build scenes
// straight from the parsed beats — no hook/CTA injection, no four-act decorator,
// no continuity rewrites (the brief is the direction). Hovers stay hovers; a
// menu tour is ONE continuous scene; a "scroll to X, stay Ns" becomes a glide +
// hold; "scroll up fast" glides back to the top of the page.
// Expand "hover each item from A to B" into every nav item A..B. The brief planner
// can't see the page, so it emits target=A, to=B; here we have the bible's start
// screen (elements in DOM order, with boxes). Take the contiguous run from A to B
// that sits in the SAME header row as A (so we sweep the real nav, not unrelated
// elements that merely fall between them in the DOM).
function navRange(
  bible: Bible,
  fromLabel: string | null | undefined,
  toLabel: string | null | undefined,
): string[] {
  const els = bible.screens?.[0]?.elements || [];
  const n = (s: string | null | undefined) => (s || '').toLowerCase().replace(/[\s\W]+/g, '');
  const idxOf = (label: string | null | undefined) => {
    const t = n(label);
    let fuzzy = -1;
    for (let k = 0; k < els.length; k++) {
      const e = n(els[k].text);
      if (!e) continue;
      if (e === t) return k; // exact match wins
      if (fuzzy < 0 && (e.includes(t) || t.includes(e))) fuzzy = k;
    }
    return fuzzy;
  };
  const fi = idxOf(fromLabel),
    ti = idxOf(toLabel);
  if (fi < 0 || ti < 0) return [fromLabel, toLabel].filter((x): x is string => !!x);
  const [lo, hi] = fi <= ti ? [fi, ti] : [ti, fi];
  const bandY = els[fi].box?.[1] ?? 0;
  const out = [];
  for (let k = lo; k <= hi; k++) {
    const e = els[k];
    if (e?.text && (!e.box || Math.abs((e.box[1] || 0) - bandY) <= 30)) out.push(e.text);
  }
  return out.length ? out : [fromLabel, toLabel].filter((x): x is string => !!x);
}

async function writeScreenplayLiteral({
  bible,
  jobPaths,
  briefPlan,
}: {
  bible: Bible;
  jobPaths: JobPathsLike;
  briefPlan: BriefPlan;
}): Promise<Screenplay> {
  const startScreen = bible.screens?.[0]?.id ?? '';
  const beats = briefPlan.beats || [];

  // A real text on the start screen for "scroll to top": its first heading/section
  // label, else the bible's hero/title — so ground() can resolve it to a box.
  const startScreenObj = bible.screens?.[0];
  const topTarget =
    startScreenObj?.sections?.[0]?.label ||
    bible.narrative?.title ||
    bible.narrative?.logline ||
    (bible.brief || 'Walkthrough').slice(0, 60);

  const scenes: Scene[] = [];
  const mkScene = (intent: string, actions: SceneAction[]): Scene => ({
    act: 'show',
    screen: startScreen,
    intent,
    actions,
    effects: [],
    durationSec: +actions.reduce((t, a) => t + (a.durationSec || 0), 0).toFixed(1),
  });

  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    if (b.op === 'hover') {
      // Consecutive hover beats collapse into ONE continuous menu-tour scene.
      const items: SceneAction[] = [];
      let j = i;
      while (j < beats.length && beats[j].op === 'hover') {
        const bj = beats[j];
        const dur = bj.seconds || 1;
        // a range hover ("each item from A to B") expands to every nav item A..B;
        // a plain hover is just its one target.
        const targets = bj.to ? navRange(bible, bj.target, bj.to) : [bj.target];
        for (const t of targets) if (t) items.push({ op: 'hover', target: t, durationSec: dur });
        j++;
      }
      const labels = items
        .map((a) => a.target)
        .filter(Boolean)
        .join(' → ');
      scenes.push(mkScene(`Hover ${labels}`.slice(0, 80), items));
      i = j - 1;
    } else if (b.op === 'scroll') {
      const actions: SceneAction[] = [
        { op: 'scrollThrough', target: b.target ?? undefined, durationSec: b.seconds || 3 },
      ];
      // A trailing wait beat ("stay Ns") becomes a hold inside the same scene.
      if (beats[i + 1] && beats[i + 1].op === 'wait') {
        actions.push({ op: 'wait', durationSec: beats[i + 1].seconds || 2 });
        i++;
      }
      scenes.push(mkScene(`Scroll to ${b.target || 'section'}`.slice(0, 80), actions));
    } else if (b.op === 'scrollTop') {
      scenes.push(
        mkScene('Scroll back to top', [
          { op: 'scrollThrough', target: topTarget, durationSec: b.seconds || 1.4 },
        ]),
      );
    } else if (b.op === 'click' || b.op === 'type') {
      // typing needs time to be READ on screen (the shoot holds ~0.8s after typing);
      // a submitting type also presses Enter and holds ~1.6s for the results to render.
      const dur = b.op === 'type' ? (b.submit ? 4 : 2.4) : 1.2;
      const a: SceneAction = {
        op: b.op,
        target: b.target ?? undefined,
        ...(b.value ? { value: b.value } : {}),
        ...(b.op === 'type' && b.submit ? { submit: true } : {}),
        verify: true,
        durationSec: dur,
      };
      scenes.push(
        mkScene(`${b.op === 'click' ? 'Click' : 'Type'} ${b.target || ''}`.slice(0, 80), [a]),
      );
    } else if (b.op === 'wait') {
      // Standalone wait (not following a scroll — those are consumed above).
      scenes.push(mkScene('Hold', [{ op: 'wait', durationSec: b.seconds || 2 }]));
    }
  }

  // Title: collapse newlines/whitespace and cut on a WORD boundary with an ellipsis —
  // never mid-word ("…and type in t"). The full brief lives on bible.brief regardless.
  const rawTitle = (bible.narrative?.title || bible.brief || 'Walkthrough')
    .replace(/\s+/g, ' ')
    .trim();
  const title =
    rawTitle.length <= 60 ? rawTitle : `${rawTitle.slice(0, 57).replace(/\s+\S*$/, '')}…`;
  const screenplay = { title, scenes };
  const unresolved = ground(bible, screenplay);

  const totalSec = (screenplay.scenes || []).reduce((t, s) => t + (s.durationSec || 0), 0);
  const out = {
    title: screenplay.title,
    startUrl: bible.startUrl,
    viewport: bible.viewport,
    colorScheme: bible.colorScheme,
    fps: 30,
    totalDurationSec: +totalSec.toFixed(1),
    scenes: screenplay.scenes,
    unresolved,
    literal: true,
  };
  await fs.writeFile(path.join(jobPaths.dir, 'screenplay.json'), JSON.stringify(out, null, 2));
  log.info('wrote screenplay (literal)', {
    scenes: out.scenes?.length,
    totalSec: out.totalDurationSec,
    unresolved: unresolved.length,
    literal: true,
  });
  return out;
}

// PRIMARY path: drive the screenplay from the scout's PROVEN functional spine.
// The spine is authoritative (every real click/type/navigation, in order, on the
// right screen); the LLM only decorates. This is what makes the film stick to the
// brief on any site without per-site code — and why there's no enforce/patch step.
export async function writeScreenplay({
  bible,
  jobPaths,
  briefPlan,
}: {
  bible: Bible;
  jobPaths: JobPathsLike;
  briefPlan?: BriefPlan | null;
}): Promise<Screenplay> {
  // LITERAL BRIEF MODE — an explicit shot list is followed verbatim: no injected
  // hook/CTA, no four-act decoration, no continuity rewrites. The brief IS the
  // direction. Only engages when the brief planner marked it explicit.
  if (briefPlan?.explicit) return writeScreenplayLiteral({ bible, jobPaths, briefPlan });

  const spine = buildSpine(bible);

  // No proven functional path (e.g. a single-page marketing site the scout only
  // scrolled) → fall back to the original free-authoring flow tuned for reels.
  if (!spine.length) return writeScreenplayFreeform({ bible, jobPaths });

  // Fill the real values for type steps from the brief (redacted in the bible).
  const typeFields = [...new Set(spine.filter((s) => s.op === 'type').map((s) => s.target))];
  if (typeFields.length) {
    try {
      const vals = await resolveTypeValues(bible.brief, typeFields);
      for (const s of spine)
        if (s.op === 'type') s.value = (s.target ? vals[s.target] : undefined) ?? s.value ?? '';
    } catch (e) {
      log.warn('type-value resolution failed', {
        err: (e instanceof Error ? e.message : String(e)).split('\n')[0],
      });
    }
  }

  const skeleton = buildSkeleton(spine);
  let decorated = null;
  try {
    decorated = await decorateScreenplay(bible, skeleton);
  } catch (e) {
    log.warn('decoration failed — using functional defaults', {
      err: (e instanceof Error ? e.message : String(e)).split('\n')[0],
    });
  }

  const screenplay = assembleScreenplay(skeleton, decorated, bible);
  let unresolved = ground(bible, screenplay);
  // Continuity passes touch PRESENTATION beats only (functional actions are locked).
  const glides = preferContinuousScroll(screenplay);
  if (glides) unresolved = ground(bible, screenplay);
  const snaps = fixCameraContinuity(screenplay);
  const detours = fixScrollContinuity(screenplay);
  if (snaps || detours) unresolved = ground(bible, screenplay);

  // END-ON-PAYOFF — same skeptic the freeform path uses. The spine locks the
  // functional actions but says nothing about where the camera RESTS at the end; for
  // a form fill the brief wants to settle on the form's OWN submit button, not just
  // sit on the last typed field. Screenshot-judge the final frame and, if it's wrong,
  // fix it in code (applyEndingFix preserves the type steps, then glides to the button).
  try {
    const visual = await visualFinalCheck(bible, screenplay, jobPaths);
    if (
      visual.matchesBrief === false &&
      visual.correctTarget &&
      applyEndingFix(bible, screenplay, visual.correctTarget)
    ) {
      unresolved = ground(bible, screenplay);
      log.info('applied deterministic ending fix (spine)', { target: visual.correctTarget });
    }
  } catch (e) {
    log.warn('ending check skipped (spine)', {
      err: (e instanceof Error ? e.message : String(e)).split('\n')[0],
    });
  }
  log.info('screenplay from spine', {
    spineSteps: spine.length,
    scenes: screenplay.scenes.length,
    decorated: !!decorated,
    unresolved: unresolved.length,
  });

  const totalSec = (screenplay.scenes || []).reduce((t, s) => t + (s.durationSec || 0), 0);
  const out = {
    title: screenplay.title,
    startUrl: bible.startUrl,
    viewport: bible.viewport,
    colorScheme: bible.colorScheme,
    fps: 30,
    totalDurationSec: +totalSec.toFixed(1),
    revised: false,
    fromSpine: true,
    scenes: screenplay.scenes,
    unresolved,
  };
  await fs.writeFile(path.join(jobPaths.dir, 'screenplay.json'), JSON.stringify(out, null, 2));
  log.info('wrote screenplay', {
    scenes: out.scenes?.length,
    totalSec: out.totalDurationSec,
    unresolved: unresolved.length,
    fromSpine: true,
  });
  return out;
}

// LEGACY free-authoring fallback (spine-less sites): the LLM invents the shot list
// from the cast sheet. Used only when the scout proved no functional path.
async function writeScreenplayFreeform({
  bible,
  jobPaths,
}: {
  bible: Bible;
  jobPaths: JobPathsLike;
}): Promise<Screenplay> {
  const cast = castSheet(bible);

  // Write -> ground -> critique, looping until the skeptic passes (no blockers
  // and every target resolved) or we hit the round cap. Fixing one blocker can
  // surface another, so a single pass isn't enough; the cap bounds cost.
  const MAX_ROUNDS = 4;
  let screenplay: AssembledScreenplay | undefined;
  let unresolved: UnresolvedTarget[] = [];
  let review: ScreenplayCritique | undefined;
  let visual: VisualVerdict | undefined;
  let feedback: WriteFeedback | null = null;
  let prev: AssembledScreenplay | null = null;
  let round = 0;
  while (true) {
    round++;
    try {
      screenplay = await write(cast, feedback, prev);
      unresolved = ground(bible, screenplay);
      // Make navigation faithful (selection steps must be real clicks) BEFORE the
      // tour-collapse pass, so an upgraded click protects its scene from collapse.
      const navFixed = enforceNavigationClicks(bible, screenplay);
      if (navFixed) log.info('enforced navigation clicks', { navFixed });
      // Keep the camera moving: convert frozen tour scenes (scroll + park) into a
      // single continuous glide so the page never sits static mid-tour.
      const glides = preferContinuousScroll(screenplay);
      if (glides) {
        log.info('continuous scroll', { glides });
        unresolved = ground(bible, screenplay);
      }
      // Kill mid-scene camera snaps deterministically (re-anchor scroll/zoom to
      // the element the scene acts on) before critique even sees the draft.
      const snapsFixed = fixCameraContinuity(screenplay);
      if (snapsFixed) log.info('fixed camera continuity', { snapsFixed });
      const detoursDropped = fixScrollContinuity(screenplay);
      if (detoursDropped) log.info('dropped scroll detours', { detoursDropped });
      if (snapsFixed || detoursDropped) unresolved = ground(bible, screenplay);
      review = await critique(cast, screenplay, unresolved);
      visual = await visualFinalCheck(bible, screenplay, jobPaths); // sees the ending

      // If the visual skeptic says the ending is wrong, FIX IT IN CODE using the
      // exact element it named — don't depend on the writer to comply.
      let endingWrong = visual.matchesBrief === false;
      if (
        endingWrong &&
        visual.correctTarget &&
        applyEndingFix(bible, screenplay, visual.correctTarget)
      ) {
        unresolved = ground(bible, screenplay);
        log.info('applied deterministic ending fix', { target: visual.correctTarget });
        endingWrong = false;
      }
      const blockers = (review.issues || []).filter((i) => i.severity === 'blocker').length;
      log.info('screenplay round', {
        round,
        scenes: screenplay.scenes?.length,
        unresolved: unresolved.length,
        ok: review.ok,
        blockers,
        endingOk: !endingWrong,
      });
      if ((review.ok !== false && unresolved.length === 0 && !endingWrong) || round >= MAX_ROUNDS)
        break;
      feedback = { priorIssues: review.issues, unresolvedTargets: unresolved };
      prev = screenplay;
    } catch (e) {
      // A transient crash mid-round must not lose a good earlier draft.
      log.warn('screenplay round errored', {
        round,
        err: (e instanceof Error ? e.message : String(e)).split('\n')[0],
      });
      if (screenplay) break;
      throw e;
    }
  }
  // The loop only exits after a draft exists (success break, or the catch's
  // `if (screenplay) break`); assert it so the return object is fully typed.
  if (!screenplay) throw new Error('screenplay authoring produced no draft');
  const revised = round > 1;

  const totalSec = (screenplay.scenes || []).reduce((t, s) => t + (s.durationSec || 0), 0);
  const out = {
    title: screenplay.title,
    startUrl: bible.startUrl,
    viewport: bible.viewport,
    colorScheme: bible.colorScheme,
    fps: 30,
    totalDurationSec: +totalSec.toFixed(1),
    revised,
    scenes: screenplay.scenes,
    critique: review,
    visualVerdict: visual,
    unresolved,
  };
  await fs.writeFile(path.join(jobPaths.dir, 'screenplay.json'), JSON.stringify(out, null, 2));
  log.info('wrote screenplay', {
    scenes: out.scenes?.length,
    totalSec: out.totalDurationSec,
    unresolved: unresolved.length,
    revised,
  });
  return out;
}
