/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// (tsconfig's lib is ES2022-only; the DOM lib is needed for the code that runs
// INSIDE the browser via page.evaluate — document, getComputedStyle, etc. The
// dom.iterable lib is needed on top so `[...document.querySelectorAll(...)]`
// spreads a NodeListOf<T> — plain "dom" alone doesn't give it a Symbol.iterator.)
//
// STAGE 1 — SCOUT (Development). The scout DE-RISKS the brief: it parses the
// requested video into an intended ROUTE, then walks that exact journey on the
// live site (headless Playwright — non-intrusive, no recording) to prove we
// have the grounded data needed to write a screenplay. Then a NARRATIVE agent
// drafts the story arc and a SKEPTIC challenges the plan (one capped revision).
// Output: site-bible.json (grounded inventory + route + narrative + critique).
//
// Scouting is Playwright, NOT the OS controller — the controller is for the
// SHOOT (real screen video). Here we only read the page and follow the flow.
import { chromium } from 'playwright';
import type { BrowserContext, Locator, Page } from 'playwright';
import fs from 'fs/promises';
import path from 'path';
import { callTool } from './claude.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  clearInterceptors,
  pageSignature,
  signatureChanged,
  preferredColorScheme,
} from './page-actions.js';
import { assertPublicUrl, guardContext } from '../security/url-guard.js';
import { installNameShim } from './nameShim.js';
import type {
  Bible,
  BriefPlan,
  ColorScheme,
  DarkModeSupport,
  FracPoint,
  Narrative,
  RouteAction,
  RouteLoop,
  RouteStep,
  RouteStepStatus,
  ScoutBlocker,
  ScoutCritique,
  ScoutScreen,
  ScreenElement,
  ScreenMedia,
} from '../types.js';

const log = logger('scout');

// ── Local types (typed-rename support only — no behavior) ───────────────────
/** Error → message string at `catch (e: unknown)` boundaries. */
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The slice of makeJobDir()'s result (paths.js) this stage uses — not in types.ts. */
export interface JobPathsLike {
  dir: string;
  publicDir: string;
}
/** A planned (not yet walked) route step, as the route LLM emits it. */
export interface PlannedRouteStep {
  step: number;
  intent: string;
  action: RouteAction;
}
/** Where a state-changing step landed — findRouteLoop's input. */
export interface RoutePlace {
  path: string;
  full: string;
  step: number;
  intent: string;
}
/** One adaptive-navigator decision (NAV_TOOL's captured payload). */
interface NavDecision {
  action?: RouteAction;
  intent?: string;
}
/** Cheap page-state fingerprint (pageSignature in page-actions.js). */
type PageSig = Awaited<ReturnType<typeof pageSignature>>;

// DARK-MODE DETECTION — does this site actually support dark mode, and can WE
// deliver it? We film dark mode by emulating `prefers-color-scheme: dark`, so the
// most honest test is that exact mechanism: load the page, emulate dark, and see
// if the background genuinely re-skins. If it changes, the site themes on the
// media feature and we can film it; if not, filming "dark" wouldn't look dark
// anyway — so detection and delivery are the same check (no false promises). We
// also note a declared <meta color-scheme> and a visible theme-toggle control as
// secondary signals. Returns { supported, viaPrefers, viaToggle }. Never throws.
async function detectDarkMode(ctx: BrowserContext, url: string): Promise<DarkModeSupport> {
  let page: Page | null = null;
  try {
    page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(500);
    const signals = await page.evaluate(() => {
      const m = document.querySelector('meta[name="color-scheme"]');
      const declared = (
        m?.getAttribute('content') ||
        getComputedStyle(document.documentElement).colorScheme ||
        ''
      ).toLowerCase();
      // A visible control that toggles theme (aria-label/title/class/id/text).
      const RE =
        /(dark|light|night)[\s_-]*(mode|theme)|theme[\s_-]*(toggle|switch|mode)|toggle[\s_-]*(theme|dark)|appearance/i;
      const ctrls = [
        ...document.querySelectorAll(
          'button,a,[role="button"],[role="switch"],[data-theme],[data-toggle-theme],label',
        ),
      ];
      const viaToggle = ctrls.some((el) => {
        const s = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.className || ''} ${el.id || ''} ${el.textContent || ''}`;
        return RE.test(s) && el.getBoundingClientRect().width > 0;
      });
      return { declaresDark: /dark/.test(declared), viaToggle };
    });
    const bgUnder = async (scheme: 'light' | 'dark') => {
      await page!.emulateMedia({ colorScheme: scheme });
      await page!.waitForTimeout(200);
      return page!
        .evaluate(() => {
          const b = getComputedStyle(document.body || document.documentElement).backgroundColor;
          return b === 'rgba(0, 0, 0, 0)' || !b
            ? getComputedStyle(document.documentElement).backgroundColor
            : b;
        })
        .catch(() => null);
    };
    const lightBg = await bgUnder('light');
    const darkBg = await bgUnder('dark');
    await page.emulateMedia({ colorScheme: null }).catch(() => {});
    const viaPrefers = !!(lightBg && darkBg && lightBg !== darkBg);
    const result = {
      supported: viaPrefers || signals.declaresDark,
      viaPrefers,
      viaToggle: signals.viaToggle,
    };
    log.info('dark-mode detection', { ...result, lightBg, darkBg });
    return result;
  } catch (e) {
    log.warn('dark-mode detection failed', { err: (errMsg(e) || '').split('\n')[0] });
    return { supported: false, viaPrefers: false, viaToggle: false };
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

// ── Claude tools ────────────────────────────────────────────────────────────
const ROUTE_ITEM = {
  type: 'object',
  properties: {
    step: { type: 'integer' },
    intent: { type: 'string', description: 'Plain-language goal of this step' },
    action: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['start', 'click', 'navigate', 'back', 'scroll'] },
        target: {
          type: 'string',
          description:
            'click: EXACT visible text of a clickable. navigate: an href from links. scroll: a heading text or "bottom".',
        },
      },
      required: ['type'],
    },
  },
  required: ['step', 'intent', 'action'],
};

const ROUTE_TOOL = {
  name: 'emit_route',
  description:
    'Parse the brief into an ordered exploration route, grounded in the start page outline.',
  input_schema: {
    type: 'object',
    properties: { route: { type: 'array', items: ROUTE_ITEM } },
    required: ['route'],
  },
};

const ROUTE_SYSTEM = `You are the SCOUT's route planner for a product-walkthrough video engine.
Given a START PAGE OUTLINE and a video BRIEF, output the ordered ROUTE the scout
should walk on the real site to gather everything needed to script the video.

RULES
- Step 1 is ALWAYS { intent:"land on start page", action:{ type:"start" } }.
- PRESENTATION vs FUNCTIONAL — read the brief's VERBS carefully. "hover", "dwell",
  "stay on", "pause on", "look at", "watch", "show", "scroll to/down/up", "glide"
  are CAMERA directions, not functional steps. Do NOT turn them into click/navigate
  — clicking a nav item like "Pricing" NAVIGATES AWAY and breaks the rest of the
  tour (the camera can no longer scroll the page the brief meant). For a camera-only
  brief, the route needs NO clicks at all: emit just the "start" step plus optional
  "scroll" steps (target = a heading the brief names) to reveal the sections so they
  get captured for later grounding. A hover-to-open-a-dropdown is PRESENTATION — the
  film opens it later; never click it here.
- Emit click/navigate/type ONLY for EXPLICIT functional intent — "click the X
  button", "open", "log in", "sign up", "submit", "type ...", "go to the pricing
  PAGE". When in doubt between hovering and clicking a nav item, do NOT click.
- If the brief describes an explicit functional flow ("click settings, then billing,
  then back, then login"), translate it into click/navigate/back steps in that exact
  order. Each click "target" MUST be the EXACT visible text of a clickable in
  the outline — OR, to interact with a form field, the EXACT placeholder text of
  an input (listed under "inputs"); each navigate "target" MUST be an href from links.
- To verify a form, add a click step targeting one of its input placeholders —
  focusing a field is a valid step and confirms the form is real and reachable.
- If the brief is goal-only ("a quick tour ending on signup"), infer a short
  route toward that goal using the most prominent real elements/menu items, and
  END on the element the brief names.
- Tight: 3-7 steps. Only reference text/links present in the outline. Prefer a
  "scroll" step (target = a heading) to reveal a section before acting on it.`;

const NARRATIVE_TOOL = {
  name: 'emit_narrative',
  description: 'Draft the video narrative, grounded strictly in the scouted inventory.',
  input_schema: {
    type: 'object',
    properties: {
      logline: { type: 'string', description: 'One sentence: what this video says.' },
      valueProp: { type: 'string' },
      tone: { type: 'string', description: 'e.g. "fast, confident, Loom-energy"' },
      arc: {
        type: 'array',
        description:
          'Ordered story beats. Each "uses" lists element texts / section labels that EXIST in the inventory.',
        items: {
          type: 'object',
          properties: {
            act: { type: 'string', enum: ['hook', 'show', 'reveal', 'cta'] },
            intent: { type: 'string' },
            uses: { type: 'array', items: { type: 'string' } },
          },
          required: ['act', 'intent', 'uses'],
        },
      },
    },
    required: ['logline', 'valueProp', 'tone', 'arc'],
  },
};

const NARRATIVE_SYSTEM = `You are the SCOUT's narrative lead. From the BRIEF and the GROUNDED INVENTORY
(real screens + element texts + sections + motion the scout actually saw), draft
a tight four-act arc (hook -> show -> reveal -> cta) for a ~30s product
walkthrough. Every beat's "uses" MUST reference element texts or section labels
that appear in the inventory — never invent UI. End on the brief's stated goal.`;

const SKEPTIC_TOOL = {
  name: 'emit_critique',
  description: 'Adversarially challenge the scout route + narrative for this brief. Be specific.',
  input_schema: {
    type: 'object',
    properties: {
      routeOk: {
        type: 'boolean',
        description: 'false if the route fails to serve the brief and should be re-walked',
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
      revisedRoute: {
        type: 'array',
        items: ROUTE_ITEM,
        description: 'OPTIONAL: only when routeOk=false — a better route to walk instead.',
      },
      verdict: { type: 'string' },
    },
    required: ['routeOk', 'issues', 'verdict'],
  },
};

const SKEPTIC_SYSTEM = `You are the SCOUT's SKEPTIC — a sharp script editor who challenges the plan
before anyone wastes a shoot on it. You are given the BRIEF, the ROUTE the scout
actually walked (with per-step status + what changed), the draft NARRATIVE, and
the GROUNDED INVENTORY.

Challenge hard but concretely:
- Does the route actually fulfill the brief? (e.g. brief says "signup" but the
  route ends on a button that may NOT be signup — call it out, name the better
  element if one exists in the inventory.)
- Did any step NOT actually change state (noop)? Then it proves nothing.
- Is a key beat missing (no "show it working", no real input typed, CTA not last)?
- Are any narrative "uses" not present in the inventory?
Set routeOk=false ONLY for brief-defeating problems, and then supply a concrete
revisedRoute built from real inventory elements. Otherwise routeOk=true with
issues listed by severity.`;

// ── Adaptive navigator — decides the next action from the LIVE page ──────────
// A fixed pre-planned route can't pass a login (post-login pages are unknown at
// plan time). Instead the scout works one action at a time: after each step it
// sees the current page + history and picks the next action — so it can type
// credentials, submit, then DISCOVER the authenticated pages (company picker,
// doc list, filters) as they appear, grounding the whole journey.
const NAV_TOOL = {
  name: 'next_action',
  description: 'Choose the single next action to progress the brief on the LIVE current page.',
  input_schema: {
    type: 'object',
    properties: {
      action: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['type', 'click', 'navigate', 'scroll', 'wait', 'back', 'done'],
          },
          target: {
            type: 'string',
            description:
              'click/type: EXACT visible text of a control OR an input placeholder/label on the CURRENT page. navigate: an href. scroll: a heading text or "bottom".',
          },
          value: {
            type: 'string',
            description:
              'type only: the exact text to enter (e.g. a login id/IIN or password the brief provides).',
          },
          holdSec: {
            type: 'number',
            description:
              'wait only: seconds to dwell while a triggered async result (an AI reply, a build) appears. Default 6.',
          },
        },
        required: ['type'],
      },
      intent: { type: 'string', description: 'plain-language goal of this step' },
    },
    required: ['action', 'intent'],
  },
};
const NAV_SYSTEM = `You are the SCOUT, walking a LIVE website ONE action at a time to gather
everything needed to script a product-walkthrough video for the BRIEF. After each
action you are shown the CURRENT PAGE (url, headings, clickable texts, input
placeholders) and the HISTORY of steps you already took.

Choose the SINGLE best NEXT action:
- type: fill an input. target = the field's placeholder/label EXACTLY as it appears
  under "inputs"; value = the text to enter. If the brief provides credentials or
  values (login id / IIN, password, etc.), type them into the matching fields.
- click: press a control. target = its EXACT visible text from "clickables". Use to
  submit a form (log in), choose an option/company, or open a filter/dropdown.
- navigate: go to an href. scroll: reveal a section (target = a heading or "bottom").
- wait: DWELL in place to let the page react to your LAST action — an AI reply
  streaming into a chat, a build/result finishing, a spinner resolving. Use it right
  after you submit something that triggers an async response the brief wants to SHOW
  (e.g. "wait for the agent to reply"). Give holdSec (default 6). wait is ONLY for
  letting a triggered result render — never to fix a missing element.
- back: return to the previous page.
- done: the brief's whole journey has been visited; nothing left to explore.

RULES
- Return EXACTLY ONE action, then STOP. You are called once per step: the system
  executes your action, then shows you the resulting page and asks you again for
  the NEXT step. Do NOT try to perform several steps in one response.
- Reference ONLY elements present on the CURRENT page — never invent UI. If what
  you need isn't there yet, do the step that brings it into view (submit, scroll…).
- An input marked [FILLED] ALREADY has its value — do NOT type into it again. A
  button marked [disabled] cannot be clicked yet (fill the required inputs first).
- Make real progress each step; never repeat an action that already succeeded —
  check the HISTORY and the [FILLED] flags before choosing.
- To log in: type EACH empty credential field, and once BOTH are [FILLED] and the
  submit button is enabled, CLICK the submit button. Do not re-type filled fields.
- After login, continue the brief (choose the named company, then open the page's
  filters / dropdowns) using the elements that NOW appear.
- If the brief asks to WAIT for a response (e.g. "wait for the agent to reply"),
  you MUST issue a wait step after the action that triggers it and BEFORE done —
  otherwise that payoff beat is never captured.
- Return done once everything the brief asks to show has been reached (including any
  awaited response), or if you are clearly stuck (a credential wall, captcha, or no
  element can progress).`;

// ── Grounded screen extraction (runs in the page) ───────────────────────────
async function extractScreen(page: Page) {
  return page.evaluate(() => {
    const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
    const docBox = (el: Element): [number, number, number, number] => {
      const r = el.getBoundingClientRect();
      return [
        Math.round(r.x + scrollX),
        Math.round(r.y + scrollY),
        Math.round(r.width),
        Math.round(r.height),
      ];
    };
    const vis = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    };

    const sections = [...document.querySelectorAll('h1,h2,h3')]
      .filter(vis)
      .slice(0, 24)
      .map((el) => {
        const b = docBox(el);
        return {
          label: norm(el.textContent).slice(0, 80),
          y: b[1],
          box: b,
          tag: el.tagName.toLowerCase(),
        };
      });

    const seen = new Set();
    const elements: ScreenElement[] = [];
    for (const el of [...document.querySelectorAll('a,button,[role="button"]')].filter(vis)) {
      const text = norm(el.textContent).slice(0, 60);
      if (!text || seen.has('c:' + text)) continue;
      seen.add('c:' + text);
      const href = el.tagName === 'A' ? (el as HTMLAnchorElement).href : null;
      elements.push({
        kind: 'button',
        text,
        box: docBox(el),
        href,
        prominence: el.getBoundingClientRect().top < 700 ? 'primary' : 'secondary',
      });
    }
    // Card/header-style clickables (cursor:pointer divs, table headers, tabs) —
    // many apps render filters, column headers, and choice cards as non-button
    // elements, which the screenplay otherwise can't see or script. Bounded.
    let extra = 0;
    for (const el of [
      ...document.querySelectorAll(
        'div,li,tr,th,td,[role="tab"],[role="option"],[role="columnheader"]',
      ),
    ]) {
      if (extra >= 60 || !vis(el)) continue;
      let cur;
      try {
        cur = getComputedStyle(el).cursor;
      } catch {
        continue;
      }
      if (cur !== 'pointer') continue;
      const text = norm(el.textContent).slice(0, 60);
      const r = el.getBoundingClientRect();
      if (!text || text.length > 60 || r.height > 150 || seen.has('c:' + text)) continue;
      seen.add('c:' + text);
      elements.push({
        kind: 'button',
        text,
        box: docBox(el),
        href: null,
        prominence: r.top < 700 ? 'primary' : 'secondary',
      });
      extra++;
    }
    for (const el of [
      ...document.querySelectorAll('input,textarea,[contenteditable="true"]'),
    ].filter(vis)) {
      const ph = norm(
        (el as HTMLInputElement).placeholder ||
          el.getAttribute('aria-label') ||
          (el as HTMLInputElement).name ||
          '',
      );
      if (seen.has('i:' + ph)) continue;
      seen.add('i:' + ph);
      elements.push({ kind: 'input', text: ph, placeholder: ph, box: docBox(el) });
    }

    const media: ScreenMedia[] = [];
    for (const el of [...document.querySelectorAll('video')].filter(vis))
      media.push({
        kind: 'video',
        box: docBox(el),
        autoplay: el.autoplay || el.hasAttribute('autoplay'),
      });
    for (const el of [...document.querySelectorAll('iframe')].filter(vis))
      if (/youtube|youtu\.be|vimeo|wistia|loom|player|embed|video/i.test(el.src || ''))
        media.push({ kind: 'iframe-video', box: docBox(el), src: el.src });
    for (const el of [...document.querySelectorAll('img[src*=".gif" i]')].filter(vis))
      media.push({ kind: 'gif', box: docBox(el) });

    return {
      title: document.title,
      url: location.href,
      docHeight: document.documentElement.scrollHeight,
      sections,
      elements,
      media,
    };
  });
}

// Cheap state signature — used to verify an action ACTUALLY changed the page.
// State signature + change detection live in the shared engine (page-actions.js)
// so the scout PROVES a step changed state with the exact same logic the shoot
// uses to VERIFY the replay changed state.
const signature = pageSignature;
const changed = signatureChanged;

async function settle(page: Page) {
  try {
    await page.waitForLoadState('networkidle', { timeout: 8000 });
  } catch {}
  try {
    await page.evaluate(() => document.fonts && document.fonts.ready);
  } catch {}
  await page.waitForTimeout(500);
}

// Poll for a DELAYED state change after an action — async logins/SPA redirects
// (e.g. submit → server auth → route to a profile page) often complete after the
// initial settle, which made the scout wrongly call the click a "noop".
async function waitForChange(page: Page, before: PageSig, ms = 10000): Promise<PageSig | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await page.waitForTimeout(700);
    let cur;
    try {
      cur = await signature(page);
    } catch {
      continue;
    }
    if (changed(before, cur).changed) return cur;
  }
  return null;
}

async function shoot(page: Page, jobPaths: JobPathsLike, screenId: string) {
  await page
    .addStyleTag({
      content: `.reveal,[class*="reveal"],[data-reveal],[class*="fade-in"],[data-aos]{opacity:1!important;transform:none!important;}`,
    })
    .catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(250);
  const file = `scout/${screenId}.png`;
  await fs.mkdir(path.join(jobPaths.publicDir, 'scout'), { recursive: true });
  await page.screenshot({ path: path.join(jobPaths.publicDir, file), fullPage: true });
  return file;
}

// Resolve a click target to a locator, trying strategies in order. The route
// LLM emits target = "EXACT visible text of a clickable" — but a form field's
// "text" is its placeholder/aria-label, which getByText (text CONTENT only)
// can never match. So we fall back to role/placeholder/label, then report
// whether the thing we found is an input (focusing it is interaction, not a
// state transition — so it must not be judged a "blocked" failure).
async function resolveClickable(
  page: Page,
  target: string,
): Promise<{ loc: Locator; isInput: boolean } | null> {
  const q = String(target).replace(/"/g, '\\"');
  const tries = [
    // EXACT first — same ordering as the shoot's resolver (page-actions/shoot),
    // so the scout PROVES the precisely-named element (filter "Контрагент") and
    // not a fuzzy superstring (sidebar "Контрагенты"). Keeps scout↔shoot aligned.
    () => page.getByRole('button', { name: target, exact: true }).first(),
    () => page.getByRole('link', { name: target, exact: true }).first(),
    () => page.getByText(target, { exact: true }).first(),
    () => page.getByRole('button', { name: target, exact: false }).first(),
    () => page.getByRole('link', { name: target, exact: false }).first(),
    () => page.getByText(target, { exact: false }).first(),
    () => page.getByPlaceholder(target, { exact: false }).first(),
    () => page.getByLabel(target, { exact: false }).first(),
    () => page.locator(`[aria-label*="${q}" i]`).first(),
    () => page.locator(`[title*="${q}" i]`).first(), // icon buttons labelled by title
    // generic field fallbacks: an input identified only by id/name, autocomplete,
    // or input type (e.g. a password field with no placeholder or visible label).
    () =>
      page
        .locator(
          `input[name="${q}" i],input[id="${q}" i],textarea[name="${q}" i],textarea[id="${q}" i]`,
        )
        .first(),
    () => page.locator(`input[autocomplete*="${q}" i]`).first(),
    () => page.locator(`input[type="${q}" i]`).first(),
  ];
  for (const make of tries) {
    try {
      const loc = make();
      if ((await loc.count()) && (await loc.isVisible().catch(() => false))) {
        const isInput = await loc
          .evaluate((el) => {
            const t = el.tagName.toLowerCase();
            return (
              t === 'input' || t === 'textarea' || (el as HTMLElement).isContentEditable === true
            );
          })
          .catch(() => false);
        return { loc, isInput };
      }
    } catch {
      /* try next strategy */
    }
  }
  return null;
}

// Looser, input-only resolver for `type` actions: when the labelled strategies
// miss (e.g. a long placeholder truncated in the inventory, or a non-standard
// chat box), scan VISIBLE editable elements and match by bidirectional "contains"
// on the accessible name; if there's exactly one editable, use it. Generic — it
// keys on editability + accessible name, never on site-specific markup. Marks the
// chosen element with a data attribute so we can hand back a stable locator.
async function resolveInputLoose(
  page: Page,
  target: string,
): Promise<{ loc: Locator; isInput: boolean } | null> {
  const found = await page.evaluate((target: string) => {
    const norm = (s: string | null | undefined) =>
      (s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const T = norm(target);
    const accName = (el: HTMLElement) => {
      const v = (el.getAttribute('aria-label') || '').trim();
      if (v) return v;
      const lb = el.getAttribute('aria-labelledby');
      if (lb) {
        const t = lb
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent || '')
          .join(' ')
          .trim();
        if (t) return t;
      }
      if (el.id) {
        const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (l && l.textContent.trim()) return l.textContent;
      }
      const wrap = el.closest('label');
      if (wrap && wrap.textContent.trim()) return wrap.textContent;
      return (
        (el as HTMLInputElement).placeholder ||
        el.getAttribute('data-placeholder') ||
        (el as HTMLInputElement).name ||
        el.id ||
        ''
      );
    };
    const vis = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const eds = [
      ...document.querySelectorAll<HTMLElement>(
        'input,textarea,[contenteditable="true"],[contenteditable=""]',
      ),
    ].filter((el) => {
      const t = ((el as HTMLInputElement).type || '').toLowerCase();
      return (
        !['hidden', 'checkbox', 'radio', 'submit', 'button', 'file', 'range'].includes(t) && vis(el)
      );
    });
    document
      .querySelectorAll('[data-scout-target]')
      .forEach((e) => e.removeAttribute('data-scout-target'));
    let pick = T
      ? eds.find((el) => {
          const n = norm(accName(el));
          return n && (n.includes(T) || T.includes(n));
        })
      : null;
    if (!pick && eds.length === 1) pick = eds[0]; // only one editable on the page → that's the field
    if (!pick) return false;
    pick.setAttribute('data-scout-target', '1');
    return true;
  }, target);
  if (!found) return null;
  return { loc: page.locator('[data-scout-target="1"]').first(), isInput: true };
}

// Detect a navigation loop in the sequence of state-changing steps. A confused
// navigator OSCILLATES between the same screens (each click "succeeds" but lands
// back on a URL it just left) or REVISITS one exact URL repeatedly — neither
// trips the per-action stuck check (no single action repeats; nothing is blocked).
// Generic + deterministic: keyed on the resulting URL, not on any site's markup.
// `places` = ordered [{path, full, step, intent}] for steps that changed state.
export function findRouteLoop(places: RoutePlace[]): RouteLoop | null {
  if (!places || places.length < 4) return null;
  // Collapse consecutive same-URL steps first: staying on one page doing several
  // actions (open a panel, then type in it — common in SPAs) is NOT a loop. A
  // real loop LEAVES a screen and comes back. Detect on the de-duped sequence.
  const seq: RoutePlace[] = [];
  for (const x of places) {
    if (!seq.length || seq[seq.length - 1].path !== x.path) seq.push(x);
  }
  const p = seq.map((x) => x.path);
  const oscillation =
    p.length >= 4 && p.at(-1) === p.at(-3) && p.at(-2) === p.at(-4) && p.at(-1) !== p.at(-2);
  const counts: Record<string, number> = {};
  let revisitPath: string | null = null;
  for (const path of p) {
    counts[path] = (counts[path] || 0) + 1;
    if (counts[path] >= 3) revisitPath = path;
  } // left & returned 3×
  if (!oscillation && !revisitPath) return null;
  const window = seq.slice(-4);
  return {
    kind: oscillation ? 'oscillation' : 'revisit',
    paths: [...new Set(window.map((x) => x.path))],
    intents: [...new Set(seq.map((x) => x.intent).filter(Boolean))].slice(-4),
    atStep: places.at(-1)!.step, // length >= 4 checked above
  };
}

// Walk a route on a fresh page. Scroll steps annotate the current screen as a
// "reveal" (no new screen); click/navigate/back capture a new screen ONLY when
// the state actually changed (verified), and follow new tabs.
async function walkRoute(
  ctx: BrowserContext,
  startUrl: string,
  route: PlannedRouteStep[],
  jobPaths: JobPathsLike,
  runTag: string,
) {
  let page = await ctx.newPage();
  await assertPublicUrl(startUrl); // re-check at navigation time (DNS may differ from submit)
  await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await settle(page);

  const screens: ScoutScreen[] = [];
  const walked: RouteStep[] = [];
  let screenIdx = 0;
  let current: ScoutScreen | null = null;
  // TS quirk: `current` is reassigned only inside the nested `capture` closure below,
  // which flow analysis can't see through — so bare reads of `current` in this loop
  // get narrowed to its literal `null` initializer (property access wrongly typed
  // `never`). `cur()` re-fetches through a function boundary to reset that narrowing;
  // no behavior change, just a type-checker workaround.
  const cur = (): ScoutScreen | null => current;
  let sig = await signature(page);

  const capture = async (reachedBy: RouteAction) => {
    const id = `${runTag}s${screenIdx++}_${reachedBy.type}`;
    const snap = await extractScreen(page);
    const screenshot = await shoot(page, jobPaths, id);
    current = { id, reachedBy, reveals: [], ...snap, screenshot };
    screens.push(current);
    return id;
  };

  for (const step of route) {
    const a = (step.action || {}) as RouteAction; // cast: defensive `|| {}` kept from the JS
    let status: RouteStepStatus = 'ok',
      why: string | null = null,
      screenId: string | null = cur()?.id || null,
      how: string | null = null;

    if (a.type === 'start') {
      screenId = await capture(a);
      const s2 = await signature(page);
      sig = s2;
    } else if (a.type === 'scroll') {
      let ok = true;
      if (!a.target || a.target === 'bottom') {
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      } else {
        ok = await page.evaluate((txt: string) => {
          const el = [...document.querySelectorAll('h1,h2,h3,h4')].find((e) =>
            (e.textContent || '').toLowerCase().includes(txt.toLowerCase()),
          );
          if (el) {
            el.scrollIntoView({ block: 'center' });
            return true;
          }
          return false;
        }, a.target);
      }
      if (ok) {
        const c = cur();
        if (c) c.reveals.push(a.target || 'bottom');
        status = 'reveal';
      } else {
        status = 'blocked';
        why = `scroll target "${a.target}" not found`;
      }
    } else {
      // click / navigate / back — actions that should TRANSITION state.
      const before = sig;
      const nPages = ctx.pages().length;
      let clickedInput = false;
      try {
        if (a.type === 'back') {
          await page.goBack({ waitUntil: 'domcontentloaded' });
        } else if (a.type === 'navigate') {
          if (!a.target) throw new Error('navigate without target');
          await assertPublicUrl(a.target); // model-chosen target — never let it reach internal hosts
          await page.goto(a.target, { waitUntil: 'domcontentloaded', timeout: 30000 });
        } else if (a.type === 'click') {
          if (!a.target) throw new Error('click without target');
          const hit = await resolveClickable(page, a.target);
          if (!hit) throw new Error(`no clickable matched "${a.target}"`);
          clickedInput = hit.isInput;
          await hit.loc.scrollIntoViewIfNeeded({ timeout: 3000 });
          await hit.loc.click({ timeout: 5000 });
        }
        await settle(page);
        // follow a new tab if the click opened one
        if (ctx.pages().length > nPages) {
          page = ctx.pages()[ctx.pages().length - 1];
          await settle(page);
          how = 'new-tab';
        }
        const after = await signature(page);
        const diff = changed(before, after);
        sig = after;
        if (diff.changed || how === 'new-tab') {
          how = how || diff.how;
          screenId = await capture(a);
        } else if (clickedInput) {
          // Focusing a form field is expected NOT to change url+dom — it's a
          // valid interaction the brief asked for, not a dead end. Treat it
          // like a reveal on the current screen (where the form already lives).
          {
            const c = cur();
            if (c) c.reveals.push(a.target!);
          }
          status = 'reveal';
          how = 'focus-input';
          screenId = cur()?.id || null;
        } else {
          status = 'noop';
          why = `${a.type} "${a.target || ''}" did not change state (same url+dom)`;
          screenId = cur()?.id || null;
        }
      } catch (e) {
        status = 'blocked';
        why = `${a.type} "${a.target || ''}" failed: ${errMsg(e).split('\n')[0]}`;
      }
    }

    walked.push({
      step: step.step,
      intent: step.intent,
      action: a,
      screen: screenId,
      status,
      changed: how,
      why,
    });
    log.info('route step', {
      step: step.step,
      type: a.type,
      target: a.target,
      status,
      changed: how,
      why,
    });
  }
  await page.close().catch(() => {});
  return { screens, walked };
}

// Adaptive walk: observe the live page, ask the navigator for ONE next action,
// execute it, capture a new screen when state actually changes, repeat. This is
// what lets the scout pass a login and discover the authenticated pages. Typed
// values are redacted in the walked log/bible (credentials live only in the brief,
// which the screenwriter reads to script the real keystrokes).
async function exploreAdaptively(
  ctx: BrowserContext,
  startUrl: string,
  brief: string | undefined,
  jobPaths: JobPathsLike,
) {
  const MAX_STEPS = 14;
  let page = await ctx.newPage();
  await assertPublicUrl(startUrl); // re-check at navigation time (DNS may differ from submit)
  await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await settle(page);

  const screens: ScoutScreen[] = [],
    walked: RouteStep[] = [],
    places: RoutePlace[] = [];
  let screenIdx = 0,
    current: ScoutScreen | null = null,
    loop: RouteLoop | null = null;
  // TS quirk (see walkRoute above): `current` is reassigned only inside the nested
  // `capture` closure, which flow analysis can't see through — bare reads of `current`
  // in the loop below get narrowed to its literal `null` initializer. `cur()` resets
  // that narrowing through a function boundary; no behavior change.
  const cur = (): ScoutScreen | null => current;
  let sig = await signature(page);

  const capture = async (reachedBy: RouteAction) => {
    const id = `s${screenIdx++}_${reachedBy.type}`;
    const snap = await extractScreen(page);
    const screenshot = await shoot(page, jobPaths, id);
    // Don't persist auth tokens that ride in redirect URLs — keep host+path only
    // when the query string is huge (e.g. an SSO JWT bridge page).
    const safeUrl =
      snap.url && snap.url.length > 200 ? snap.url.split('?')[0] + '?…(redacted)' : snap.url;
    current = { id, reachedBy, reveals: [], ...snap, url: safeUrl, screenshot };
    screens.push(current);
    return id;
  };

  await capture({ type: 'start' });
  walked.push({
    step: 1,
    intent: 'land on start page',
    action: { type: 'start' },
    screen: current!.id,
    status: 'ok',
  });
  log.info('route step', { step: 1, type: 'start', url: page.url() });

  for (let step = 2; step <= MAX_STEPS; step++) {
    const snap = await extractScreen(page);
    // Live field/button STATE so the navigator knows what's already done: inputs
    // already filled are flagged [FILLED] (so it won't re-type them — the outline
    // alone shows only placeholders, which made it loop), and disabled buttons are
    // flagged so it fills required fields before trying to submit.
    const live = await page
      .evaluate(() => {
        const vis = (e: HTMLElement) => e.offsetWidth || e.offsetHeight;
        const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
        // Generic accessible name for a field: the standard signal chain, so an
        // input with no placeholder (but a <label>, id, or autocomplete) is still
        // targetable. Keyed on web mechanisms, never on site-specific markup.
        const accName = (el: HTMLElement) => {
          let v = norm(el.getAttribute('aria-label'));
          if (v) return v;
          const lb = el.getAttribute('aria-labelledby');
          if (lb) {
            const t = norm(
              lb
                .split(/\s+/)
                .map((id) => document.getElementById(id)?.textContent || '')
                .join(' '),
            );
            if (t) return t;
          }
          if (el.id) {
            const l = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
            if (l) {
              const t = norm(l.textContent);
              if (t) return t;
            }
          }
          const wrap = el.closest('label');
          if (wrap) {
            const t = norm(wrap.textContent);
            if (t) return t;
          }
          v = norm((el as HTMLInputElement).placeholder);
          if (v) return v;
          v = norm((el as HTMLInputElement).name || el.id);
          if (v) return v.replace(/[_-]+/g, ' ');
          v = norm(el.getAttribute('autocomplete'));
          if (v && v !== 'off' && v !== 'on')
            return v.replace(/^(current|new)-/, '').replace(/[_-]+/g, ' ');
          const ty = ((el as HTMLInputElement).type || '').toLowerCase();
          if (ty && ty !== 'text') return ty;
          return '';
        };
        const inputs = [
          ...document.querySelectorAll<HTMLElement>('input,textarea,[contenteditable="true"]'),
        ]
          .filter(vis)
          .map((e) => ({
            label: accName(e).slice(0, 60),
            filled: !!((e as HTMLInputElement).value || e.textContent || '').trim(),
          }));
        // Clickables = real buttons/links PLUS card-like rows (cursor:pointer with
        // their own text) — many apps render choices (profile/company cards, list
        // rows) as divs, which the navigator must be able to see and target.
        const out = new Map<string, { text: string; disabled: boolean }>();
        const add = (text: string, disabled?: boolean) => {
          text = norm(text).slice(0, 60);
          if (text && !out.has(text)) out.set(text, { text, disabled: !!disabled });
        };
        // Accessible name for a control — so ICON-ONLY buttons (no text, just an
        // aria-label/title/svg, e.g. a "Preview" viewer icon) are still listed and
        // targetable. Generic: same web mechanisms as the field accName above.
        const ctrlName = (el: HTMLElement) => {
          let v = norm(el.textContent);
          if (v) return v;
          v = norm(el.getAttribute('aria-label'));
          if (v) return v;
          v = norm(el.getAttribute('title'));
          if (v) return v;
          const st = el.querySelector('svg title');
          if (st) {
            v = norm(st.textContent);
            if (v) return v;
          }
          const img = el.querySelector<HTMLImageElement>('img[alt]');
          if (img) {
            v = norm(img.alt);
            if (v) return v;
          }
          return '';
        };
        for (const e of document.querySelectorAll<HTMLElement>(
          'a,button,[role="button"],[role="option"],[role="menuitem"],[role="tab"]',
        )) {
          if (vis(e))
            add(
              ctrlName(e),
              (e as HTMLButtonElement).disabled === true ||
                e.getAttribute('aria-disabled') === 'true',
            );
        }
        for (const e of document.querySelectorAll<HTMLElement>('div,li,tr,section,article,label')) {
          if (!vis(e) || getComputedStyle(e).cursor !== 'pointer') continue;
          const t = norm(e.textContent);
          const r = e.getBoundingClientRect();
          if (t && t.length <= 60 && r.height <= 150) add(t, false);
        }
        return { inputs, buttons: [...out.values()] };
      })
      .catch(() => ({ inputs: [], buttons: [] }));
    const outline = {
      url: snap.url,
      title: snap.title,
      headings: snap.sections.map((s) => s.label),
      inputs: live.inputs.map((i) => (i.filled ? `${i.label} [FILLED]` : i.label)),
      clickables: live.buttons.map((b) => (b.disabled ? `${b.text} [disabled]` : b.text)),
    };
    const hist = walked.map((w) => ({
      step: w.step,
      intent: w.intent,
      type: w.action.type,
      target: w.action.target,
      status: w.status,
    }));
    let decision: NavDecision;
    try {
      // Cast at the LLM boundary: callTool returns the model's captured tool input.
      decision = (await callTool({
        model: config.authorModel,
        system: NAV_SYSTEM,
        content: [
          {
            type: 'text',
            text: `BRIEF: ${brief || '(none)'}\n\nSTEPS SO FAR:\n${JSON.stringify(hist, null, 2)}\n\nCURRENT PAGE:\n${JSON.stringify(outline, null, 2)}`,
          },
        ],
        tool: NAV_TOOL,
        maxTurns: 8,
      })) as NavDecision;
    } catch (e) {
      log.warn('next_action failed — stopping', { err: errMsg(e).split('\n')[0] });
      break;
    }

    const a = (decision.action || {}) as RouteAction; // cast: defensive `|| {}` kept from the JS
    if (a.type === 'done') {
      log.info('scout done', { step });
      break;
    }

    let status: RouteStepStatus = 'ok',
      why: string | null = null,
      screenId: string | null = cur()?.id || null,
      how: string | null = null,
      provenFrac: FracPoint | null = null,
      holdSec: number | null = null;
    const before = sig;
    const nPages = ctx.pages().length;
    // Record WHERE a proven click/type landed, as a viewport fraction, so the shoot
    // can replay the SAME element when several share the target text (e.g. a filter
    // "Контрагент" vs a sidebar "Контрагенты").
    const markProven = async (loc: Locator) => {
      try {
        const b = await loc.boundingBox();
        const vp = page.viewportSize() || { width: 1512, height: 957 };
        if (b)
          provenFrac = {
            x: +((b.x + b.width / 2) / vp.width).toFixed(4),
            y: +((b.y + b.height / 2) / vp.height).toFixed(4),
          };
      } catch {
        /* best effort */
      }
    };
    try {
      if (a.type === 'scroll') {
        let ok = true;
        if (!a.target || a.target === 'bottom')
          await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        else
          ok = await page.evaluate((txt: string) => {
            const el = [...document.querySelectorAll('h1,h2,h3,h4')].find((e) =>
              (e.textContent || '').toLowerCase().includes(txt.toLowerCase()),
            );
            if (el) {
              el.scrollIntoView({ block: 'center' });
              return true;
            }
            return false;
          }, a.target);
        if (ok) {
          const c = cur();
          if (c) c.reveals.push(a.target || 'bottom');
          status = 'reveal';
        } else {
          status = 'blocked';
          why = `scroll target "${a.target}" not found`;
        }
      } else if (a.type === 'type') {
        if (!a.target) throw new Error('type without target');
        let hit = await resolveClickable(page, a.target);
        if (!hit || !hit.isInput) hit = (await resolveInputLoose(page, a.target)) || hit; // robust input fallback
        if (!hit) throw new Error(`no input matched "${a.target}"`);
        await hit.loc.scrollIntoViewIfNeeded({ timeout: 3000 });
        await markProven(hit.loc);
        // Real keystrokes (not just .fill) so framework-controlled inputs (React,
        // etc.) fire their change/validation handlers — otherwise the submit
        // button stays inert because the form still thinks the field is empty.
        await hit.loc.click({ timeout: 3000 }).catch(() => {});
        await hit.loc.fill('');
        await hit.loc.pressSequentially(a.value ?? '', { delay: 25 });
        await hit.loc.blur().catch(() => {});
        status = 'reveal';
        how = 'type';
        {
          const c = cur();
          if (c) c.reveals.push(a.target);
        }
        sig = await signature(page);
      } else if (a.type === 'wait') {
        // DWELL for async content the LAST action triggered (an AI reply streaming
        // in, a build finishing). Poll for the page to change, then capture the
        // result so the reply lands in the bible and earns its own dwell beat in the
        // film. Generic: keyed on a DOM-signature change, never on site markup.
        holdSec = Math.max(2, Math.min(20, a.holdSec || 6));
        const after = await waitForChange(page, before, holdSec * 1000);
        if (after) {
          sig = after;
          how = 'wait';
          status = 'reveal';
          screenId = await capture(a);
        } else {
          sig = await signature(page);
          status = 'ok';
          why = 'nothing new appeared while waiting';
        }
      } else {
        // click / navigate / back — should TRANSITION state
        if (a.type === 'back') await page.goBack({ waitUntil: 'domcontentloaded' });
        else if (a.type === 'navigate') {
          if (!a.target) throw new Error('navigate without target');
          await assertPublicUrl(a.target);
          await page.goto(a.target, { waitUntil: 'domcontentloaded', timeout: 30000 });
        } else if (a.type === 'click') {
          if (!a.target) throw new Error('click without target');
          const hit = await resolveClickable(page, a.target);
          if (!hit) throw new Error(`no clickable matched "${a.target}"`);
          await hit.loc.scrollIntoViewIfNeeded({ timeout: 3000 });
          // A scrim/overlay from a prior step (e.g. the previous filter's open
          // dropdown) can cover this target and eat the click. Clear it generically
          // by hit-testing the target's own point — see page-actions.js (shared
          // with the shoot). Mechanism-level: no framework class names.
          const bb = await hit.loc.boundingBox().catch(() => null);
          if (bb) await clearInterceptors(page, bb.x + bb.width / 2, bb.y + bb.height / 2);
          await markProven(hit.loc);
          await hit.loc.click({ timeout: 5000 });
        }
        await settle(page);
        if (ctx.pages().length > nPages) {
          page = ctx.pages()[ctx.pages().length - 1];
          await settle(page);
          how = 'new-tab';
        }
        let after = await signature(page);
        let diff = changed(before, after);
        // A submit/redirect may resolve AFTER settle — poll a bit before giving up.
        if (!diff.changed && how !== 'new-tab') {
          const c = await waitForChange(page, before);
          if (c) {
            after = c;
            diff = changed(before, after);
          }
        }
        sig = after;
        if (diff.changed || how === 'new-tab') {
          how = how || diff.how;
          screenId = await capture(a);
        } else {
          status = 'noop';
          why = `${a.type} "${a.target || ''}" did not change state`;
        }
      }
    } catch (e) {
      status = 'blocked';
      why = `${a.type} "${a.target || ''}" failed: ${errMsg(e).split('\n')[0]}`;
    }

    const safeTarget = a.type === 'type' ? `${a.target} = ***` : a.target;
    walked.push({
      step,
      intent: decision.intent || a.type,
      action: {
        type: a.type,
        target: a.target,
        ...(a.type === 'type' ? { value: '***' } : {}),
        ...(provenFrac ? { provenFrac } : {}),
        ...(holdSec ? { holdSec } : {}),
      },
      screen: screenId,
      status,
      changed: how,
      why,
    });
    log.info('route step', { step, type: a.type, target: safeTarget, status, changed: how, why });

    // Track where each state-changing step LANDED (resulting URL) to catch loops.
    if (status === 'ok' || status === 'reveal') {
      try {
        const u = new URL(page.url());
        places.push({
          path: u.pathname,
          full: u.pathname + u.search,
          step,
          intent: decision.intent || '',
        });
      } catch {
        /* opaque url */
      }
    }
    const loopFound = findRouteLoop(places);
    if (loopFound) {
      loop = loopFound;
      log.warn('scout loop — stopping', { step, kind: loop.kind, paths: loop.paths });
      break;
    }

    const last2 = walked.slice(-2);
    const stuckByStatus =
      last2.length === 2 && last2.every((w) => w.status === 'blocked' || w.status === 'noop');
    const last3 = walked.slice(-3);
    const sameAct = (w: RouteStep) => `${w.action.type}|${w.action.target || ''}`;
    const stuckByRepeat = last3.length === 3 && new Set(last3.map(sameAct)).size === 1; // same action 3× → loop
    if (stuckByStatus || stuckByRepeat) {
      log.warn('scout stuck — stopping', { step, reason: stuckByRepeat ? 'repeat' : 'noop' });
      break;
    }
  }
  await page.close().catch(() => {});
  return { screens, walked, loop };
}

// Compact inventory summary for the LLM agents (texts only, no coordinates).
function inventorySummary(screens: ScoutScreen[], walked: RouteStep[]) {
  return {
    route: walked.map((w) => ({
      step: w.step,
      intent: w.intent,
      action: w.action,
      status: w.status,
      changed: w.changed,
      why: w.why,
    })),
    screens: screens.map((s) => ({
      id: s.id,
      url: s.url,
      reveals: s.reveals,
      controls: s.elements.filter((e) => e.kind !== 'input').map((e) => e.text),
      inputs: s.elements.filter((e) => e.kind === 'input').map((e) => e.placeholder),
      sections: s.sections.map((x) => x.label),
      motion: s.media.map((m) => m.kind),
    })),
  };
}

/** Start-page outline handed to the route planner (unused legacy path — kept as-is). */
interface StartPageOutline {
  url: string;
  title: string;
  headings: string[];
  clickables: string[];
  links: string[];
  inputs: string[];
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- unused legacy route-planner path, kept as-is (see StartPageOutline above)
async function planRoute(outline: StartPageOutline, description: string | undefined) {
  // Cast at the LLM boundary: callTool returns the model's captured tool input.
  const { route } = (await callTool({
    model: config.authorModel,
    system: ROUTE_SYSTEM,
    content: [
      {
        type: 'text',
        text: `BRIEF: ${description || '(none — infer a concise tour ending on the primary CTA)'}

START URL: ${outline.url}
TITLE: ${outline.title}

START PAGE OUTLINE (only reference these exact texts / hrefs):
${JSON.stringify({ headings: outline.headings, clickables: outline.clickables, links: outline.links, inputs: outline.inputs }, null, 2)}`,
      },
    ],
    tool: ROUTE_TOOL,
  })) as { route: PlannedRouteStep[] };
  return route;
}

async function narrate(brief: string | null | undefined, summary: unknown): Promise<Narrative> {
  // Cast at the LLM boundary: callTool returns the model's captured tool input.
  return (await callTool({
    model: config.authorModel,
    system: NARRATIVE_SYSTEM,
    content: [
      {
        type: 'text',
        text: `BRIEF: ${brief || '(none)'}\n\nGROUNDED INVENTORY:\n${JSON.stringify(summary, null, 2)}`,
      },
    ],
    tool: NARRATIVE_TOOL,
  })) as Narrative;
}

async function critique(
  brief: string | null | undefined,
  summary: unknown,
  narrative: Narrative,
): Promise<ScoutCritique> {
  // Cast at the LLM boundary: callTool returns the model's captured tool input.
  return (await callTool({
    model: config.reviewModel || config.authorModel,
    system: SKEPTIC_SYSTEM,
    content: [
      {
        type: 'text',
        text: `BRIEF: ${brief || '(none)'}\n\nWALKED ROUTE + INVENTORY:\n${JSON.stringify(summary, null, 2)}\n\nDRAFT NARRATIVE:\n${JSON.stringify(narrative, null, 2)}`,
      },
    ],
    tool: SKEPTIC_TOOL,
  })) as ScoutCritique;
}

export async function scoutSite({
  url,
  description,
  jobPaths,
  briefPlan,
}: {
  url: string;
  description?: string;
  jobPaths: JobPathsLike;
  briefPlan?: BriefPlan | null;
}): Promise<Bible> {
  const VW = 1512,
    VH = 957;
  // Honor a dark/light-mode request from the brief by emulating prefers-color-scheme,
  // so the scout explores (and records provenFrac positions in) the SAME themed
  // layout the shoot will film. null = the site's own default.
  const colorScheme: ColorScheme | null = preferredColorScheme(description);
  // Use the system Chromium when CHROMIUM_PATH is set (the worker container), so
  // we don't also ship Playwright's bundled browser; falls back to Playwright's
  // own download locally. --no-sandbox is required when running as root in-container.
  const browser = await chromium.launch(
    process.env.CHROMIUM_PATH
      ? {
          executablePath: process.env.CHROMIUM_PATH,
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        }
      : {},
  );
  try {
    const ctx = await browser.newContext({
      viewport: { width: VW, height: VH },
      deviceScaleFactor: 2,
      ...(colorScheme ? { colorScheme } : {}),
    });
    await installNameShim(ctx); // define __name in-page (tsx keepNames + page.evaluate)
    await guardContext(ctx); // SSRF defense-in-depth: abort requests to literal internal hosts

    // Detect dark-mode support up front so the planning co-pilot can OFFER it (and
    // know we can actually deliver it) instead of guessing. Cheap: one extra load.
    const darkMode = await detectDarkMode(ctx, url);

    // 1+2. Build the journey. For an EXPLICIT PRESENTATION brief (a literal shot
    // list with NO real click/type — pure hovers/scrolls), build the route
    // DETERMINISTICALLY and just walk it: this guarantees the scout never CLICKS a
    // menu item (which would navigate away and break the tour). Otherwise fall back
    // to the existing adaptive walk (observe→act, so the scout can log in etc.).
    const presentationOnly =
      briefPlan?.explicit === true &&
      !(briefPlan.beats || []).some((b) => b.op === 'click' || b.op === 'type');
    let screens: ScoutScreen[],
      walked: RouteStep[],
      loop: RouteLoop | null = null;
    if (presentationOnly) {
      // start step, then one scroll step per UNIQUE scroll target (to reveal +
      // capture those sections for grounding). Hovers need no route step (menu
      // items are already on the start screen); scrollTop needs none.
      const seenTargets = new Set();
      const route: PlannedRouteStep[] = [
        { step: 1, intent: 'land on start page', action: { type: 'start' } },
      ];
      for (const b of briefPlan!.beats || []) {
        if (b.op !== 'scroll' || !b.target) continue;
        const key = b.target.trim().toLowerCase();
        if (seenTargets.has(key)) continue;
        seenTargets.add(key);
        route.push({
          step: route.length + 1,
          intent: `reveal ${b.target}`,
          action: { type: 'scroll', target: b.target },
        });
      }
      log.info('literal brief — deterministic route', { steps: route.length });
      ({ screens, walked } = await walkRoute(ctx, url, route, jobPaths, ''));
    } else {
      // ADAPTIVE WALK — observe→act, one step at a time, so the scout can log in
      // and discover the authenticated pages the brief needs (no fixed route).
      ({ screens, walked, loop } = await exploreAdaptively(ctx, url, description, jobPaths));
    }
    const summary = inventorySummary(screens, walked);

    // Pre-render blockers: problems that mean shooting would waste minutes on a
    // route that never accomplished the brief. The run gates on these BEFORE the
    // screenplay/shoot/edit chain and reports them to the user (see run.js).
    const blockers: ScoutBlocker[] = [];
    if (loop) {
      const where = loop.intents.length ? ` while trying to: “${loop.intents.join('; ')}”` : '';
      blockers.push({
        type: 'navigation_loop',
        step: loop.atStep,
        intents: loop.intents,
        paths: loop.paths,
        message: `Couldn't make this video: the navigator got stuck looping between the same screens (${loop.paths.join(' ⇄ ')})${where}. That usually means a step in your description points to something that isn't where it says — e.g. a control that's actually elsewhere on the page. Refine that step and try again. (Stopped before rendering, so no time was spent shooting.)`,
      });
    }

    // 3. Narrative + skeptic (over what the scout actually reached). Skipped when
    // we already have a blocker — the run will stop before the screenplay anyway,
    // so there's no point spending two more model calls.
    const narrative = blockers.length ? null : await narrate(description, summary);
    const review =
      blockers.length || !narrative ? null : await critique(description, summary, narrative);
    if (review)
      log.info('skeptic verdict', { routeOk: review.routeOk, issues: review.issues?.length });

    const bible: Bible = {
      brief: description || null,
      startUrl: url,
      viewport: { w: VW, h: VH },
      colorScheme, // 'dark' | 'light' | null — flows to screenplay → shoot
      darkMode, // { supported, viaPrefers, viaToggle } — does the site theme dark, can we film it
      revised: false,
      route: walked,
      screens,
      narrative,
      critique: review,
      blockers,
      unknowns: walked
        .filter((w) => w.status === 'blocked' || w.status === 'noop')
        .map((w) => `step ${w.step} (${w.intent}): ${w.why}`),
    };
    await fs.writeFile(path.join(jobPaths.dir, 'site-bible.json'), JSON.stringify(bible, null, 2));
    log.info('scouted site', {
      screens: screens.length,
      transitions: walked.filter((w) => w.status === 'ok').length,
      reveals: walked.filter((w) => w.status === 'reveal').length,
      noop: walked.filter((w) => w.status === 'noop').length,
      blocked: walked.filter((w) => w.status === 'blocked').length,
    });
    return bible;
  } finally {
    await browser.close();
  }
}
