/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// (tsconfig's lib is ES2022-only; the DOM lib is needed for the code that runs
// INSIDE the browser via page.evaluate/elementHandle.evaluate — window, document,
// getComputedStyle, etc. dom.iterable is needed on top so
// `[...document.querySelectorAll(...)]` spreads a NodeListOf<T> — plain "dom"
// alone doesn't give it a Symbol.iterator.)
//
// STAGE 3 — SHOOT (Production). Films each screenplay scene as an ATOMIC,
// retriable take: a real Chrome, a real cursor/keyboard (the controller), and a
// real screen recording (ffmpeg). Playwright connects over CDP to the SAME
// Chrome to read/scroll the DOM and report live element positions; the
// controller then performs real OS input at those screen coordinates. Each take
// passes cheap deterministic GATES (non-black, sane duration, expected state)
// and retries once on failure. Output: out/takes/scene_N.mp4 + takes.json.
//
// We do NOT bake zoom/caption/highlight here — those are POST (Stage 4). The
// shoot captures only what must be real: navigation, cursor, typing, scrolling.
import { chromium, type Browser, type Page, type Locator, type ElementHandle } from 'playwright';
import { PNG } from 'pngjs';
import type { PNGWithMetadata } from 'pngjs';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { Controller } from '../controller/controller.js';
import { LinuxController } from '../controller/controller-linux.js';
import type { ShootControllerLike } from '../controller/types.js';
import { logger } from '../logger.js';
import {
  clearInterceptors,
  settleAfterClick,
  dismissConsentBanners,
  pageSignature,
  waitForSignatureChange,
} from './page-actions.js';
import type { PageSignature } from './page-actions.js';
import { assertPublicUrl, guardContext } from '../security/url-guard.js';
import { callTool } from './claude.js';
import { config } from '../config.js';
import { installNameShim } from './nameShim.js';
import type { makeJobDir } from './paths.js';
import type {
  Screenplay,
  Bible,
  Scene,
  SceneAction,
  ScreenplayEffect,
  Take,
  Manifest,
  UnfilledMiss,
  TimelineClip,
  EffectIntensity,
  BoxPx,
  FracBox,
  StageGeometry,
} from '../types.js';

/** Working dir shape handed out by makeJobDir (paths.ts) — inferred, not re-declared. */
type JobPaths = Awaited<ReturnType<typeof makeJobDir>>;

const log = logger('shoot');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const CDP_PORT = 9222;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
// A hung Playwright/cliclick call must never freeze the whole shoot.
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms: ${label}`)), ms)),
  ]);
}

// Fraction of sampled pixels whose luma moved beyond a small delta (sparse grid =
// cheap). Shared by the visual-settle wait and the click's visual-change check.
function frameFracDiff(a: PNGWithMetadata | null, b: PNGWithMetadata | null): number {
  if (!a || !b || a.width !== b.width || a.height !== b.height) return 1;
  const da = a.data,
    db = b.data,
    stride = 4 * 8; // every 8th pixel
  let changed = 0,
    total = 0;
  for (let i = 0; i + 2 < da.length; i += stride) {
    const la = 0.299 * da[i] + 0.587 * da[i + 1] + 0.114 * da[i + 2];
    const lb = 0.299 * db[i] + 0.587 * db[i + 1] + 0.114 * db[i + 2];
    total++;
    if (Math.abs(la - lb) > 16) changed++;
  }
  return total ? changed / total : 1;
}
const grabPng = async (page: Page): Promise<PNGWithMetadata | null> => {
  try {
    return PNG.sync.read(await page.screenshot({ timeout: 2500, animations: 'allow' }));
  } catch {
    return null;
  }
};
// Poll for a VISIBLE change vs a pre-action screenshot — the counterpart to
// waitForSignatureChange for interactions the DOM fingerprint misses. Opening a
// dropdown / menu / popover / tooltip barely moves pageSignature (a few new nodes in
// an overlay it doesn't sample) but is plainly visible on screen. A click that makes
// the frame change DID something — that's what the closed loop actually needs to know.
async function waitForVisualChange(
  page: Page,
  beforeShot: PNGWithMetadata | null,
  ms = 3000,
  thresh = 0.01,
): Promise<boolean> {
  if (!beforeShot) return false;
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await new Promise((r) => setTimeout(r, 300));
    const cur = await grabPng(page);
    if (frameFracDiff(beforeShot, cur) > thresh) return true;
  }
  return false;
}

/** waitForVisualSettle()'s verdict: did the frame stop changing, and how long it took. */
interface SettleResult {
  settled: boolean;
  ms: number;
}

// VISUAL SETTLE — wait until the viewport stops visually changing, instead of a fixed
// network-idle timeout. The apps we film are SPAs that keep the network busy forever
// (websockets/polling), so `networkidle` always burns its full timeout even though the
// screen went still seconds ago — that's the "dead air" after a click/submit. Frame-diff
// asks the right question for VIDEO: "has the picture stopped moving?"
//
// It samples page screenshots and compares a sparse luma grid. `changeFirst` first waits
// for a real change (confirm the action did something) — with a grace fallback so a
// no-op click can't stall — then waits for `stableSamples` consecutive near-identical
// frames. `diffThresh` (fraction of sampled pixels that moved) tolerates a blinking
// caret / small spinner so those can't prevent settling; `maxMs` is a hard cap so a
// perpetually-animating page still proceeds (and even that cap beats the old 7s idle).
async function waitForVisualSettle(
  page: Page,
  {
    maxMs = 3500,
    intervalMs = 220,
    stableSamples = 2,
    diffThresh = 0.004,
    graceMs = 1200,
    changeFirst = false,
  }: {
    maxMs?: number;
    intervalMs?: number;
    stableSamples?: number;
    diffThresh?: number;
    graceMs?: number;
    changeFirst?: boolean;
  } = {},
): Promise<SettleResult> {
  const t0 = Date.now();
  const grab = async (): Promise<PNGWithMetadata | null> => {
    try {
      return PNG.sync.read(await page.screenshot({ timeout: 2500, animations: 'allow' }));
    } catch {
      return null;
    }
  };
  let prev = await grab();
  let seenChange = !changeFirst;
  let stable = 0;
  while (Date.now() - t0 < maxMs) {
    await sleep(intervalMs);
    const cur = await grab();
    const d = frameFracDiff(prev, cur);
    prev = cur;
    if (!seenChange) {
      // still waiting to confirm the action registered
      if (d > diffThresh || Date.now() - t0 > graceMs) seenChange = true;
      continue;
    }
    if (d < diffThresh) {
      if (++stable >= stableSamples) return { settled: true, ms: Date.now() - t0 };
    } else stable = 0;
  }
  return { settled: false, ms: Date.now() - t0 };
}

// ── film-quality helpers (effect↔action binding, dead-air handling) ──
// Normalize a target string so an effect's target and an action's target compare
// equal despite punctuation/whitespace/case (and placeholder truncation).
const normT = (s: string | null | undefined): string =>
  (s || '').toLowerCase().replace(/[\s\W]+/g, '');
/** A live target's box in viewport px (Playwright boundingBox() shape). */
interface ViewportBox {
  x: number;
  y: number;
  width: number;
  height: number;
}
/** Viewport CSS px → OS logical points offset (windowOffset() below); also
 * serialized as-is into manifest.stage.contentBox (matches StageGeometry). */
interface WindowOffset {
  left: number;
  top: number;
  innerW: number;
  innerH: number;
}
// A live viewport box → fraction-of-viewport [x,y,w,h] (what overlays/zoom consume).
const boxToFrac = (b: ViewportBox, off: WindowOffset): FracBox =>
  [b.x / off.innerW, b.y / off.innerH, b.width / off.innerW, b.height / off.innerH].map(
    (v) => +v.toFixed(4),
  ) as FracBox;
// A scene whose actions are ALL dwells (e.g. "wait for the agent's reply"): nothing
// moves, so the camera must (a gentle push-in) or it reads as dead air.
const isWaitDominated = (sc: Scene | undefined): boolean => {
  const a = sc?.actions || [];
  return a.length > 0 && a.every((x) => x.op === 'wait');
};
// A click whose label reads as a submit/primary action — worth emphasizing so the
// viewer SEES the interaction that triggers the result (the "Send" the demo hinges on).
const SUBMIT_RE =
  /^(send|submit|search|go|save|continue|sign ?in|log ?in|apply|run|create|post|ask|enter|next|confirm|update|publish)$/i;

/** One scene as filmed: types.ts's Take, but with `effects` widened to WorkingEffect
 * (see below) since this file grounds a ScreenplayEffect into a live boxFrac
 * progressively — the result doesn't cleanly discriminate into Effect's
 * CaptionEffect|BoxEffect union (see WorkingEffect's own note). */
interface ShootTake extends Omit<Take, 'effects'> {
  effects: WorkingEffect[];
}

// Build an EDL (edit.js `manifest.timeline`) that compresses dead air. Two
// deterministic sources of a long static hold:
//   • a WAIT-dominated scene (an agent reply / spinner) — nothing moves by design;
//   • an over-long SETTLE tail — a scene that ran far past its planned length because
//     a verify-click polled many seconds for an async state change (the agent starting).
// In both cases keep a 1× HEAD so the new state reads, then play the rest sped up.
// All other footage stays 1×. Clips are contiguous in MASTER time across
// [defStart, defEnd]; edit.js's mapT remaps every overlay/effect through them. Returns
// null when nothing needed compressing (→ edit's default straight 1× pass, unchanged).
function buildDeadAirTimeline(scenes: ShootTake[], masterDur: number): TimelineClip[] | null {
  if (!scenes.length) return null;
  const MAX_TAIL = 3.5; // longest a compressed dwell may last in the output
  const MAX_SPEED = 4; // never fast-forward harder than 4×
  const MIN_WAIT_LEN = 4; // only compress a pure-wait scene at least this long
  const defStart = Math.max(0, (scenes[0].startSec ?? 0) - 0.3);
  const defEnd = Math.min(masterDur, (scenes[scenes.length - 1].endSec ?? masterDur) + 0.4);
  // Decide how to cut a scene [s,e]: returns the 1× head length (seconds from s) or 0
  // to leave the whole scene at 1×. `head…e` then gets sped up to ≤ MAX_TAIL.
  const headFor = (sc: ShootTake, L: number): number => {
    if (sc.wait && L >= MIN_WAIT_LEN) return Math.min(1.2, L * 0.3); // agent/spinner wait
    const planned = sc.plannedSec || 0; // settle/verify overhang:
    if (planned > 0 && L > planned * 2.5 && L - planned > 4)
      return Math.min(L - MAX_TAIL, planned + 1.5);
    return 0;
  };
  const clips: TimelineClip[] = [];
  let compressed = false;
  for (let k = 0; k < scenes.length; k++) {
    const sc = scenes[k];
    const s = k === 0 ? defStart : sc.startSec;
    const e = k === scenes.length - 1 ? defEnd : sc.endSec;
    if (!(e > s)) continue;
    const L = e - s;
    const head = headFor(sc, L);
    const rawTail = L - head;
    if (head > 0 && rawTail > MAX_TAIL + 0.3) {
      const speed = Math.max(1, Math.min(MAX_SPEED, rawTail / MAX_TAIL));
      if (head > 0.05)
        clips.push({ kind: 'play', s: +s.toFixed(3), e: +(s + head).toFixed(3), speed: 1 });
      clips.push({
        kind: 'play',
        s: +(s + head).toFixed(3),
        e: +e.toFixed(3),
        speed: +speed.toFixed(3),
      });
      if (speed > 1.05) compressed = true;
    } else {
      clips.push({ kind: 'play', s: +s.toFixed(3), e: +e.toFixed(3), speed: 1 });
    }
  }
  if (!compressed) return null;
  // Merge adjacent 1× clips so the EDL stays minimal.
  const merged: TimelineClip[] = [];
  for (const c of clips) {
    const last = merged[merged.length - 1];
    if (
      last &&
      last.kind === 'play' &&
      c.kind === 'play' &&
      last.speed === 1 &&
      c.speed === 1 &&
      Math.abs(last.e - c.s) < 1e-3
    )
      last.e = c.e;
    else merged.push({ ...c });
  }
  return merged;
}

// Screen-coordinate mapping: viewport CSS px -> OS logical points. window.screenX/Y
// is the browser window's top-left; (outerHeight-innerHeight) is the top chrome.
async function windowOffset(page: Page): Promise<WindowOffset> {
  return page.evaluate(() => ({
    left: window.screenX,
    top: window.screenY + (window.outerHeight - window.innerHeight),
    innerW: window.innerWidth,
    innerH: window.innerHeight,
  }));
}

// Resolve an action's target to its LIVE viewport box via Playwright, at the
// shoot's ACTUAL render width. The scout's doc-boxes were captured at a possibly
// different viewport width, so a responsive layout would reflow and a stale box
// would point at the wrong element (this is exactly the "clicked Discord instead
// of Pilot Pepperly" bug). We re-locate by the same text the screenplay grounded.
// Candidate locators for an action's target, tried in order — ONE definition used
// by both coordinate resolution (liveBox) and the CDP verify-fallback (locatorFor),
// so "where the cursor goes" and "what we click to guarantee the action" agree.
// Build a WHITESPACE/CASE-INSENSITIVE regex from a target so the brief's wording
// matches the page's real text even when spacing/case differ: "signin" → "Sign In",
// "signup" → "Sign up", "getstarted" → "Get started". We strip the target to its
// alphanumerics and allow any run of non-word chars (spaces, hyphens) BETWEEN each
// letter — but never other letters, so it won't bleed across unrelated words.
function fuzzyNameRe(target: string | null | undefined): RegExp | null {
  const chars = String(target || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
  if (chars.length < 3) return null; // too short → would over-match
  return new RegExp(chars.split('').join('[\\s\\W]*'), 'i');
}

function candidateLocators(page: Page, a: SceneAction): Locator[] {
  const target = a.target;
  const tries: Locator[] = [];
  const re = fuzzyNameRe(target);
  const typing = a.op === 'type' || a.resolvedKind === 'input';
  if (target && !typing) {
    // EXACT matches first — disambiguates a precisely-named element (the filter
    // button "Контрагент") from a fuzzy superstring (the sidebar "Контрагенты").
    // NEVER for a type beat: a field's name usually IS its visible label text, so
    // getByText matches the LABEL (a bare SPAN — unfocusable, unfillable) instead
    // of the input. That's how "Пароль" resolved to {tag: SPAN} and every entry
    // method failed (job 85). A type beat may only ever bind to an EDITABLE.
    tries.push(page.getByRole('button', { name: target, exact: true }));
    tries.push(page.getByRole('link', { name: target, exact: true }));
    tries.push(page.getByText(target, { exact: true }));
  }
  if (typing) {
    if (target) {
      tries.push(page.getByPlaceholder(target, { exact: false }));
      tries.push(page.getByLabel(target, { exact: false }));
    }
    // GENERIC editable fallback — when the labelled strategies miss (a long
    // placeholder truncated in the inventory, a non-standard chat box, OR the brief
    // named no field at all), offer EVERY visible editable as a candidate. liveBox
    // then picks the one nearest the scout's provenFrac (or the first visible one),
    // so the cursor still lands on a real field. This is the scout's resolveInputLoose
    // ported to the layer that actually films.
    // EXCLUDE fields a prior type beat already filled ([data-shoot-used]). Co-pilot beats
    // carry only a text label (no scouted position), so on a multi-field form whose labels
    // don't match the placeholders (e.g. an English "Password field" vs a Russian
    // placeholder), every type beat would otherwise fall to the SAME first input — which
    // is how the password got typed into the ID field. Consuming used fields forces the
    // next beat onto the next real input. Generic: no field-type knowledge.
    tries.push(
      page.locator(
        'textarea:not([data-shoot-used]), input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="file"]):not([type="range"]):not([data-shoot-used]), [contenteditable="true"]:not([data-shoot-used]), [contenteditable=""]:not([data-shoot-used]), [role="textbox"]:not([data-shoot-used])',
      ),
    );
    return tries; // typing stops here — the fuzzy/text tiers below match labels, not fields
  }
  if (!target) return tries; // nothing more to match on without a name
  if (a.resolvedKind === 'section') {
    tries.push(page.getByRole('heading', { name: target, exact: false }));
    tries.push(page.locator('h1,h2,h3,h4').filter({ hasText: target }));
  }
  // FUZZY fallback.
  tries.push(page.getByRole('link', { name: target, exact: false }));
  tries.push(page.getByRole('button', { name: target, exact: false }));
  // WHITESPACE/CASE-INSENSITIVE fallback — matches "signin"→"Sign In" etc. that the
  // substring matchers above miss. Placed before the broad getByText so a real
  // control (button/link) wins over incidental body text.
  if (re) {
    tries.push(page.getByRole('button', { name: re }));
    tries.push(page.getByRole('link', { name: re }));
  }
  // GENERIC clickable fallback — an ICON button (a send arrow, a paper-plane) often has
  // NO accessible text, so the named strategies miss and the next tier (getByText) would
  // wrongly match a placeholder that merely CONTAINS the word ("…Enter to send…" → the
  // chat INPUT box, not the Send button). Offer every clickable and let provenFrac pick
  // the one the scout actually clicked. Gated on provenFrac (needed to disambiguate) and
  // placed before getByText so a real control beats incidental text.
  if (
    a.provenFrac &&
    (a.op === 'click' || a.op === 'moveTo' || a.op === 'hover') &&
    a.resolvedKind !== 'input'
  ) {
    tries.push(
      page.locator('button, [role="button"], a[href], input[type="submit"], input[type="button"]'),
    );
  }
  tries.push(page.getByText(target, { exact: false }));
  if (re) tries.push(page.getByText(re)); // last resort: whitespace-insensitive text
  return tries;
}

// Resolve a target to its live viewport box. When the scout recorded WHERE it
// clicked (a.provenFrac, a viewport-fraction), and `off` (viewport dims) is given,
// pick the candidate NEAREST that position — so the shoot acts on the SAME element
// the scout proved, even when several share the text.
//
// TIERED BY SPECIFICITY: candidateLocators is ordered most-specific → least (exact
// name/text, then placeholder/label, then the broad editable fallback, then fuzzy).
// We take the FIRST locator that yields any candidate and let provenFrac disambiguate
// among THAT locator's matches only — we do NOT pool across tiers. This is essential:
// pooling let the broad editable fallback's nearest ON-SCREEN field beat an exact
// placeholder match for an off-screen form field (both "some site" + "some desc"
// landed in one footer box). The broad fallback must be a last resort (used only when
// no specific locator matched, e.g. the truncated chat placeholder), never a rival to
// a specific match.
async function liveBox(
  page: Page,
  a: SceneAction,
  off: WindowOffset | null = null,
): Promise<ViewportBox | null> {
  // A named target is required for matching — EXCEPT a type/input beat, which can fall
  // back to the generic-editable locator (the brief may not name the field at all, e.g.
  // "type X in the search box" parsed with a null target).
  if (!a.target && !(a.op === 'type' || a.resolvedKind === 'input')) return null;
  if (off && a.provenFrac) {
    for (const loc of candidateLocators(page, a)) {
      const cands: ViewportBox[] = [];
      try {
        const c = Math.min(await loc.count(), 6);
        for (let i = 0; i < c; i++) {
          const b = await loc.nth(i).boundingBox();
          if (b && b.width > 4 && b.height > 4) cands.push(b);
        }
      } catch {
        /* next */
      }
      if (!cands.length) continue; // this tier matched nothing — fall to the next, broader tier
      let best = cands[0],
        bestD = Infinity;
      for (const b of cands) {
        const fx = (b.x + b.width / 2) / off.innerW,
          fy = (b.y + b.height / 2) / off.innerH;
        const d = (fx - a.provenFrac.x) ** 2 + (fy - a.provenFrac.y) ** 2;
        if (d < bestD) {
          bestD = d;
          best = b;
        }
      }
      return best; // most-specific tier that matched wins; provenFrac picks within it
    }
  }
  // Freeform path (no provenFrac): when a tier matches MULTIPLE same-text elements
  // (e.g. a CTA in both the sticky nav and the page body), `.first()` blindly took
  // the topmost — usually the sticky-nav duplicate pinned at y≈0, the wrong one for
  // a CTA the camera scrolled down to. Disambiguate by the grounded doc-space Y
  // (a.box, set by ground()): pick the instance whose live doc position is nearest
  // it. Single-match tiers behave exactly as before.
  const gy = Array.isArray(a.box) && a.box.length === 4 ? a.box[1] + a.box[3] / 2 : null;
  for (const loc of candidateLocators(page, a)) {
    try {
      const n = await loc.count();
      if (n === 0) continue;
      let idx = 0;
      if (n > 1 && gy != null) {
        const scrollY = await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0);
        let bestD = Infinity;
        for (let i = 0; i < Math.min(n, 6); i++) {
          const bb = await loc.nth(i).boundingBox();
          if (!bb || bb.width < 4 || bb.height < 4) continue;
          const d = Math.abs(bb.y + scrollY + bb.height / 2 - gy);
          if (d < bestD) {
            bestD = d;
            idx = i;
          }
        }
      }
      const el = loc.nth(idx);
      await el.scrollIntoViewIfNeeded({ timeout: 2500 });
      await sleep(120);
      const b = await el.boundingBox();
      if (b && b.width > 4 && b.height > 4) return b;
    } catch {
      /* try next strategy */
    }
  }
  return null;
}

// Wait for a target to appear, then return its box. A PROVEN (spine) action's
// target is known to exist — but it may render asynchronously after the previous
// navigation settles (login → the company cards; company → the doc-list filters).
// So we poll instead of skipping, which is what made fast logins miss the click.
// Present targets return on the first poll; the cap only bounds the NOT-FOUND case.
// A REQUIRED (verify) target MUST be found — a login field often appears right after a
// cross-page navigation and can take several seconds to render, so it waits generously
// (reliability > snappiness; dead-air compression hides the wait visually anyway). An
// OPTIONAL target (e.g. a popup that may never appear) fails fast so it doesn't stall.
async function liveBoxWait(
  page: Page,
  a: SceneAction,
  off: WindowOffset | null = null,
  ms: number | null = null,
): Promise<ViewportBox | null> {
  if (ms == null) ms = a?.verify ? 9000 : 4500;
  const t0 = Date.now();
  let b = await liveBox(page, a, off);
  while (!b && Date.now() - t0 < ms) {
    await sleep(400);
    b = await liveBox(page, a, off);
  }
  return b;
}

// Current text of a field locator — works for <input>/<textarea> (value) AND for
// contenteditable / role=textbox chat boxes (textContent). '' if unknown/empty.
async function fieldValue(loc: Locator | null): Promise<string> {
  if (!loc) return '';
  try {
    const v = await loc.inputValue();
    if (v != null) return v;
  } catch {
    /* not a form control */
  }
  try {
    return (
      (await loc.evaluate((el) =>
        ((el as HTMLInputElement).value ?? el.textContent ?? '').trim(),
      )) || ''
    );
  } catch {
    return '';
  }
}

// First matching locator for an action's target (for the CDP verify-fallback).
async function locatorFor(page: Page, a: SceneAction): Promise<Locator | null> {
  if (!a.target && !(a.op === 'type' || a.resolvedKind === 'input')) return null;
  for (const loc of candidateLocators(page, a)) {
    try {
      const first = loc.first();
      if (await first.count()) return first;
    } catch {
      /* next */
    }
  }
  return null;
}

/** locate_target tool result — the LLM's answer to "where is this control". */
interface LocateToolResult {
  found?: boolean;
  box?: number[];
  what?: string;
}

// VISION FALLBACK for a REQUIRED click whose target no text locator can find — the
// icon-only control (a globe language switcher, a bell, a gear). Text matching is
// blind to it by definition, and a plan can only describe it ("🌐", "globe icon").
// So do what a human does: LOOK at the screen. One screenshot, one vision call that
// returns the target's bounding box as viewport fractions, then the ordinary real-
// cursor click + closed-loop verify on the result. Generic (any icon on any site),
// bounded (only runs when every locator tier already failed on a verify click).
const LOCATE_TOOL = {
  name: 'locate_target',
  description: 'Report where the described UI element is in the screenshot.',
  input_schema: {
    type: 'object',
    properties: {
      found: {
        type: 'boolean',
        description: 'true only if the element is clearly visible in the screenshot',
      },
      box: {
        type: 'array',
        items: { type: 'number' },
        description:
          '[x, y, width, height] of the element as FRACTIONS (0..1) of the image width/height. Tight box around the clickable control.',
      },
      what: { type: 'string', description: 'short description of what you found there' },
    },
    required: ['found'],
  },
};
async function visionLocateBox(
  page: Page,
  off: WindowOffset,
  a: SceneAction,
): Promise<ViewportBox | null> {
  try {
    const shot = await page.screenshot({ timeout: 3000 });
    const r = await callTool<LocateToolResult>({
      model: config.reviewModel || config.authorModel,
      system:
        'You locate ONE UI element in a screenshot of a web page. Be precise: return a tight bounding box around the CLICKABLE control (the icon/button itself, not its whole toolbar). If it is not clearly visible, found=false.',
      content: [
        {
          type: 'text',
          text: `TARGET: ${JSON.stringify(a.target)} — the element this step needs to click. It may be an icon without text (an emoji/word in the target describes its look or meaning).`,
        },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: shot.toString('base64') },
        },
      ],
      tool: LOCATE_TOOL,
    });
    if (!r?.found || !Array.isArray(r.box) || r.box.length < 4) return null;
    const [fx, fy, fw, fh] = r.box.map(Number);
    if (!(fw > 0 && fh > 0 && fx >= 0 && fy >= 0 && fx + fw <= 1.02 && fy + fh <= 1.02))
      return null;
    // The screenshot spans the viewport, so fractions map straight to CSS px.
    const b = {
      x: fx * off.innerW,
      y: fy * off.innerH,
      width: fw * off.innerW,
      height: fh * off.innerH,
    };
    log.info('target located via VISION fallback', {
      target: a.target,
      what: r.what,
      box: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)],
    });
    return b;
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    log.warn('vision locate failed', { target: a.target, err: err.message?.split('\n')[0] });
    return null;
  }
}

// CLOSED-LOOP verification for a functional (spine) click: it is REQUIRED to
// change page state (the scout proved it does). If the real-cursor click missed
// (a re-appearing scrim, a reflow), clear interceptors and retry once with the
// cursor; as a last resort do a CDP click so the user's required flow still
// happens — correctness of the proven path beats cinematic purity for this beat.
async function verifyClick(
  c: ShootControllerLike,
  page: Page,
  off: WindowOffset,
  a: SceneAction,
  before: PageSignature | null,
  beforeShot: PNGWithMetadata | null = null,
): Promise<boolean> {
  // The change may be ASYNC (login submit → server auth → SSO redirect). Poll for
  // it before declaring failure, so we don't waste time "recovering" a click that
  // actually worked. Instant changes (a dropdown opening) return on the first poll.
  if (await waitForSignatureChange(page, before, 9000)) return true;
  // The DOM fingerprint can MISS a real effect: opening a dropdown / menu / popover
  // (exactly the globe language switcher here) adds a few nodes to an overlay layer
  // pageSignature doesn't sample, so the fingerprint looks unchanged. But it's plainly
  // VISIBLE — accept a frame change as proof the click did something before recovering.
  if (await waitForVisualChange(page, beforeShot, 1500)) {
    log.info('click confirmed via visual change (no signature delta)', { target: a.target });
    return true;
  }
  log.warn('click did not change state — recovering + retrying', { target: a.target });
  let b = await liveBox(page, a, off);
  if (b) {
    await clearInterceptors(page, b.x + b.width / 2, b.y + b.height / 2);
    b = (await liveBox(page, a, off)) || b;
    await c.clickSmooth(off.left + b.x + b.width / 2, off.top + b.y + b.height / 2, {
      durationMs: 400,
    });
    if (await waitForSignatureChange(page, before, 4000)) return true;
    if (await waitForVisualChange(page, beforeShot, 1200)) {
      log.info('click confirmed via visual change after retry', { target: a.target });
      return true;
    }
  }
  try {
    const loc = await locatorFor(page, a);
    if (loc) {
      await loc.click({ timeout: 3000 });
      await settleAfterClick(page);
    }
    const ok =
      !!(await waitForSignatureChange(page, before, 4000)) ||
      (await waitForVisualChange(page, beforeShot, 1200));
    log.warn('click recovered via CDP fallback', { target: a.target, changed: ok });
    return ok;
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    log.warn('click could not be completed', { target: a.target, err: err.message.split('\n')[0] });
    return false;
  }
}

// Live target -> CENTER in screen coordinates for the controller. boundingBox is
// already viewport-relative (post scroll-into-view), so no scrollY math needed.
async function targetPoint(
  page: Page,
  off: WindowOffset,
  a: SceneAction,
): Promise<{ x: number; y: number } | null> {
  const b = await liveBox(page, a, off);
  if (!b) return null;
  // Playwright boundingBox() returns {x, y, width, height} (NOT w/h).
  return { x: off.left + b.x + b.width / 2, y: off.top + b.y + b.height / 2 };
}

// Measure where an effect's target sits IN THE VIEWPORT at the current scroll
// position, as a fraction of the viewport (so the edit can place the overlay
// without any dsf math — the crop IS the viewport, scaled to the output). This
// is the piece the edit was missing for zoom/highlight. Crucially it does NOT
// scrollIntoView — measuring must not move the page after the scene has settled;
// if the target isn't on screen at the hold, the effect is skipped.
async function measureBoxFrac(
  page: Page,
  off: WindowOffset,
  eff: WorkingEffect,
): Promise<FracBox | null> {
  const target = eff.target;
  if (!target) return null;
  const tries = [
    page.getByRole('button', { name: target, exact: false }),
    page.getByRole('link', { name: target, exact: false }),
    page.getByPlaceholder(target, { exact: false }),
    page.locator('h1,h2,h3,h4').filter({ hasText: target }),
    page.getByText(target, { exact: false }),
  ];
  // Among multiple same-text matches, pick the ON-SCREEN instance nearest the
  // grounded doc-Y (eff.box) — so a highlight/zoom lands on the CTA the camera
  // settled on, not a same-named sticky-nav button pinned at the top of the frame.
  const gy = Array.isArray(eff.box) && eff.box.length === 4 ? eff.box[1] + eff.box[3] / 2 : null;
  let scrollY: number | null = null;
  for (const loc of tries) {
    try {
      const n = await loc.count();
      if (n === 0) continue;
      if (scrollY == null && gy != null)
        scrollY = await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0);
      let best: ViewportBox | null = null,
        bestD = Infinity;
      for (let i = 0; i < Math.min(n, 6); i++) {
        const b = await loc.nth(i).boundingBox(); // NO scroll — current position only
        if (!b || b.width < 4 || b.height < 4) continue;
        if (b.y + b.height < 0 || b.y > off.innerH) continue; // off-screen at the hold
        const d =
          gy != null
            ? Math.abs(b.y + (scrollY || 0) + b.height / 2 - gy)
            : Math.abs(b.y + b.height / 2 - off.innerH / 2);
        if (d < bestD) {
          bestD = d;
          best = b;
        }
      }
      if (best)
        return [
          best.x / off.innerW,
          best.y / off.innerH,
          best.width / off.innerW,
          best.height / off.innerH,
        ].map((v) => +v.toFixed(4)) as FracBox;
    } catch {
      /* next strategy */
    }
  }
  return null;
}

// Last-resort box when the live target can't be found at its moment (transient text
// like a placeholder that's been typed over, or a streaming "Thinking" label that
// already changed). Rather than DROP the effect, fall back to the screenplay's
// grounded box — the scout-proven location, in doc-space — converted to the live
// viewport by subtracting the current scrollY. Returns null only if there's no
// grounded box or it isn't on screen now (then dropping is correct).
async function fallbackBoxFrac(
  page: Page,
  off: WindowOffset,
  eff: WorkingEffect,
): Promise<FracBox | null> {
  const gb = eff.box; // [x, y, w, h] in document space at scout/ground time
  if (!Array.isArray(gb) || gb.length < 4) return null;
  const scrollY = await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0);
  const vy = gb[1] - scrollY; // doc-space top → current viewport top
  if (gb[2] < 4 || gb[3] < 4) return null;
  if (vy + gb[3] < 0 || vy > off.innerH) return null; // not on screen at the hold
  return [gb[0] / off.innerW, vy / off.innerH, gb[2] / off.innerW, gb[3] / off.innerH].map(
    (v) => +v.toFixed(4),
  ) as FracBox;
}

// CLOSED-LOOP text entry — the generic cure for "keystrokes landed in the wrong
// field / the credential is wrong." A blind executor clicks a spot, types, and ASSUMES
// it worked; that's how "33" (a fragment of the password) ended up in the ID field on
// idocs.kz and the login silently failed. So we close the loop on INTENT, exactly the
// way a human debugs it — with NO per-site or per-field-type knowledge:
//   1. bind to the scout-RESOLVED element as the single source of truth (never trust
//      document.activeElement — that's what let keystrokes leak into the wrong input);
//   2. focus it and CONFIRM that element is the one focused, re-focusing deterministically
//      if a real-cursor click landed elsewhere (overlay / shifted layout);
//   3. enter the value, then read THAT element back and check it holds what we meant
//      (whitespace-insensitive, so an auto-formatting field like "861 018 400 878" passes);
//   4. escalate recovery until intent is met: OS type → Playwright fill → OS paste.
// Returns { box, cursor, ok, got } so the caller can gate a required field on ok.
interface TypeIntoFieldResult {
  box: ViewportBox | null;
  cursor: { x: number; y: number } | null;
  ok: boolean;
  got: string;
  focusedOk: boolean;
  loc: Locator | null;
  secret: boolean;
}
async function typeIntoField(
  c: ShootControllerLike,
  page: Page,
  off: WindowOffset,
  a: SceneAction,
): Promise<TypeIntoFieldResult> {
  const value = a.value || '';
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ''); // tolerate the field auto-formatting the value
  const want = norm(value);
  const loc = await locatorFor(page, a);
  const handle: ElementHandle<HTMLElement | SVGElement> | null = loc
    ? await loc.elementHandle().catch(() => null)
    : null;

  // Bring the field into view; a live box gives the real cursor somewhere to land (keeps
  // typing cinematic) and doubles as the effect-binding box.
  if (handle) {
    await handle
      .evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'smooth' }))
      .catch(() => {});
    await sleep(400);
  }
  let b = await liveBox(page, a, off);
  if (b) {
    await clearInterceptors(page, b.x + b.width / 2, b.y + b.height / 2);
    b = (await liveBox(page, a, off)) || b;
  }
  const cursor = b ? { x: off.left + b.x + b.width / 2, y: off.top + b.y + b.height / 2 } : null;

  // Shadow-DOM aware: inside a shadow root, document.activeElement is the HOST, so
  // compare against the element's own root's activeElement.
  const isFocused = async (): Promise<boolean> =>
    handle
      ? handle
          .evaluate(
            (el) =>
              ((el.getRootNode() as Document | ShadowRoot).activeElement ||
                document.activeElement) === el,
          )
          .catch(() => false)
      : false;
  const readVal = async (): Promise<string> =>
    handle
      ? handle
          .evaluate((el) => String((el as HTMLInputElement).value ?? el.textContent ?? ''))
          .catch(() => '')
      : (await fieldValue(loc)) || '';
  // Identify what we actually resolved — confirms it's the intended input and reveals a
  // maxlength/masking quirk if entry keeps failing. `fieldMeta.type === 'password'`
  // also marks this beat's value as a SECRET (the page masks it; we must too).
  let fieldMeta: {
    tag: string;
    type: string | null;
    name: string | null;
    ph: string | null;
    max: number | null;
  } | null = null;
  if (handle) {
    fieldMeta = await handle
      .evaluate((el) => {
        const inp = el as HTMLInputElement;
        return {
          tag: el.tagName,
          type: inp.type || null,
          name: inp.name || null,
          ph: inp.placeholder || null,
          max: inp.maxLength ?? null,
        };
      })
      .catch(() => null);
    if (fieldMeta) log.info('type field resolved', { target: a.target, ...fieldMeta });
  }
  // React/Vue controlled inputs ignore a plain `.value =` and drop OS keystrokes on
  // re-render. Setting through the element's NATIVE value setter and dispatching a real
  // `input` event makes the framework accept the WHOLE string. Generic (any controlled
  // input), not per-site — this is the standard controlled-input entry technique.
  const reactSet = async (val: string): Promise<boolean | null | undefined> =>
    handle &&
    handle
      .evaluate((el, v) => {
        const proto =
          el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (!setter) return false;
        setter.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        setter.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, val)
      .catch(() => false);

  // Focus via the REAL cursor (visible), then confirm the intended element got focus;
  // if not, focus it deterministically so keystrokes can't leak elsewhere.
  if (cursor) {
    await c.clickSmooth(cursor.x, cursor.y, { durationMs: 500 });
    await c.wait(120);
  }
  let focusedOk = await isFocused();
  if (handle && !focusedOk) {
    await handle
      .evaluate((el) => (el as HTMLElement).focus && (el as HTMLElement).focus())
      .catch(() => {});
    await c.wait(80);
    focusedOk = await isFocused();
  }

  // Enter with escalating recovery, re-reading the INTENDED element after each attempt.
  const attempts: Array<{ m: string; run: () => Promise<void> }> = [
    {
      m: 'type',
      run: async () => {
        try {
          await c.selectAll();
        } catch {}
        await c.type(value);
      },
    }, // OS keystrokes (cinematic + visible)
    {
      m: 'react-set',
      run: async () => {
        await reactSet(value);
      },
    }, // native setter + input event (controlled inputs)
    {
      m: 'fill',
      run: async () => {
        if (loc) {
          try {
            await loc.fill('');
          } catch {}
          await loc.fill(value).catch(() => {});
        }
      },
    }, // Playwright programmatic set
    {
      m: 'paste',
      run: async () => {
        if (loc) await loc.focus().catch(() => {});
        try {
          await c.paste(value);
        } catch {}
      },
    }, // clipboard paste (immune to per-key drops)
  ];
  let got = '',
    ok = false;
  for (const { m, run } of attempts) {
    // NEVER type blind. OS keystrokes — and the select-all that precedes them — go to
    // whatever REALLY has focus. When focus can't be confirmed on the intended field,
    // Cmd/Ctrl+A selects the ENTIRE DOCUMENT (a page-wide blue selection that stays on
    // film for the rest of the take) and the keystrokes leak into the page. Skip straight
    // to the element-bound methods, which cannot miss. Correctness beats cinematics here.
    if (m === 'type' && !focusedOk) {
      log.warn('skipping OS typing — field focus unconfirmed', { target: a.target });
      continue;
    }
    await run();
    await c.wait(120);
    got = await readVal();
    ok = norm(got) === want;
    log.info('type attempt', {
      target: a.target,
      method: m,
      expectedLen: value.length,
      gotLen: got.length,
      focusedOk,
      ok,
    });
    if (ok) break;
    if (handle) focusedOk = await isFocused(); // a reflow may have moved focus before the next attempt
  }
  // Collapse any stray DOCUMENT-wide selection a missed OS select-all may have left
  // (the "whole page turns blue" artifact). A selection inside the input itself lives
  // in the control, not in document ranges, so this never disturbs a correct entry —
  // it only removes the accident. Threshold keeps a legitimate small caret/range alive.
  await page
    .evaluate(() => {
      const s = document.getSelection();
      if (s && s.rangeCount && String(s).length > 80) s.removeAllRanges();
    })
    .catch(() => {});
  // Mark this field consumed so the NEXT type beat resolves to a DIFFERENT input (the
  // generic fallback excludes [data-shoot-used]). Prevents two beats colliding on one field.
  if (handle)
    await handle.evaluate((el) => el.setAttribute('data-shoot-used', '1')).catch(() => {});
  return { box: b, cursor, ok, got, focusedOk, loc, secret: fieldMeta?.type === 'password' };
}

/** submitControlBox()'s result: the control's live box + what it looks like. */
interface SubmitControlBox extends ViewportBox {
  label: string;
  disabled: boolean;
}

// The field's own SUBMIT CONTROL — how a human recovers when Enter doesn't submit:
// find the button that sends this field. Mechanism-level and language-agnostic.
// Scopes ESCALATE (the field's <form> → its section/dialog → the whole page) because
// real submit buttons often sit OUTSIDE the <form> element (idocs.kz's "Продолжить"
// does — the form itself only contains the password-eye toggle). Within a scope, in
// strict preference order:
//   1. an explicit type="submit" control;
//   2. a button whose label reads like a submit verb (English heuristic);
//   3. a LABELED <button> with no type attribute (implicit type=submit per HTML spec);
//   4. the scope's ONLY labeled button.
// type="button"/reset and unlabeled icon buttons (an eye toggle, a clear ✕) are never
// picked. Ties go to the candidate nearest BELOW the field (submits follow fields).
//
// DISABLED candidates are ranked, not skipped: if the field's nearest submit control
// is disabled, the FORM IS NOT READY (required fields still empty — e.g. a plan that
// put submit on the ID beat while the password is blank). That must be reported, not
// routed around — skipping the disabled "Продолжить" once escalated to the body scope
// and "submitted" the login by clicking the news panel's "Подробнее" (job 248).
// Returns the control's live viewport box + label + disabled, or null.
async function submitControlBox(page: Page, a: SceneAction): Promise<SubmitControlBox | null> {
  const loc = await locatorFor(page, a);
  const handle = loc ? await loc.elementHandle().catch(() => null) : null;
  if (!handle) return null;
  return handle
    .evaluate((el, reSrc) => {
      const re = new RegExp(reSrc, 'i');
      const vis = (n: Element) => {
        const r = n.getBoundingClientRect();
        const cs = getComputedStyle(n);
        return r.width > 8 && r.height > 8 && cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      const off = (n: Element) =>
        !!((n as HTMLButtonElement).disabled || n.getAttribute('aria-disabled') === 'true');
      const label = (n: Element) =>
        (
          (n as HTMLButtonElement).textContent ||
          (n as HTMLInputElement).value ||
          n.getAttribute('aria-label') ||
          ''
        ).trim();
      const ty = (n: Element) => (n.getAttribute('type') || '').toLowerCase();
      const fr = el.getBoundingClientRect();
      // distance from the field, biased downward — a submit control follows its field
      const dist = (n: Element) => {
        const r = n.getBoundingClientRect();
        const dy = r.y + r.height / 2 - (fr.y + fr.height / 2);
        return Math.hypot(r.x + r.width / 2 - (fr.x + fr.width / 2), dy) + (dy < 0 ? 1000 : 0);
      };
      const nearest = (arr: Element[]) =>
        arr.length ? arr.sort((x, y) => dist(x) - dist(y))[0] : null;
      const scopes = [
        el.closest('form'),
        el.closest('[role="form"],[role="dialog"],main,section'),
        document.body,
      ].filter((x): x is Element => !!x);
      for (const scope of scopes) {
        const cands = [
          ...scope.querySelectorAll('button,input[type="submit"],[role="button"]'),
        ].filter(vis);
        if (!cands.length) continue;
        const labeled = cands.filter((n) => label(n) && ty(n) !== 'button' && ty(n) !== 'reset');
        const pick =
          nearest(cands.filter((n) => ty(n) === 'submit')) ||
          nearest(cands.filter((n) => re.test(label(n)))) ||
          nearest(labeled.filter((n) => n.tagName === 'BUTTON' && !n.getAttribute('type'))) ||
          (labeled.length === 1 ? labeled[0] : null);
        if (pick) {
          pick.scrollIntoView({ block: 'center' });
          const r = pick.getBoundingClientRect();
          return {
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            label: label(pick).slice(0, 40),
            disabled: off(pick),
          };
        }
      }
      return null;
    }, SUBMIT_RE.source)
    .catch(() => null);
}

/** A screenplay-planned action carrying `_final` — set at film time (the last beat of
 * the last scene gets a longer settle hold). Not part of types.ts's SceneAction since
 * it's mutated-in transiently during the shoot, never persisted. */
interface RuntimeSceneAction extends SceneAction {
  _final?: boolean;
}

/** runAction()'s result: where the cursor ended up, whether a REQUIRED action failed
 * (a miss — surfaced to the manifest as manifest.unfilled, minus the scene number the
 * caller adds), the target's live box (for effect-binding), and whether a secret
 * (password) value was typed. */
interface RunActionResult {
  cursor?: { x: number; y: number };
  miss: Omit<UnfilledMiss, 'scene'> | null;
  box: ViewportBox | null;
  secret: boolean;
}

// Execute one screenplay action with the controller (real OS input). Targets
// are resolved LIVE (never from stale boxes) so the cursor lands on the right
// element regardless of the shoot's render width.
async function runAction(
  c: ShootControllerLike,
  page: Page,
  off: WindowOffset,
  a: RuntimeSceneAction,
): Promise<RunActionResult> {
  const dur = (a.durationSec || 0.6) * 1000;
  let cursor: { x: number; y: number } | undefined; // screen position the cursor ends at (for per-scene seam state)
  let miss: Omit<UnfilledMiss, 'scene'> | null = null; // a REQUIRED action (verify) that could not be performed — surfaced as a blocker
  let box: ViewportBox | null = null; // the target's LIVE viewport box at action time — bound to a matching effect
  //                 (so a "highlight the thing I click" lands correctly, measured PRE-navigation)
  let secret = false; // this action typed into a password-type field — its value must never appear on screen
  switch (a.op) {
    case 'wait':
      await c.wait(dur);
      break;
    case 'drift': {
      // No element — glide across the upper page to keep the cursor alive.
      cursor = { x: off.left + 740, y: off.top + 350 };
      await c.moveSmooth(cursor.x, cursor.y, { durationMs: dur });
      break;
    }
    case 'scroll': {
      // Smooth, filmed scroll that brings the live target to center. Match by
      // NORMALIZED text (strip punctuation/whitespace) so a "product,shot" vs
      // "product, shot" difference doesn't silently miss. If the text can't be
      // found live, scroll to the GROUNDED box Y from the screenplay rather than
      // a blind scrollBy — we must never lose the intended destination silently.
      const found =
        a.target &&
        (await page.evaluate((txt: string) => {
          const norm = (s: string | null | undefined) =>
            (s || '').toLowerCase().replace(/[\s\W]+/g, '');
          const t = norm(txt);
          if (t.length < 3) return false;
          const el = [...document.querySelectorAll('h1,h2,h3,h4,a,button')].find((e) =>
            norm(e.textContent).includes(t),
          );
          if (el) {
            el.scrollIntoView({ block: 'center', behavior: 'smooth' });
            return true;
          }
          return false;
        }, a.target));
      if (!found) {
        const cy = a.box ? a.box[1] + a.box[3] / 2 : null; // grounded doc-space center Y
        if (cy != null) {
          log.warn('scroll target not found live — using grounded box Y', {
            target: a.target,
            y: Math.round(cy),
          });
          await page.evaluate(
            (y) =>
              window.scrollTo({ top: Math.max(0, y - window.innerHeight / 2), behavior: 'smooth' }),
            cy,
          );
        } else {
          log.warn('scroll target not found and no box — scrollBy fallback', { target: a.target });
          await page.evaluate(() => window.scrollBy({ top: 600, behavior: 'smooth' }));
        }
      }
      await sleep(Math.max(700, dur));
      break;
    }
    case 'scrollThrough': {
      // CONTINUOUS, paced, FILMED scroll — animate scrollTop steadily over the
      // action's full duration so the page moves the ENTIRE time. (The built-in
      // smooth scroll used by `scroll` finishes in ~400ms and then the page sits
      // frozen for the rest of the scene — the "barely scrolls / 15s static" bug.)
      // Destination: a live target's center, else the grounded box Y, else one
      // viewport down. easeInOutQuad so it starts/stops gently, glides in between.
      const ms = Math.min(14000, Math.max(1500, dur));
      await page.evaluate(
        async ({
          txt,
          box,
          ms,
          align,
        }: {
          txt?: string;
          box?: BoxPx;
          ms: number;
          align?: string;
        }) => {
          const norm = (s: string | null | undefined) =>
            (s || '').toLowerCase().replace(/[\s\W]+/g, '');
          const vh = window.innerHeight;
          const maxY = Math.max(0, document.documentElement.scrollHeight - vh);
          let destY: number | null = null;
          // POSITIONAL destinations — "bottom/end of the page" names a place, not an
          // element; text-matching it finds nothing and the fallback used to scroll
          // just one viewport ("didn't scroll till the end" bug). Same for "top".
          if (txt && /\b(bottom|end)\s*(of\s*(the\s*)?page)?\s*$/i.test(txt.trim())) destY = maxY;
          else if (txt && /^top(\s*of\s*(the\s*)?page)?$/i.test(txt.trim())) destY = 0;
          if (destY == null && txt && norm(txt).length >= 3) {
            const t = norm(txt);
            // Pick the MOST SPECIFIC element that matches — not the first. A big
            // wrapping <section> also "contains" the text, and centering its midpoint
            // overshoots the actual heading (landing pages past it). Prefer exact text
            // over substring, a heading/link/button over a wrapper, and shorter text
            // over longer aggregated text. This lands the scroll ON the named element
            // so a zoom/highlight measured at that moment frames the right thing.
            const cands = [
              ...document.querySelectorAll('h1,h2,h3,h4,h5,a,button,section,[class*="section"]'),
            ].filter((e) => {
              const r = e.getBoundingClientRect();
              return r.width > 4 && r.height > 4 && norm(e.textContent).includes(t);
            });
            const rank = (e: Element) => {
              const tc = norm(e.textContent);
              return [tc === t ? 0 : 1, /^(H[1-5]|A|BUTTON)$/.test(e.tagName) ? 0 : 1, tc.length];
            };
            cands.sort((a, b) => {
              const ra = rank(a),
                rb = rank(b);
              return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
            });
            // When the screenplay grounded a specific instance (box) and several
            // elements share the text (e.g. a CTA in both the sticky nav and the
            // body), glide to the instance nearest the grounded doc-Y — not the
            // rank/DOM-first one, which is the top sticky-nav duplicate and would send
            // the camera the wrong way. Single-match scrolls are unaffected.
            const gy = Array.isArray(box) && box.length === 4 ? box[1] + box[3] / 2 : null;
            let el: Element | undefined = cands[0];
            if (el && gy != null && cands.length > 1) {
              let bestD = Infinity;
              for (const c of cands) {
                const r = c.getBoundingClientRect();
                const d = Math.abs(window.scrollY + r.top + r.height / 2 - gy);
                if (d < bestD) {
                  bestD = d;
                  el = c;
                }
              }
            }
            if (el) {
              const r = el.getBoundingClientRect();
              const top = window.scrollY + r.top;
              const vw = window.innerWidth;
              // align controls WHERE the target lands in the viewport: 'center' (default)
              // centers the named element; 'start' parks it near the top (camera was too
              // low, subject cut at bottom); 'end' parks it near the bottom (cut at top);
              // 'media' centers the section's HERO VISUAL (the graphic/animation that sits
              // just below a section heading). For "see the animation" scenes the VISUAL —
              // not the heading text — is the subject, and heading+visual together often
              // exceed one screen, so aligning on the heading always clips the visual.
              if (align === 'media') {
                let media: DOMRect | null = null,
                  bestArea = 0;
                const mc = [
                  ...document.querySelectorAll(
                    'img,canvas,video,svg,picture,figure,[class*="animation"],[class*="visual"],[class*="Visual"],[class*="demo"],[class*="Demo"]',
                  ),
                ];
                for (const m of mc) {
                  const mr = m.getBoundingClientRect();
                  const mTop = window.scrollY + mr.top;
                  // a big visual that starts at/below the heading, within ~1.6 screens.
                  if (
                    mTop >= top - 8 &&
                    mTop < top + vh * 1.6 &&
                    mr.width > vw * 0.3 &&
                    mr.height > vh * 0.22
                  ) {
                    const area = mr.width * mr.height;
                    if (area > bestArea) {
                      bestArea = area;
                      media = mr;
                    }
                  }
                }
                if (media) {
                  const mTop = window.scrollY + media.top,
                    mH = media.height;
                  // heading+visual fit one screen → center the whole block; else the visual
                  // is taller than fits → center the VISUAL (heading may clip off the top).
                  if (mTop + mH - top <= vh) destY = (top + (mTop + mH)) / 2 - vh / 2;
                  else destY = mTop + mH / 2 - vh / 2;
                } else destY = top - vh * 0.12; // no visual found → behave like 'start'
              } else if (align === 'start') destY = top - vh * 0.12;
              else if (align === 'end') destY = top + r.height - vh * 0.88;
              else destY = top + r.height / 2 - vh / 2;
            }
          }
          if (destY == null && box) destY = box[1] + box[3] / 2 - vh / 2;
          if (destY == null) destY = window.scrollY + vh;
          destY = Math.max(0, Math.min(destY, maxY));
          const startY = window.scrollY;
          if (Math.abs(destY - startY) < 8) destY = Math.max(0, Math.min(maxY, startY + vh)); // never freeze
          const dist = destY - startY;
          // SPEED CLAMP — pace by DISTANCE, not just the planned duration, so a long
          // travel reads as a glide instead of a teleport. The planner only names a
          // target ("Agentic Infrastructure"); it can't know the live scroll is 4000px
          // away, so it can't pick a sane duration. The shoot layer is the ONLY place
          // that knows the real pixel distance, so the pace must be enforced here.
          // Planned `ms` is the FLOOR; if the distance would force the camera faster
          // than ~1.3 viewports/sec (matches our comfortable paced down-scrolls), we
          // stretch the time so speed stays bounded. Short scrolls keep their timing.
          // 0.7 viewports/sec: a full-page tour at the old 1.3 cap read as "2x
          // speed" (job 9: page bottom and back in under 6s). Short hops keep
          // their planned duration (the floor is `ms`); only long travels slow.
          const maxSpeed = vh * 0.7; // px/sec — resolution-independent (viewports/sec)
          const effMs = Math.min(14000, Math.max(ms, (Math.abs(dist) / maxSpeed) * 1000));
          // CRITICAL: many sites set `html{scroll-behavior:smooth}`. With that on,
          // EVERY per-frame window.scrollTo starts its own browser smooth-scroll
          // animation, and they fight each other — the scroll STALLS for seconds
          // mid-glide (the "stops in the middle" bug). Force instant scrolling on the
          // scroll root so each frame's position applies immediately; restore after.
          const roots = [document.documentElement, document.body, document.scrollingElement].filter(
            (x): x is HTMLElement => !!x,
          );
          const prevSB = roots.map((el) => el.style.scrollBehavior);
          roots.forEach((el) => {
            el.style.scrollBehavior = 'auto';
          });
          // CALM the page for the duration of the glide. The shoot stage renders in
          // SOFTWARE (no GPU in the container), so a page's own animation work — CSS
          // keyframes/transitions and, above all, requestAnimationFrame loops driving
          // canvas/WebGL heroes — starves the CPU and drops the painted scroll to a
          // few fps with multi-second freezes ("stacks"). A real machine's GPU hides
          // this; we can't. So while we scroll: stop declarative animations/transitions,
          // pause media, and NEUTER the page's rAF (its animation loops go idle) — the
          // scroll itself still paints. We keep the REAL rAF for our own glide loop and
          // restore everything the instant the scroll ends, so static scenes/holds keep
          // their motion. Generic, content-independent, look-preserving (frozen micro-
          // animations aren't perceptible while the camera is moving).
          const realRAF = window.requestAnimationFrame.bind(window);
          const realCAF = window.cancelAnimationFrame.bind(window);
          const calmCSS = document.createElement('style');
          calmCSS.textContent =
            '*,*::before,*::after{animation:none!important;transition:none!important}*{backdrop-filter:none!important}';
          document.documentElement.appendChild(calmCSS);
          let waapi: Animation[] = [];
          try {
            waapi = document.getAnimations();
            waapi.forEach((an) => {
              try {
                an.pause();
              } catch {}
            });
          } catch {}
          const media: Array<HTMLMediaElement> = [];
          document.querySelectorAll('video,audio').forEach((m) => {
            const el = m as HTMLMediaElement;
            if (!el.paused) {
              try {
                el.pause();
                media.push(el);
              } catch {}
            }
          });
          window.requestAnimationFrame = () => 0;
          window.cancelAnimationFrame = () => {};
          const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
          const t0 = performance.now();
          await new Promise<void>((resolve) => {
            const step = (now: number) => {
              const p = Math.min(1, (now - t0) / effMs);
              window.scrollTo(0, startY + dist * ease(p)); // instant now (scroll-behavior:auto)
              if (p < 1) realRAF(step);
              else resolve();
            };
            realRAF(step);
          });
          // restore everything the page had before the glide
          window.requestAnimationFrame = realRAF;
          window.cancelAnimationFrame = realCAF;
          calmCSS.remove();
          try {
            waapi.forEach((an) => {
              try {
                an.play();
              } catch {}
            });
          } catch {}
          media.forEach((m) => {
            try {
              m.play();
            } catch {}
          });
          roots.forEach((el, i) => {
            el.style.scrollBehavior = prevSB[i];
          });
          // SNAP finite animations to their END state. Neutering rAF during the glide can
          // make a JS-driven library (framer-motion et al.) re-fire a section's entrance
          // reveal when its loop resumes — the page visibly REPLAYS a fade-in as the scroll
          // settles (the "blink" between scenes). finish() jumps one-shot reveals straight
          // to done; infinite loops throw and are left running (so we keep play() above).
          try {
            document.getAnimations().forEach((an) => {
              try {
                an.finish();
              } catch {}
            });
          } catch {}
        },
        { txt: a.target, box: a.box, ms, align: a.align },
      );
      break;
    }
    case 'moveTo':
    case 'hover': {
      const p = await targetPoint(page, off, a);
      if (!p) {
        log.warn('target not found live — skipping', { op: a.op, target: a.target });
        break;
      }
      cursor = p;
      await c.moveSmooth(p.x, p.y, { durationMs: Math.min(900, dur) });
      if (a.op === 'hover') await c.wait(Math.max(300, dur));
      break;
    }
    case 'click': {
      // Resolve live → clear any scrim covering the target (generic hit-test) →
      // click with the real cursor → VERIFY it changed state (closed loop).
      const before = a.verify ? await pageSignature(page) : null;
      let b = a.verify ? await liveBoxWait(page, a, off) : await liveBox(page, a, off);
      // Every text tier failed on a REQUIRED click → LOOK at the screen (icon-only
      // controls have no text to match; job 86 died on the cabinet's globe switcher).
      if (!b && a.verify) b = await visionLocateBox(page, off, a);
      if (!b) {
        log.warn('target not found live — skipping click', { target: a.target });
        // A REQUIRED click whose target never rendered is not a cosmetic skip — it is
        // EVIDENCE THE FILM DERAILED (the page is not in the state the plan expects;
        // job-239 filmed six of these in a row against a stale login screen). Record a
        // miss so the shoot can stop instead of filming the wrong screen for a minute.
        if (a.verify)
          miss = {
            op: 'click',
            target: a.target,
            reason:
              'target never appeared on screen — the page is not in the state this step expects',
          };
        break;
      }
      await clearInterceptors(page, b.x + b.width / 2, b.y + b.height / 2);
      b = (await liveBox(page, a, off)) || b; // re-resolve: clearing may reflow the page
      box = b; // capture BEFORE the click — a navigating click leaves this screen
      cursor = { x: off.left + b.x + b.width / 2, y: off.top + b.y + b.height / 2 };
      // Pre-click frame — lets verifyClick accept a purely VISUAL change (a dropdown/
      // menu opening) the DOM fingerprint misses.
      const beforeShot = a.verify ? await grabPng(page) : null;
      await c.clickSmooth(cursor.x, cursor.y, { durationMs: Math.min(900, dur) });
      // For a HARD navigation, let the document swap first (cheap, bounded); then wait
      // VISUALLY — proceed the instant the landing page stops moving, instead of the old
      // fixed 7s network-idle + 1–2s nav hold. This both removes the dead air (SPAs never
      // go idle) AND naturally waits out the landing's entrance animation (the frame keeps
      // changing until the fade-in finishes). The FINAL beat gets a higher cap so a slow
      // reveal still completes on screen. changeFirst confirms the click actually did
      // something before we look for stillness.
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 3000 });
      } catch {}
      const settle = await waitForVisualSettle(page, {
        maxMs: a._final ? 5000 : 3500,
        changeFirst: !!a.verify,
      });
      log.info('click settle', {
        scene: 'current',
        target: a.target,
        settledMs: settle.ms,
        settled: settle.settled,
      });
      // A verify click is REQUIRED to change page state (the plan depends on it). When
      // even the recovery ladder (re-click, CDP) couldn't make it land, record a miss —
      // silently continuing films every later scene against the wrong screen.
      if (a.verify && !(await verifyClick(c, page, off, a, before, beforeShot))) {
        miss = {
          op: 'click',
          target: a.target,
          reason:
            'the click never changed the page state, even after cursor retry and CDP fallback',
        };
      }
      break;
    }
    case 'type': {
      const b0 = a.verify ? await liveBoxWait(page, a, off) : await liveBox(page, a, off);
      if (!b0) {
        // The field could not be located at all. For a REQUIRED type (verify) this is
        // brief-defeating — the message/credential never gets entered. Record a miss
        // so the pipeline stops and tells the user, instead of filming a video where
        // the one action that matters silently never happened.
        log.warn('input not found live — skipping type', { target: a.target });
        if (a.verify && a.value)
          miss = { op: 'type', target: a.target, reason: 'input not found live' };
        break;
      }
      // CLOSED-LOOP entry: focus the resolved field, type, and verify THAT field ends up
      // holding what we meant — escalating recovery (type → fill → paste) until it does.
      // Generic (no field-type knowledge); replaces the old "type into whatever's active
      // and hope" path that let credentials scramble across fields.
      const r = await typeIntoField(c, page, off, a);
      if (r.box) box = r.box; // the field's box — bound to a "highlight this input" effect
      if (r.cursor) cursor = r.cursor;
      if (r.secret) secret = true;
      if (a.verify && a.value && !r.ok) {
        miss = {
          op: 'type',
          target: a.target,
          reason: `field never held the intended value (got ${(r.got || '').length} chars, wanted ${a.value.length}) after type/fill/paste`,
        };
      }
      // HOLD on the freshly-typed field so the viewer actually reads what was typed —
      // without this the camera moves on before the typing registers on screen.
      await c.wait(800);
      // SUBMIT — CLOSED LOOP. A submit is a STORY-ADVANCING beat (login → the app,
      // search → results): every scene after it depends on it landing. A blind OS
      // Enter is exactly how job-239 derailed — focus wasn't in the field, Enter went
      // to the page body, the login never happened, and 10 more scenes filmed a frozen
      // login page. So we verify the page actually CHANGED, escalating like a human:
      //   1. OS Enter (cinematic);
      //   2. Enter delivered TO THE ELEMENT (immune to lost focus; fires the form's
      //      implicit submission per the HTML spec);
      //   3. find the field's own form-submit control and click it with the real
      //      cursor (the "Enter didn't work — click the button" move), CDP as backup.
      // Still no state change → record a MISS so the pipeline stops/replans instead of
      // shipping a film whose pivotal action silently never happened.
      if (a.submit) {
        const before = await pageSignature(page);
        await c.enter();
        let changed = !!(await waitForSignatureChange(page, before, 5000));
        if (!changed) {
          const loc = r.loc || (await locatorFor(page, a));
          if (loc) await loc.press('Enter', { timeout: 2000 }).catch(() => {});
          changed = !!(await waitForSignatureChange(page, before, 4000));
          if (changed)
            log.warn('submit recovered via element Enter (OS Enter went nowhere)', {
              target: a.target,
            });
        }
        let formNotReady = false;
        if (!changed) {
          const sb = await submitControlBox(page, a);
          if (sb?.disabled) {
            // The form's own submit control is disabled → the form is INCOMPLETE (the
            // plan asked to submit too early, e.g. on the ID beat with the password
            // still blank). Clicking anything now would be wrong — defer: a later type
            // beat completes the form and carries its own submit.
            formNotReady = true;
            log.info(
              'form submit control is disabled — form not ready; deferring submit to a later beat',
              { target: a.target, button: sb.label },
            );
          } else if (sb) {
            log.warn('Enter did not submit — clicking the form submit control', {
              target: a.target,
              button: sb.label,
            });
            await c.clickSmooth(off.left + sb.x + sb.width / 2, off.top + sb.y + sb.height / 2, {
              durationMs: 500,
            });
            changed = !!(await waitForSignatureChange(page, before, 5000));
            if (!changed) {
              // real-cursor click missed → guarantee it via CDP
              await page.mouse.click(sb.x + sb.width / 2, sb.y + sb.height / 2).catch(() => {});
              changed = !!(await waitForSignatureChange(page, before, 4000));
            }
          }
        }
        if (changed) {
          const settle = await waitForVisualSettle(page, { maxMs: 4500 });
          log.info('submit settle', {
            target: a.target,
            settledMs: settle.ms,
            settled: settle.settled,
          });
        } else if (a.verify && !miss && !formNotReady) {
          miss = {
            op: 'submit',
            target: a.target,
            reason:
              'submitting never changed the page — pressed Enter (OS + element) and clicked the form’s submit control',
          };
        }
      }
      break;
    }
    default:
      log.warn('unknown action op', { op: a.op });
  }
  return { cursor, miss, box, secret };
}

// ── cheap deterministic gates ──
function ffprobeDuration(file: string): Promise<number> {
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      (e, out) => resolve(e ? 0 : parseFloat(out) || 0),
    );
  });
}
function blackFraction(file: string, dur: number): Promise<number> {
  return new Promise((resolve) => {
    execFile(
      FFMPEG,
      ['-i', file, '-vf', 'blackdetect=d=0.1:pix_th=0.10', '-an', '-f', 'null', '-'],
      (_e, _o, stderr) => {
        const s = stderr || '';
        let black = 0;
        const re = /black_duration:([0-9.]+)/g;
        let m;
        while ((m = re.exec(s))) black += parseFloat(m[1]);
        resolve(dur > 0 ? black / dur : 1);
      },
    );
  });
}
/** gateTake()'s verdict on a rendered take. */
type GateResult = { ok: true; durationSec: number; blackPct: number } | { ok: false; why: string };
async function gateTake(file: string, _scene: unknown): Promise<GateResult> {
  try {
    await fs.access(file);
  } catch {
    return { ok: false, why: 'no file' };
  }
  const dur = await ffprobeDuration(file);
  if (dur < 0.5) return { ok: false, why: `too short (${dur.toFixed(1)}s)` };
  const black = await blackFraction(file, dur);
  if (black > 0.5) return { ok: false, why: `mostly black (${(black * 100).toFixed(0)}%)` };
  return { ok: true, durationSec: +dur.toFixed(2), blackPct: +(black * 100).toFixed(0) };
}
// gateTake is currently unreferenced by shootFilm (a leftover from the independent-takes
// design mentioned in the file banner) — kept as-is (zero logic change), typed like the
// rest. Referencing it here avoids an unused-function situation under a future lint pass.
void gateTake;

/** The screenplay's per-scene effect, grounded to a live viewport box as the shoot
 * measures it. Mirrors types.ts's Effect (BoxEffect/CaptionEffect) shape closely enough
 * to serialize into the same takes.json field, but is typed locally: ScreenplayEffect's
 * `fx` union ('caption'|'zoom'|'highlight') and optional `text` don't cleanly discriminate
 * into the CaptionEffect|BoxEffect union the way this code actually builds/mutates them
 * (plain object spread + assignment, no runtime narrowing) — see report mismatch note. */
interface WorkingEffect {
  fx: 'caption' | 'zoom' | 'highlight';
  text?: string;
  target?: string;
  pos?: 'top' | 'bottom';
  atSec?: number;
  holdSec?: number;
  intensity?: EffectIntensity;
  box?: BoxPx;
  boxFrac?: FracBox;
  zoom?: number;
  _auto?: string;
}

/** shootFilm()'s manifest — Manifest, but `scenes`/`stage` narrowed to this file's
 * concrete (non-optional, WorkingEffect-carrying) shapes; see ShootTake/WorkingEffect. */
interface ShootManifest extends Omit<Manifest, 'scenes' | 'stage'> {
  stage: StageGeometry;
  scenes: ShootTake[];
}

/** Entry state at a segment's seam (per-scene reshoot) — reconstructs the starting frame. */
export interface ShootEntryState {
  url?: string;
  scrollY?: number;
  cursor?: { x: number; y: number };
}

export interface ShootFilmArgs {
  screenplay: Screenplay;
  bible: Bible;
  jobPaths: JobPaths;
  sceneRange?: [number, number] | null;
  entryState?: ShootEntryState | null;
}

// Options: sceneRange [from,to] (1-based inclusive) films ONLY those scenes into
// a segment, and entryState {url,scrollY,cursor} reconstructs the starting frame
// so the segment can be spliced back into the master (per-scene reshoot). With
// neither, it's the full continuous walkthrough (default).
export async function shootFilm({
  screenplay,
  bible: _bible,
  jobPaths,
  sceneRange = null,
  entryState = null,
}: ShootFilmArgs): Promise<Manifest> {
  const VW = screenplay.viewport?.w || 1512;
  const VH = screenplay.viewport?.h || 957;
  const takesDir = path.join(jobPaths.outDir || path.join(jobPaths.dir, 'out'), 'takes');
  await fs.mkdir(takesDir, { recursive: true });

  // Start from a CLEAN profile so no stale tabs from prior runs linger (a
  // background stale tab is what the camera accidentally filmed before).
  const profileDir = '/tmp/pepperly-shoot-profile';
  await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});

  // Sweep any orphaned screen-recorders from a previously crashed/killed run —
  // a stray ffmpeg still recording poisons this run's gates/file.
  const recPat = process.platform === 'linux' ? 'ffmpeg.*x11grab' : 'avfoundation.*Capture screen';
  await new Promise<void>((res) => execFile('pkill', ['-9', '-f', recPat], () => res())).catch(
    () => {},
  );

  // Pick the stage backend: isolated Linux/Xvfb in production, macOS locally.
  const isLinux = process.platform === 'linux';
  const c: ShootControllerLike = isLinux
    ? new LinuxController({ ffmpeg: FFMPEG, width: VW, height: VH })
    : new Controller({ ffmpeg: FFMPEG });
  await c.launchChrome('about:blank', { profileDir, remoteDebugPort: CDP_PORT, warmupMs: 3000 });
  // 127.0.0.1, NOT localhost: on macOS localhost resolves to IPv6 ::1 first, but
  // Chrome binds the debug port on IPv4 127.0.0.1 → ECONNREFUSED on ::1.
  // POLL the connection instead of a one-shot after a fixed warmup: on a busy
  // machine Chrome can take well over 3s to bind the debug port, and a single
  // attempt then fails the whole shoot with ECONNREFUSED. Retry for up to ~20s.
  let browser: Browser | null = null;
  for (let attempt = 1; attempt <= 20; attempt++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
      break;
    } catch (e) {
      if (attempt === 20) throw e;
      if (attempt === 1) log.info('waiting for Chrome debug port', { port: CDP_PORT });
      await sleep(1000);
    }
  }
  // Unreachable in practice: the loop above either assigns `browser` and breaks, or
  // throws on its last attempt — but TS can't prove that across the loop, so assert.
  if (!browser) throw new Error('failed to connect to Chrome over CDP');
  const ctx = browser.contexts()[0];
  await guardContext(ctx); // SSRF defense-in-depth: abort requests to literal internal hosts
  await installNameShim(ctx); // define __name in-page (tsx keepNames + page.evaluate)
  const pages = ctx.pages();
  const page = pages[0] || (await ctx.newPage());
  for (const p of pages.slice(1)) await p.close().catch(() => {}); // single tab only
  await page.bringToFront(); // the tab Playwright drives MUST be the visible/recorded one

  // Dark/light-mode filming: emulate prefers-color-scheme on the real Chrome over
  // CDP (Emulation.setEmulatedMedia). Set BEFORE the first navigation so the start
  // page paints themed from the first frame — matches the layout the scout proved.
  if (screenplay.colorScheme) {
    try {
      await page.emulateMedia({ colorScheme: screenplay.colorScheme });
      log.info('color scheme emulated', { colorScheme: screenplay.colorScheme });
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      log.warn('emulateMedia failed', { err: err.message });
    }
  }

  // MODERN CURSOR — override every element's cursor to our own arrow image, so
  // the recorded cursor is a clean modern pointer instead of Chromium's dated
  // built-in arrow/hand (the X cursor theme can't fix the hand: Chromium draws
  // its own for cursor:pointer). Chromium turns this CSS image into the platform
  // X cursor, which ffmpeg -draw_mouse then captures. addInitScript re-applies
  // it on every navigation (incl. the CTA's). Hotspot ~ the arrow tip (5,4).
  try {
    const cursorPng = await fs.readFile(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '../assets/cursor.png'),
    );
    const cursorUri = `data:image/png;base64,${cursorPng.toString('base64')}`;
    await page.addInitScript((uri: string) => {
      const css = `*,*::before,*::after{cursor:url("${uri}") 5 4,auto !important}`;
      const inject = () => {
        const st = document.createElement('style');
        st.textContent = css;
        (document.head || document.documentElement).appendChild(st);
      };
      if (document.documentElement) inject();
      document.addEventListener('DOMContentLoaded', inject);
    }, cursorUri);
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    log.warn('cursor injection skipped', { err: err.message });
  }

  // SAME-TAB NAVIGATION — a recorded walkthrough must stay one tab. A
  // target="_blank" CTA (e.g. "See it live" → app subdomain) opens an
  // off-camera tab: the filmed tab never changes, the click verifier calls it
  // a miss, and the shoot derails. Strip targets (also from late-added links)
  // and route window.open through the current tab so the click IS the
  // navigation the verifier expects.
  try {
    await page.addInitScript(() => {
      const strip = (root: ParentNode) => {
        root.querySelectorAll?.('a[target]').forEach((a) => a.removeAttribute('target'));
      };
      const arm = () => {
        strip(document);
        new MutationObserver((muts) => {
          for (const m of muts) {
            m.addedNodes.forEach((n) => {
              if (n instanceof Element) {
                if (n.matches('a[target]')) n.removeAttribute('target');
                strip(n);
              }
            });
          }
        }).observe(document.documentElement, { childList: true, subtree: true });
      };
      window.open = ((url?: string | URL) => {
        if (url) location.href = String(url);
        return null;
      }) as typeof window.open;
      if (document.documentElement) arm();
      else document.addEventListener('DOMContentLoaded', arm);
    });
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    log.warn('same-tab navigation injection skipped', { err: err.message });
  }

  // ALWAYS-REVEALED CONTENT — scroll-reveal sites (IntersectionObserver +
  // opacity:0 until seen; some also UN-reveal when an element scrolls out)
  // film as seconds of blank page, because the camera moves faster than a
  // human and outruns the fade-in. Make every IntersectionObserver report its
  // targets as intersecting the moment they're observed (and never report an
  // exit), so reveal-once AND reveal/unreveal patterns keep content visible
  // for the whole take. Decorative CSS animation is untouched. Trade-off:
  // observer-driven lazy-loading fetches eagerly — fine on camera.
  try {
    await page.addInitScript(() => {
      const RealIO = window.IntersectionObserver;
      const fakeEntry = (el: Element): IntersectionObserverEntry =>
        ({
          isIntersecting: true,
          intersectionRatio: 1,
          target: el,
          time: performance.now(),
          boundingClientRect: el.getBoundingClientRect(),
          intersectionRect: el.getBoundingClientRect(),
          rootBounds: null,
        }) as IntersectionObserverEntry;
      window.IntersectionObserver = class {
        private cb: IntersectionObserverCallback;
        readonly root = null;
        readonly rootMargin = '0px';
        readonly thresholds = [0];
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
        }
        observe(el: Element) {
          // Async like the real API — some libs construct before assigning state.
          setTimeout(() => this.cb([fakeEntry(el)], this as unknown as IntersectionObserver), 0);
        }
        unobserve() {}
        disconnect() {}
        takeRecords(): IntersectionObserverEntry[] {
          return [];
        }
      } as unknown as typeof IntersectionObserver;
      void RealIO; // kept for debuggability in devtools
    });
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    log.warn('reveal-forcing injection skipped', { err: err.message });
  }

  // Size the window via CDP (reliable; osascript was sizing the wrong instance,
  // leaving a 1200px-wide viewport that reflowed the layout away from the plan).
  try {
    const session = await ctx.newCDPSession(page);
    const { windowId } = await session.send('Browser.getWindowForTarget');
    await session.send('Browser.setWindowBounds', {
      windowId,
      bounds: { windowState: 'normal', left: 0, top: 0, width: VW, height: VH },
    });
    await sleep(400);
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    log.warn('CDP window sizing failed', { err: err.message });
  }
  const off = await windowOffset(page);
  const screenLogical = await c.screenSize();
  log.info('shoot stage ready', { off, screenLogical, cdp: CDP_PORT });
  const WARMUP_MS = 900,
    TAIL_MS = 400;

  // CONTINUOUS SESSION — the whole walkthrough is ONE take. The cursor, scroll
  // position, and page state flow naturally from scene to scene (the CTA click
  // IS the real navigation to /apply), so there are no inter-take jumps. We
  // record one master and remember where each scene BEGINS (master timestamp);
  // the edit crops once and lays captions/effects at those timestamps. Trade-off
  // vs. independent takes: weaker per-scene retry — accepted for continuity.
  const masterFile = path.join(takesDir, 'master.mp4');
  const boundaries: ShootTake[] = [];
  const misses: UnfilledMiss[] = []; // required actions (verify) that could not be performed
  let derailed = false; // a required action failed → the story can no longer advance as planned
  let masterDur = 0;
  // Which scenes to film: a sub-range for a per-scene reshoot, else all of them.
  const allScenes = screenplay.scenes || [];
  const fromIdx = sceneRange ? sceneRange[0] - 1 : 0;
  const toIdx = sceneRange ? sceneRange[1] - 1 : allScenes.length - 1;
  // Capture the live entry state (url/scrollY/cursor) at a scene boundary, so a
  // later per-scene reshoot can reconstruct the seam and splice cleanly.
  const captureState = async () => {
    const u = page.url(); // synchronous (cached) — safe even if the page is busy
    // page.evaluate can HANG (not reject) when the execution context was destroyed by
    // an in-flight navigation and not yet rebuilt — its .catch never fires. A click
    // that triggers a reload (job 89: the RU language switch) then froze the whole
    // shoot for ~55 min between scenes. Bound it; a lost scrollY just defaults to 0.
    const scrollY = await withTimeout(
      page.evaluate(() => Math.round(window.scrollY)),
      5000,
      'captureState scrollY',
    ).catch(() => 0);
    return {
      // Don't persist auth tokens that ride in redirect URLs (e.g. SSO JWT bridge).
      url: u.length > 200 ? u.split('?')[0] + '?…(redacted)' : u,
      scrollY,
      cursor: { x: Math.round(cursor.x), y: Math.round(cursor.y) },
    };
  };
  let cursor = entryState?.cursor || { x: off.left + 100, y: off.top + 120 };
  try {
    // Reconstruct the starting frame: the entry state for a segment, else the
    // start page scrolled to the top.
    const entryUrl = entryState?.url || screenplay.startUrl;
    await assertPublicUrl(entryUrl); // defense in depth — never film an internal target
    await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    try {
      await page.waitForLoadState('networkidle', { timeout: 8000 });
    } catch {}
    // Clear cookie/consent banners BEFORE recording so they never appear on film.
    const consent = await dismissConsentBanners(page);
    if (consent) {
      log.info('dismissed consent banners', { count: consent });
      await sleep(400);
    }
    await page.bringToFront();
    await page.evaluate((y) => window.scrollTo(0, y), entryState?.scrollY || 0);
    if (entryState?.cursor) await c.move(cursor.x, cursor.y); // place cursor at the seam
    await sleep(500);
    // Second pass right before recording: many consent banners pop in a beat AFTER
    // load (lazy), so they'd appear only after the first pass ran.
    await dismissConsentBanners(page);

    await c.startRecording(masterFile, { warmupMs: WARMUP_MS });
    const t0 = Date.now();
    // master video time of "now": warmup already elapsed inside startRecording.
    const masterT = () => +(WARMUP_MS / 1000 + (Date.now() - t0) / 1000).toFixed(2);

    // GLOBAL WATCHDOG. Budget the whole shoot generously by scene count (each scene's
    // actions are already individually timeout-guarded); if wall-clock blows past it,
    // something is wedged in a way the per-call guards didn't catch — stop filming and
    // ship/gate what we have rather than hang indefinitely. Checked at each scene
    // boundary (a mid-scene hang is caught by the per-call withTimeouts above).
    const nScenes = toIdx - fromIdx + 1;
    const SHOOT_BUDGET_MS = 120000 + nScenes * 45000; // ~45s/scene + 2min slack
    for (let i = fromIdx; i <= toIdx; i++) {
      if (Date.now() - t0 > SHOOT_BUDGET_MS) {
        log.warn('shoot exceeded global time budget — aborting remaining scenes', {
          scene: i + 1,
          of: toIdx + 1,
          budgetMs: SHOOT_BUDGET_MS,
        });
        misses.push({
          scene: i + 1,
          op: 'shoot',
          reason: `shoot exceeded its ${Math.round(SHOOT_BUDGET_MS / 1000)}s time budget — a step hung`,
        });
        derailed = true;
        break;
      }
      const scene = allScenes[i];
      const startSec = masterT();
      const state = await captureState(); // entry state for THIS scene (seam info)
      log.info('scene', {
        scene: i + 1,
        act: scene.act,
        startSec,
        url: state.url,
        scrollY: state.scrollY,
      });

      // Zoom/highlight effects need a LIVE viewport box. We measure each one at the
      // MOMENT it plays — the edit fires it at master time startSec+atSec
      // ([edit.js] mapT(s.startSec + e.atSec)) — by sampling the target's box when
      // masterT() crosses that mark, i.e. at the scroll position the viewer will see
      // when the effect fires. A scene that scrolls through the page (and back) has
      // many positions; a single end-of-scene sample would frame the wrong content.
      // If the target isn't on screen AT ITS MOMENT, the effect is dropped — never
      // re-measured later at a different scroll position (that was the old bug).
      const effects: WorkingEffect[] = (scene.effects || []).map((e: ScreenplayEffect) => ({
        ...e,
      }));
      // DEAD-AIR MOTION: a scene that only dwells (waiting for an async result like an
      // agent reply) would otherwise be a frozen frame. Drop any element-targeted
      // zoom/highlight here (its target is usually transient — "▾Thinking" — and would
      // either drop or zoom into a tiny stale spot) and replace with a gentle, reliable
      // full-frame push-in so the wait has motion. boxFrac is explicit, so it can't drop.
      if (isWaitDominated(scene)) {
        for (let k = effects.length - 1; k >= 0; k--)
          if (effects[k].fx === 'zoom' || effects[k].fx === 'highlight') effects.splice(k, 1);
        // No holdSec → edit.js auto-fits the push-in to the scene's OUTPUT window, which
        // dead-air compression may have shortened. A gentle factor reads as life, not motion-sick.
        effects.push({
          fx: 'zoom',
          boxFrac: [0.1, 0.06, 0.8, 0.86],
          zoom: 1.16,
          _auto: 'wait-pushin',
        });
        log.info('wait scene — added push-in for motion', { scene: i + 1 });
      }
      const pending = effects.filter((e) => (e.fx === 'highlight' || e.fx === 'zoom') && e.target);
      const measureDue = async (force: boolean) => {
        for (const e of pending.slice()) {
          if (!force && masterT() - startSec < (e.atSec ?? 0)) continue; // its moment hasn't arrived
          // Timeout-guarded: these run locator/evaluate calls that can hang (not
          // reject) if the page context is mid-navigation — same freeze class as
          // captureState. An effect that can't be measured in time is simply dropped.
          const live = await withTimeout(
            measureBoxFrac(page, off, e),
            6000,
            'measureBoxFrac',
          ).catch(() => null);
          const bf =
            live ||
            (await withTimeout(fallbackBoxFrac(page, off, e), 4000, 'fallbackBoxFrac').catch(
              () => null,
            )); // grounded box, not a drop
          if (bf) {
            e.boxFrac = bf;
            if (!live)
              log.info('effect measured via grounded fallback', {
                scene: i + 1,
                fx: e.fx,
                target: e.target,
              });
          } else
            log.warn('effect target not in frame and no grounded box — dropping fx', {
              scene: i + 1,
              fx: e.fx,
              target: e.target,
              atSec: e.atSec ?? 0,
            });
          pending.splice(pending.indexOf(e), 1); // measured once, at its moment
        }
      };

      // The last functional beat of this scene + whether the next scene is a pure wait
      // (an async result) — together they mark a "submit" worth showing the click for.
      const nextIsWait = isWaitDominated(allScenes[i + 1]);
      const acts: RuntimeSceneAction[] = scene.actions || [];
      let sceneSecret = false; // a password-type field was typed in this scene
      for (let ai = 0; ai < acts.length; ai++) {
        const a = acts[ai];
        // The film's very last beat: a navigating click here lands on a fresh page whose
        // above-the-fold content often animates in — hold longer so it isn't cut mid-draw.
        a._final = i === toIdx && ai === acts.length - 1;
        log.info('action', { scene: i + 1, op: a.op, target: a.target || null });
        const aStart = masterT(); // when this action's visual begins (the click lands ~now,
        //                           BEFORE any verify-wait that pads the scene's tail)
        // Hang-guard, not pacing. A verify action's legitimate recovery ladder can run
        // long: target-render poll (≤9s) + VISION locate (~15s) + click + state-change
        // verify (≤9s) — job 87 lost the globe-icon click at 28.0s AFTER vision had
        // already found it. Dead-air compression removes the on-film wait, so the cap
        // only needs to catch true hangs.
        let r: RunActionResult | null = null;
        try {
          r = await withTimeout(
            runAction(c, page, off, a),
            a.verify ? 60000 : 28000,
            `${a.op} ${a.target || ''}`,
          );
        } catch (e) {
          const err = e instanceof Error ? e : new Error(String(e));
          log.warn('action errored/timed out — continuing', {
            op: a.op,
            target: a.target,
            err: err.message.split('\n')[0],
          });
          // A REQUIRED action that hung/errored never completed — that's a miss, same as
          // a failed verify. (Job 246: the password entry's paste hung, the timeout ate
          // the miss, and the derail was only caught 2 scenes later at the wrong spot.)
          if (a.verify)
            r = {
              cursor: undefined,
              box: null,
              secret: false,
              miss: {
                op: a.op,
                target: a.target,
                reason: `the action never completed (${err.message.split('\n')[0]})`,
              },
            };
        }
        if (r?.cursor) cursor = r.cursor;
        if (r?.secret) sceneSecret = true;
        if (r?.miss) {
          misses.push({ scene: i + 1, ...r.miss });
          derailed = true;
          break;
        }
        // BIND an effect to this action: a highlight/zoom whose target IS what we just
        // acted on uses the action's resolved box (captured pre-navigation) — so it
        // lands on the real element instead of being re-found later on the wrong screen.
        if (r?.box && pending.length) {
          for (const e of pending.slice()) {
            if (e.target && a.target && normT(e.target) === normT(a.target)) {
              e.boxFrac = boxToFrac(r.box, off);
              pending.splice(pending.indexOf(e), 1);
              log.info('effect bound to action box', { scene: i + 1, fx: e.fx, target: e.target });
            }
          }
        }
        // SHOW THE SUBMIT: a primary click (Send/Submit/…) — especially one that kicks
        // off an async result in the next scene — gets a brief ring on the button it
        // clicked, so the interaction the demo hinges on is visible. Skip if the scene
        // already has an effect on this target (the bind above handled it).
        if (
          r?.box &&
          a.op === 'click' &&
          a.verify &&
          (SUBMIT_RE.test((a.target || '').trim()) || nextIsWait) &&
          !effects.some((e) => e.target && a.target && normT(e.target) === normT(a.target))
        ) {
          effects.push({
            fx: 'highlight',
            boxFrac: boxToFrac(r.box, off),
            atSec: +Math.max(0, aStart - startSec - 0.3).toFixed(2),
            holdSec: 1.3,
            intensity: 'medium',
            _auto: 'submit',
          });
          log.info('submit click — added emphasis ring', { scene: i + 1, target: a.target });
        }
        // The page is parked at this action's destination — measure any effect whose
        // moment (startSec+atSec) has now arrived, at THIS live scroll position.
        if (pending.length) await measureDue(false);
      }
      // Let any hard navigation this scene triggered finish loading before the next
      // scene acts. We DON'T wait for network-idle here — the apps we film are SPAs
      // whose network never goes idle, so that burned a fixed 5s of dead air on EVERY
      // scene. Each action already waits visually (waitForVisualSettle), so the page is
      // stable by now; this is just a short bounded buffer for a document swap.
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 1500 });
      } catch {}
      // Effects timed past the last action (or on a scene that barely moves) get
      // measured here, at the settled end state.
      if (pending.length) await measureDue(true);
      boundaries.push({
        scene: i + 1,
        act: scene.act,
        screen: scene.screen,
        intent: scene.intent,
        plannedSec: scene.durationSec,
        startSec,
        endSec: masterT(),
        state,
        effects,
        wait: isWaitDominated(scene),
        ...(sceneSecret ? { secret: true } : {}),
      });
      // DERAIL CIRCUIT-BREAKER. A required (verify) action just failed even after its
      // full recovery ladder. The scenes are SEQUENTIAL — each assumes the state the
      // previous one produced — so everything after this point would film the wrong
      // screen (job-239: six 9s target-polls against a stale login page). Stop filming
      // now; the manifest's `unfilled` tells the pipeline exactly what broke so it can
      // replan or fail with the truth, instead of decorating a broken film.
      if (derailed) {
        log.warn('shoot derailed — aborting remaining scenes', {
          scene: i + 1,
          of: toIdx + 1,
          miss: misses[misses.length - 1],
        });
        break;
      }
    }
    await c.stopRecording({ tailMs: TAIL_MS });
  } finally {
    await browser.close().catch(() => {});
    if (c.cleanup) await c.cleanup().catch(() => {});
  }

  masterDur = await new Promise<number>((r) =>
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', masterFile],
      (e, o) => r(e ? 0 : parseFloat(o) || 0),
    ),
  );

  // DEAD-AIR COMPRESSION (EDL). Wait-dominated scenes (an agent reply, a spinner) hold
  // a near-static frame for many seconds. Build a timeline that plays a short HEAD of
  // each long wait at 1× (so the new state registers) then SPEEDS UP the rest — the
  // edit's mapT re-times every caption/effect through it, so they stay in sync. Only
  // for full runs (a per-scene reshoot segment carries no global timeline).
  const timeline = sceneRange ? null : buildDeadAirTimeline(boundaries, +masterDur.toFixed(2));

  const manifest: ShootManifest = {
    startUrl: screenplay.startUrl,
    title: screenplay.title,
    viewport: { w: VW, h: VH },
    fps: screenplay.fps || 30,
    stage: { contentBox: off, screenLogical },
    master: path.relative(jobPaths.dir, masterFile),
    masterDurationSec: +masterDur.toFixed(2),
    leadInSec: WARMUP_MS / 1000,
    tailSec: TAIL_MS / 1000,
    scenes: boundaries,
    ...(timeline ? { timeline } : {}),
    ...(misses.length ? { unfilled: misses } : {}),
    ...(sceneRange ? { segment: true, sceneRange } : {}),
  };
  await fs.writeFile(path.join(jobPaths.dir, 'takes.json'), JSON.stringify(manifest, null, 2));
  log.info('shoot complete', {
    master: manifest.master,
    durationSec: manifest.masterDurationSec,
    scenes: boundaries.length,
    segment: !!sceneRange,
  });
  // Public type is the shared Manifest; ShootTake/WorkingEffect are construction-time
  // detail and every effect is fully populated by now (captions carry their text).
  return manifest as Manifest;
}
