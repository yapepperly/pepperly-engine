// THE FUNCTIONAL SPINE — the heart of the redesign.
//
// The scout already PROVED a working path through the site (login → select
// company → press each filter). That proven trace is ground truth. The old
// pipeline threw it away, let an LLM re-imagine the steps from a summary, and the
// LLM dropped real clicks (e.g. the company selection) — which we then chased
// with patches. Here we keep the proven path AUTHORITATIVE: the LLM may only
// DECORATE it (pacing, captions, zoom, presentation beats); it cannot add, drop,
// reorder, or downgrade a functional action. So the film always sticks to the
// flow the brief required, on any site, with no per-site code.
//
// Pure functions only (no Claude / no IO) so they can be unit-tested against a
// saved bible. The LLM decoration + orchestration lives in screenplay.js.
import type {
  ActionOp,
  Bible,
  RouteAction,
  Scene,
  SceneAct,
  SceneAction,
  ScreenplayEffect,
  SkeletonScene,
  SpineStep,
} from '../types.js';

// ── Local types (typed-rename support only — no behavior) ───────────────────
// NOTE on types.ts mismatch: Scene.screen (types.ts:204) is a non-optional
// `string`, but assembleScreenplay() below can only ever offer a fallback chain
// ending in `bible.screens?.[0]?.id`, which is `string | undefined` when the
// scout captured no screens at all. In practice the scout always captures at
// least the start screen, so this can't happen in a real bible — the JS this
// was ported from made the same assumption implicitly (it just let `undefined`
// flow through). We assert it with `!` at the few construction sites below
// rather than widening Scene.screen (which is shared with the rest of the
// pipeline and correctly non-optional everywhere else).

/** One decorator/presentation beat as the DECOR_BEAT tool schema emits it
 * (screenplay.ts). The model can only pick a PRESENTATION_OPS op; sanitizeBeats()
 * defends against anything else (or a malformed/missing field) coming back. */
export interface DecoratorBeat {
  op?: string;
  target?: string;
  durationSec?: number;
}

/** One decorated functional scene — DECOR_TOOL's `scenes[]` items (screenplay.ts). */
export interface DecoratedScene {
  idx: number;
  act?: SceneAct;
  intent?: string;
  durationSec?: number;
  leadBeats?: DecoratorBeat[];
  trailBeats?: DecoratorBeat[];
  effects?: ScreenplayEffect[];
}

/** A standalone presentation scene — DECOR_TOOL's `presentationScenes[]` items. */
export interface DecoratedPresentationScene {
  afterIdx: number;
  screen?: string;
  act?: SceneAct;
  intent?: string;
  durationSec?: number;
  actions?: DecoratorBeat[];
  effects?: ScreenplayEffect[];
}

/** The optional opening hook beat — DECOR_TOOL's `hook`. */
export interface DecoratedHook {
  intent?: string;
  durationSec?: number;
  actions?: DecoratorBeat[];
  effects?: ScreenplayEffect[];
}

/** emit_decoration tool result (DECOR_TOOL, screenplay.ts decorateScreenplay()) —
 * the cinematography layered onto the locked functional skeleton. Callers should
 * do ONE cast to this shape at the callTool() boundary (see screenplay.ts). */
export interface DecoratedScreenplay {
  title?: string;
  hook?: DecoratedHook;
  presentationScenes?: DecoratedPresentationScene[];
  scenes: DecoratedScene[];
}

// Extract the proven, state-changing actions in order, each tagged with the
// screen it acts ON (the screen captured just before it — where its target lives).
export function buildSpine(bible: Bible): SpineStep[] {
  const route = bible.route || [];
  const spine: SpineStep[] = [];
  let current: string | null = route[0]?.screen || bible.screens?.[0]?.id || null; // screen before next action
  for (const w of route) {
    const a = (w.action || {}) as RouteAction; // cast: defensive `|| {}` kept from the JS
    const isType = a.type === 'type' && (w.status === 'reveal' || w.status === 'ok');
    const isNav = a.type === 'navigate' && w.status === 'ok';
    const isClick = a.type === 'click' && w.status === 'ok';
    // A wait is a required DWELL beat (the brief's "wait for the reply") — no target,
    // but it must survive into the film so the shoot holds while the async result
    // renders. It's proven by the scout (it saw the page change while waiting).
    const isWait = a.type === 'wait' && (w.status === 'reveal' || w.status === 'ok');
    if ((isType || isClick || isNav) && a.target) {
      spine.push({
        op: isType ? 'type' : isNav ? 'navigate' : 'click',
        target: a.target,
        value: a.value, // redacted in the bible; real value re-derived from the brief
        provenFrac: a.provenFrac || null, // WHERE the scout clicked (disambiguates same-text elements)
        screen: current,
        resultScreen: w.screen || current,
        verify: true,
      });
    } else if (isWait) {
      spine.push({
        op: 'wait',
        holdSec: a.holdSec || 6,
        screen: current,
        resultScreen: w.screen || current,
      });
    }
    // A state-changing step advances which screen the NEXT action's target lives on.
    if (w.status === 'ok' && w.screen) current = w.screen;
  }
  return spine;
}

// Group the spine into a deterministic FUNCTIONAL scene skeleton. Consecutive
// type steps + the submit click that follows them on the same screen become one
// "form" scene (a login); every other functional action is its own beat so the
// decorator can pace each one (e.g. hold each filter's dropdown ~1s). Functional
// actions are LOCKED here — they carry verify:true into the shoot.
export function buildSkeleton(spine: SpineStep[]): SkeletonScene[] {
  const scenes: SkeletonScene[] = [];
  let i = 0;
  while (i < spine.length) {
    const s = spine[i];
    if (s.op === 'type') {
      // Collect the run of types on this screen + an immediately-following submit.
      const fns: SpineStep[] = [];
      const screen = s.screen;
      while (i < spine.length && spine[i].op === 'type' && spine[i].screen === screen) {
        fns.push(spine[i]);
        i++;
      }
      if (i < spine.length && spine[i].op === 'click' && spine[i].screen === screen) {
        fns.push(spine[i]);
        i++;
      }
      scenes.push({
        kind: 'form',
        screen,
        functional: fns,
        defaultIntent: 'fill in the form and submit',
      });
    } else {
      const defaultIntent =
        s.op === 'wait' ? 'wait for the response to appear' : `interact with "${s.target}"`;
      scenes.push({ kind: 'action', screen: s.screen, functional: [s], defaultIntent });
      i++;
    }
  }
  return scenes;
}

// Strip any functional op a decorator may have slipped into presentation beats —
// only camera/cursor motion is allowed around the locked functional actions.
// Typed as ReadonlySet<string> (not Set<ActionOp>) so `.has()` accepts the loosely
// typed `op?: string` coming back from decorator JSON without a cast per call site.
const PRESENTATION_OPS: ReadonlySet<string> = new Set([
  'drift',
  'moveTo',
  'hover',
  'scroll',
  'scrollThrough',
  'wait',
]);
// A "real" payoff action the film should land on. Anything after it in the final
// scene is trimmed to dwells only — trailing camera moves would scroll off the payoff.
const PAYOFF_OPS: ReadonlySet<string> = new Set(['type', 'click', 'navigate']);
function sanitizeBeats(beats: DecoratorBeat[] | undefined): SceneAction[] {
  return (Array.isArray(beats) ? beats : [])
    .filter((b): b is DecoratorBeat & { op: string } => !!b && !!b.op && PRESENTATION_OPS.has(b.op))
    .map((b) => ({
      op: b.op as ActionOp, // PRESENTATION_OPS narrows this to the presentation subset of ActionOp
      ...(b.target ? { target: b.target } : {}),
      ...(b.durationSec ? { durationSec: b.durationSec } : {}),
    }));
}

// Build a standalone PRESENTATION scene (pure camera/cursor, no functional action)
// from a decorator entry. Its screen defaults to the functional scene it's anchored
// near so grounding can resolve its effect/scroll targets.
function presentationScene(p: DecoratedPresentationScene, fallbackScreen: string | null): Scene {
  const acts = sanitizeBeats(p.actions);
  return {
    act: p.act || 'show',
    screen: (p.screen || fallbackScreen)!, // see types.ts mismatch note at top of file
    intent: p.intent || 'tour the page',
    actions: acts.length ? acts : [{ op: 'scrollThrough', durationSec: p.durationSec || 3 }],
    effects: Array.isArray(p.effects) ? p.effects : [],
    durationSec: p.durationSec || 3,
  };
}

/** assembleScreenplay()'s output before grounding/continuity passes run — a plain
 * { title, scenes } pair (screenplay.ts adds startUrl/viewport/fps/etc. on top to
 * build the final Screenplay written to disk). */
export interface AssembledScreenplay {
  title: string;
  scenes: Scene[];
}

// Merge the LLM decoration onto the functional skeleton. The decoration is keyed
// by skeleton index; anything missing or malformed falls back to safe defaults so
// the FUNCTIONAL video always works even if decoration is weak/absent. The
// decorator may ALSO add presentation-only scenes (scroll/hold/zoom) interleaved by
// `afterIdx`: -1 places a scene before the first functional action, k places it
// after functional scene k. This lets a touring journey become several short scenes
// that each settle on one element (so zoom/highlight measure cleanly — see shoot).
export function assembleScreenplay(
  skeleton: SkeletonScene[],
  decorated: DecoratedScreenplay | null,
  bible: Bible,
): AssembledScreenplay {
  const decoScenes = new Map((decorated?.scenes || []).map((d) => [d.idx, d]));
  const defaultDur = (sc: SkeletonScene) => {
    if (sc.kind === 'action' && sc.functional[0]?.op === 'wait')
      return sc.functional[0].holdSec || 6; // dwell the full wait
    return sc.kind === 'form' ? 4 : sc.functional.length === 1 ? 1.6 : 2.5;
  };
  const startScreen: string | null = bible.screens?.[0]?.id || null;
  const screenAt = (idx: number): string | null =>
    (idx >= 0 ? skeleton[idx]?.screen : skeleton[0]?.screen) || startScreen;
  // Group presentation scenes by the functional index they attach after.
  const presByAfter = new Map<number, DecoratedPresentationScene[]>();
  for (const p of decorated?.presentationScenes || []) {
    if (!p || typeof p.afterIdx !== 'number') continue;
    if (!presByAfter.has(p.afterIdx)) presByAfter.set(p.afterIdx, []);
    presByAfter.get(p.afterIdx)!.push(p);
  }
  const scenes: Scene[] = [];
  const emitPres = (afterIdx: number) =>
    (presByAfter.get(afterIdx) || []).forEach((p) =>
      scenes.push(presentationScene(p, screenAt(afterIdx))),
    );

  // Optional opening hook (presentation only, on the start screen).
  if (decorated?.hook && bible.screens?.[0]) {
    const h = decorated.hook;
    scenes.push({
      act: 'hook',
      screen: bible.screens[0].id,
      intent: h.intent || 'set the scene',
      actions: sanitizeBeats(h.actions).length
        ? sanitizeBeats(h.actions)
        : [{ op: 'drift', durationSec: 2 }],
      effects: Array.isArray(h.effects) ? h.effects : [],
      durationSec: h.durationSec || 3,
    });
  }

  emitPres(-1); // presentation scenes that play before the first functional action

  skeleton.forEach((sk, idx) => {
    const d = decoScenes.get(idx);
    let lead = sanitizeBeats(d?.leadBeats);
    const trail = sanitizeBeats(d?.trailBeats);
    // A SETTLE scene (type/click) positions itself — the shoot scrolls the proven
    // target into view. A decorator-added lead page-scroll then just glides the camera
    // AWAY (often to a different section) right before the action yanks it back. Drop
    // lead page-scrolls on settle scenes so the camera goes straight to the action
    // (e.g. fill the form) instead of scroll-down-then-jump-up.
    if (sk.functional.some((f) => f.op === 'type' || f.op === 'click')) {
      lead = lead.filter((b) => b.op !== 'scroll' && b.op !== 'scrollThrough');
    }
    const functional: SceneAction[] = sk.functional.map((f) =>
      f.op === 'wait'
        ? // A wait is a pure dwell — no target, no verify; its durationSec IS the hold.
          { op: 'wait', durationSec: f.holdSec || 6 }
        : // types.ts mismatch: SpineStep (types.ts:241) has no `durationSec` field — this
          // read is dead code carried over from the JS (always undefined; buildSpine()
          // never sets it). Cast rather than silently dropping the (no-op) expression.
          {
            op: f.op,
            target: f.target,
            ...(f.value != null ? { value: f.value } : {}),
            ...(f.provenFrac ? { provenFrac: f.provenFrac } : {}),
            verify: true,
            durationSec: (f as SpineStep & { durationSec?: number }).durationSec,
          },
    );
    scenes.push({
      act: d?.act || (idx === skeleton.length - 1 ? 'cta' : 'show'),
      screen: sk.screen!, // see types.ts mismatch note at top of file
      intent: d?.intent || sk.defaultIntent,
      actions: [...lead, ...functional, ...trail],
      effects: Array.isArray(d?.effects) ? d!.effects! : [],
      durationSec: d?.durationSec || defaultDur(sk),
    });
    emitPres(idx); // presentation scenes anchored after this functional scene
  });

  // END ON THE PAYOFF. The film's LAST scene must land on its functional action, not
  // wander off it. A decorator often appends a trailing camera move (e.g. hover "Roll
  // the first take") after the last type/click — which scrolls the camera AWAY from
  // what it just did, so the video ends on the wrong element instead of the filled
  // form / clicked CTA. Trim trailing camera moves after the final functional beat of
  // the final scene and hold (wait) on the result instead. Only applies when the last
  // scene actually has a functional action (a pure-presentation ending is left alone).
  const lastScene = scenes[scenes.length - 1];
  if (lastScene && Array.isArray(lastScene.actions)) {
    const acts = lastScene.actions;
    // Anchor = the last real payoff (type/click/navigate). If none, fall back to the
    // last dwell (a spine `wait`, e.g. the AI-reply beat). Everything AFTER the anchor
    // keeps only `wait` dwells — trailing camera moves (incl. a moveTo/hover BEFORE a
    // final wait) are dropped so the lens stays on the payoff.
    let anchor = -1;
    for (let k = acts.length - 1; k >= 0; k--) {
      if (PAYOFF_OPS.has(acts[k].op)) {
        anchor = k;
        break;
      }
    }
    if (anchor < 0) {
      for (let k = acts.length - 1; k >= 0; k--) {
        if (acts[k].op === 'wait') {
          anchor = k;
          break;
        }
      }
    }
    if (anchor >= 0 && anchor < acts.length - 1) {
      const head = acts.slice(0, anchor + 1); // lead beats + the payoff: untouched
      const tail = acts.slice(anchor + 1).filter((a) => a.op === 'wait'); // after payoff: keep dwells, drop camera moves
      const hold = tail.length
        ? tail
        : PAYOFF_OPS.has(acts[anchor].op)
          ? [{ op: 'wait' as const, durationSec: 1.5 }]
          : [];
      lastScene.actions = [...head, ...hold];
    }
  }

  return {
    title: decorated?.title || bible.narrative?.title || bible.brief?.slice(0, 60) || 'Walkthrough',
    scenes,
  };
}
