/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// (tsconfig's lib is ES2022-only; the DOM lib is needed for the code that runs
// INSIDE the browser via page.evaluate — document, window, getComputedStyle, etc.
// dom.iterable is needed on top so `[...document.querySelectorAll(...)]` spreads a
// NodeListOf<T> — plain "dom" alone doesn't give it a Symbol.iterator.)
//
// AGENTIC SHOOT (experimental, behind AGENTIC_SHOOT=1) — the observe→decide→act→
// verify loop AS the filming stage. Instead of scout→freeze-plan→blind-replay, ONE
// agent drives a single live browser session to completion WITH the camera rolling:
// each step it SEES the real page (screenshot + element outline), decides the next
// action against the GOAL, performs it with the real cursor, verifies the state
// actually advanced, and adapts — then edit.js decorates the proven footage.
//
// This is the loop a human (or Claude) runs by hand; it succeeds on flows the frozen
// pipeline derails on (login → pick account → act inside an app → switch language),
// because there is no stale plan to diverge from. See docs/why-the-shoot-derails.md.
//
// Output is takes.json-compatible (scenes[] with startSec/endSec/intent/state/effects)
// so the existing edit stage consumes it unchanged.
import { chromium, type Browser, type Page } from 'playwright';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { Controller } from '../controller/controller.js';
import { LinuxController } from '../controller/controller-linux.js';
import type { ShootControllerLike } from '../controller/types.js';
import { logger } from '../logger.js';
import { callTool, type PromptContentBlock } from './claude.js';
import { config } from '../config.js';
import {
  clearInterceptors,
  dismissConsentBanners,
  pageSignature,
  signatureChanged,
  waitForSignatureChange,
} from './page-actions.js';
import { assertPublicUrl, guardContext } from '../security/url-guard.js';
import { installNameShim } from './nameShim.js';
import type { makeJobDir } from './paths.js';
import type {
  Manifest,
  Take,
  SceneState,
  Effect,
  UnfilledMiss,
  PlanStopReason,
  ColorScheme,
} from '../types.js';

/** Working dir shape handed out by makeJobDir (paths.ts) — inferred, not re-declared. */
type JobPaths = Awaited<ReturnType<typeof makeJobDir>>;

const log = logger('shoot-agentic');
const CDP_PORT = 9222;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const withTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms: ${label}`)), ms)),
  ]);

// ── the per-step decision the agent makes from the LIVE page ──────────────────
const STEP_TOOL = {
  name: 'next_step',
  description:
    'Given the CURRENT screen (image + elements) and the GOAL, choose the single next action.',
  input_schema: {
    type: 'object',
    properties: {
      reasoning: {
        type: 'string',
        description: 'one sentence: what you see and why this is the next step toward the goal',
      },
      intent: {
        type: 'string',
        description:
          'short caption-worthy description of THIS step (e.g. "Switch language to English")',
      },
      action: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['click', 'type', 'scroll', 'wait', 'navigate', 'done'] },
          target: {
            type: 'string',
            description:
              'click: EXACT visible text/label of the control, OR a plain description of an icon-only control ("globe language icon, top bar"). type: the field placeholder/label. navigate: an href. scroll: a heading or "bottom".',
          },
          value: {
            type: 'string',
            description:
              'type only: the exact text to enter (a credential/IIN/password the goal provides).',
          },
          holdSec: {
            type: 'number',
            description: 'wait only: seconds to dwell for an async result. Default 4.',
          },
          expect: {
            type: 'string',
            description:
              'plain-language check for AFTER the action — what should be visibly true if it worked (e.g. "UI text is now in English", "the cabinet document list is shown"). Used to verify the step landed.',
          },
        },
        required: ['op'],
      },
    },
    required: ['reasoning', 'intent', 'action'],
  },
};
const STEP_SYSTEM = `You are FILMING a product-walkthrough video by driving a real browser ONE action at a
time toward a GOAL. After each action you are shown the RESULTING screen (a screenshot
plus the visible elements) and the history of steps taken. Choose the SINGLE best next
action to advance the goal.

You SEE the screenshot — use it. Icon-only controls (a globe/language switcher, a bell, a
gear) have no text; locate them visually and describe them plainly in target.

Rules:
- ONE action per call, then stop. The system performs it and shows you the new screen.
- Only act on what is actually visible NOW. If what you need isn't present, do the step
  that brings it about (submit, scroll, open a menu).
- To log in: type each empty credential field (values are in the goal), then click the
  enabled submit button. Don't re-type a field that already shows its value.
- After a click that opens a menu/dropdown, the next screen will show its options — then
  pick one. To switch language across several, reopen the switcher each time.
- Set action.expect to what should be visibly true if the step worked, so it can be
  verified (e.g. "page text is now English"). Be concrete.
- op:done as soon as the whole goal has been visibly achieved end-to-end. Count what the
  HISTORY already shows: if the goal is to demonstrate N states (e.g. 3 languages) and the
  history shows you have already reached them, you are DONE — do not do redundant extra
  switches. If genuinely stuck (credential wall, captcha, nothing advances), also return done.
- Never repeat an action that already succeeded; read the history and the current screen
  (the screenshot shows the CURRENT language/state — trust it over your assumptions).`;

/** Live element outline the agent reads each step (page.evaluate() DOM snapshot). */
interface Outline {
  url: string;
  title: string;
  inputs: string[];
  clickables: string[];
}

// Live element outline (mirrors the scout's, mechanism-level accessible names).
async function outline(page: Page): Promise<Outline> {
  return page
    .evaluate(() => {
      const vis = (e: HTMLElement) => !!(e.offsetWidth || e.offsetHeight);
      const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
      const accName = (el: HTMLInputElement | HTMLTextAreaElement): string => {
        let v = norm(el.getAttribute('aria-label'));
        if (v) return v;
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
        v = norm(el.placeholder);
        if (v) return v;
        v = norm(el.name || el.id);
        if (v) return v.replace(/[_-]+/g, ' ');
        const ty = (el.type || '').toLowerCase();
        if (ty && ty !== 'text') return ty;
        return '';
      };
      const inputs = [...document.querySelectorAll('input,textarea,[contenteditable="true"]')]
        .filter((e): e is HTMLInputElement | HTMLTextAreaElement => vis(e as HTMLElement))
        .map((e) => ({
          label: accName(e).slice(0, 60),
          filled: !!(e.value || e.textContent || '').trim(),
        }));
      const out = new Map<string, { text: string; disabled: boolean }>();
      const add = (t: string, disabled?: boolean) => {
        t = norm(t).slice(0, 60);
        if (t && !out.has(t)) out.set(t, { text: t, disabled: !!disabled });
      };
      const ctrlName = (el: Element): string => {
        let v = norm(el.textContent);
        if (v) return v;
        v = norm(el.getAttribute('aria-label'));
        if (v) return v;
        v = norm(el.getAttribute('title'));
        if (v) return v;
        return '';
      };
      for (const e of document.querySelectorAll(
        'a,button,[role="button"],[role="option"],[role="menuitem"],[role="tab"]',
      )) {
        if (vis(e as HTMLElement))
          add(
            ctrlName(e),
            (e as HTMLButtonElement).disabled === true ||
              e.getAttribute('aria-disabled') === 'true',
          );
      }
      for (const e of document.querySelectorAll('div,li,tr,section,article,label')) {
        if (!vis(e as HTMLElement) || getComputedStyle(e).cursor !== 'pointer') continue;
        const t = norm(e.textContent);
        const r = e.getBoundingClientRect();
        if (t && t.length <= 60 && r.height <= 150) add(t, false);
      }
      return {
        url: location.href.length > 200 ? location.href.split('?')[0] + '?…' : location.href,
        title: document.title,
        inputs: inputs.map((i) => (i.filled ? `${i.label} [FILLED]` : i.label)),
        clickables: [...out.values()]
          .map((b) => (b.disabled ? `${b.text} [disabled]` : b.text))
          .slice(0, 50),
      };
    })
    .catch(() => ({ url: page.url(), title: '', inputs: [], clickables: [] }));
}

/** A resolved control's live box, in viewport px (from a Playwright boundingBox() or
 * the planner/vision fraction box scaled up) — types.ts's BoxPx is a [x,y,w,h] tuple
 * used for the *stored* effect box; this is the working object shape used internally
 * while resolving/clicking. */
interface ViewportBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Cache of vision-located ICON boxes, keyed by a normalized target, so an icon we
// already found (the globe language switcher, reopened per language) is clicked at its
// KNOWN spot instead of paying a fresh non-deterministic vision call every time — the
// v1 run wasted minutes and flaked out re-asking vision for the same globe. Toolbar
// icons don't move, so the cached viewport box stays valid for the session.
const iconCache = new Map<Set<string>, ViewportBox>(); // key = Set of significant words → box
const words = (s: string | undefined | null): Set<string> =>
  new Set(
    String(s || '')
      .toLowerCase()
      .match(/[\p{L}]{4,}/gu) || [],
  );
// Fuzzy hit: a prior icon whose description SHARES a keyword with this target (the model
// rephrases "globe" every reopen — "globe language icon" vs "globe icon between bell and
// mute" — but both say "globe"). Skips generic filler so it doesn't over-match.
const FILLER = new Set([
  'icon',
  'button',
  'navigation',
  'toolbar',
  'symbol',
  'circular',
  'between',
  'right',
  'left',
  'corner',
  'click',
  'menu',
]);
function cachedIcon(target: string | undefined): ViewportBox | null {
  const w = [...words(target)].filter((x) => !FILLER.has(x));
  for (const [kw, box] of iconCache) {
    for (const x of w) if (kw.has(x)) return box;
  }
  return null;
}

/** locate tool result — LLM's answer to "where is this control in the screenshot". */
interface LocateToolResult {
  found?: boolean;
  box?: number[];
}

const LOCATE_TOOL = {
  name: 'locate',
  description: 'Report where the described control is in the screenshot.',
  input_schema: {
    type: 'object',
    properties: {
      found: { type: 'boolean' },
      box: {
        type: 'array',
        items: { type: 'number' },
        description: '[x,y,width,height] as fractions (0..1) of the image.',
      },
    },
    required: ['found'],
  },
};
async function visionBox(page: Page, target: string | undefined): Promise<ViewportBox | null> {
  try {
    const png = await page.screenshot({ timeout: 3000 });
    const vp = page.viewportSize() || { width: 1512, height: 957 };
    const r = await callTool<LocateToolResult>({
      model: config.reviewModel || config.authorModel,
      system:
        'Locate ONE control in this screenshot of a web page. Return a tight box around the clickable control. If not clearly visible, found=false.',
      content: [
        { type: 'text', text: `TARGET: ${JSON.stringify(target)} (may be an icon with no text).` },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
        },
      ],
      tool: LOCATE_TOOL,
    });
    if (!r?.found || !Array.isArray(r.box) || r.box.length < 4) return null;
    const [fx, fy, fw, fh] = r.box.map(Number);
    if (!(fw > 0 && fh > 0 && fx >= 0 && fy >= 0 && fx + fw <= 1.05 && fy + fh <= 1.05))
      return null;
    log.info('target located via vision', { target });
    return { x: fx * vp.width, y: fy * vp.height, width: fw * vp.width, height: fh * vp.height };
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    log.warn('vision locate failed', { target, err: err.message?.split('\n')[0] });
    return null;
  }
}

// Resolve a target to its live viewport box: text/role/placeholder tiers, then a cached
// icon box, then a VISION fallback for icon-only controls. Returns a box or null.
async function resolveBox(
  page: Page,
  target: string | undefined,
  kind: 'type' | 'click',
): Promise<ViewportBox | null> {
  if (!target) return null;
  const tiers = [];
  if (kind === 'type') {
    tiers.push(
      page.getByPlaceholder(target, { exact: false }),
      page.getByLabel(target, { exact: false }),
      page.locator(
        'input:not([type=hidden]):not([type=submit]):not([type=button]), textarea, [contenteditable="true"]',
      ),
    );
  } else {
    tiers.push(
      page.getByRole('menuitem', { name: target, exact: true }),
      page.getByRole('button', { name: target, exact: true }),
      page.getByRole('link', { name: target, exact: true }),
      page.getByText(target, { exact: true }),
      page.getByRole('button', { name: target }),
      page.getByText(target, { exact: false }),
    );
  }
  for (const loc of tiers) {
    try {
      const n = await loc.count();
      if (!n) continue;
      const el = loc.first();
      await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      const b = await el.boundingBox();
      if (b && b.width > 3 && b.height > 3) return b;
    } catch {
      /* next */
    }
  }
  if (kind !== 'type') {
    const cached = cachedIcon(target);
    if (cached) {
      log.info('icon from cache', { target });
      return cached;
    }
  }
  const vb = await visionBox(page, target); // icon-only / no text match
  if (vb && kind !== 'type') iconCache.set(words(target), vb); // remember for reopens (fuzzy key)
  return vb;
}

// Read a field's live value (for [FILLED]-skip enforcement). Returns the trimmed
// string, or null if it can't be read (unknown → caller should proceed to type).
async function readFieldValue(page: Page, target: string | undefined): Promise<string | null> {
  if (!target) return null;
  for (const loc of [
    page.getByPlaceholder(target, { exact: false }),
    page.getByLabel(target, { exact: false }),
  ]) {
    try {
      if (await loc.count())
        return ((await loc.first().inputValue({ timeout: 1500 })) || '').trim();
    } catch {
      /* not an input / next tier */
    }
  }
  return null;
}

// A live viewport box → fraction-of-viewport (what edit/overlays consume).
const boxToFrac = (
  b: ViewportBox,
  vp: { width: number; height: number },
): [number, number, number, number] =>
  [b.x / vp.width, b.y / vp.height, b.width / vp.width, b.height / vp.height].map(
    (v) => +v.toFixed(4),
  ) as [number, number, number, number];

type AgenticOp = 'click' | 'type' | 'scroll' | 'wait' | 'navigate' | 'done';

// decision.action, as returned by the model — `op` is technically required by the tool
// schema, but callTool's payload is unvalidated model output, so it's treated as possibly
// absent (mirrors the original untyped `decision.action || {}` fallback: an action with
// no recognized op falls through every branch to the click default, same as before).
interface AgenticAction {
  op?: AgenticOp;
  target?: string;
  value?: string;
  holdSec?: number;
  expect?: string;
  // NOTE (mismatch kept as-is, not a typing artifact): the scene-push below reads
  // `a.action?.expect` — but `a` IS `decision.action` already, so `a.action` is always
  // undefined and this sub-field never contributes anything; `a.expect` (above) is the
  // one actually populated by the model. Looks like a latent bug in the original JS,
  // left byte-for-byte unchanged per the zero-logic-change rule.
  action?: { expect?: string };
}

interface StepDecision {
  reasoning?: string;
  intent?: string;
  action?: AgenticAction;
}

type StepStatus = 'ok' | 'blocked' | 'skip' | 'noop';

interface HistoryEntry {
  step: number;
  intent: string | undefined;
  op: AgenticOp | undefined;
  target: string | null;
  status: StepStatus;
  changed: string | null;
  why: string | null;
}

/** One scene as pushed by the agentic loop: a Take (takes.json's shape) plus the
 * verify-loop bookkeeping fields (changed/status/expect) that types.ts's Take doesn't
 * carry — those are internal to this shoot and re-derived from `scenes` if ever needed
 * downstream, so they're additive rather than promoted to the shared type. */
interface AgenticScene extends Take {
  changed: string | null;
  status: StepStatus;
  expect: string | null;
}

export interface ShootAgenticFilmArgs {
  brief: string;
  startUrl: string;
  jobPaths: JobPaths;
  bible?: unknown;
  colorScheme?: ColorScheme | null;
}

/** shootAgenticFilm()'s manifest — a Manifest plus the agentic-only provenance fields.
 * `stage.screenLogical` is narrowed to allow null here: types.ts's StageGeometry always
 * has a concrete {w,h}, but this shoot's screenSize() lookup is best-effort (`.catch`
 * falls back to null when the controller can't report it) — kept nullable rather than
 * forcing a fake {w:0,h:0} default that would change what lands in takes.json. */
interface AgenticManifest extends Omit<Manifest, 'stage'> {
  agentic: true;
  stopReason: PlanStopReason;
  stage: {
    contentBox: { left: number; top: number; innerW: number; innerH: number };
    screenLogical: { w: number; h: number } | null;
  };
}

export async function shootAgenticFilm({
  brief,
  startUrl,
  jobPaths,
  bible: _bible = null,
}: ShootAgenticFilmArgs): Promise<AgenticManifest> {
  const VW = 1512,
    VH = 957;
  const takesDir = path.join(jobPaths.outDir || path.join(jobPaths.dir, 'out'), 'takes');
  await fs.mkdir(takesDir, { recursive: true });
  const masterFile = path.join(takesDir, 'master.mp4');
  const profileDir = '/tmp/pepperly-shoot-profile';
  await fs.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  const recPat = process.platform === 'linux' ? 'ffmpeg.*x11grab' : 'avfoundation.*Capture screen';
  await new Promise<void>((res) => execFile('pkill', ['-9', '-f', recPat], () => res())).catch(
    () => {},
  );

  const isLinux = process.platform === 'linux';
  const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
  const c: ShootControllerLike = isLinux
    ? new LinuxController({ ffmpeg: FFMPEG, width: VW, height: VH })
    : new Controller({ ffmpeg: FFMPEG });
  await c.launchChrome('about:blank', { profileDir, remoteDebugPort: CDP_PORT, warmupMs: 3000 });
  let browser: Browser | null = null;
  for (let a = 1; a <= 20; a++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
      break;
    } catch (e) {
      if (a === 20) throw e;
      await sleep(1000);
    }
  }
  // Unreachable in practice: the loop above either assigns `browser` and breaks, or
  // throws on its last attempt — but TS can't prove that across the loop, so assert.
  if (!browser) throw new Error('failed to connect to Chrome over CDP');
  const ctx = browser.contexts()[0];
  await guardContext(ctx); // SSRF defense-in-depth: abort requests to literal internal hosts
  await installNameShim(ctx); // define __name in-page (tsx keepNames + page.evaluate)
  const page = ctx.pages()[0] || (await ctx.newPage());
  for (const p of ctx.pages().slice(1)) await p.close().catch(() => {});
  await page.bringToFront();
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
    log.warn('window sizing failed', { err: err.message });
  }
  const off = await page.evaluate(() => ({
    left: window.screenX,
    top: window.screenY + (window.outerHeight - window.innerHeight),
    innerW: window.innerWidth,
    innerH: window.innerHeight,
  }));
  const vp = { width: off.innerW || VW, height: off.innerH || VH };
  const toScreen = (b: ViewportBox) => ({
    x: off.left + b.x + b.width / 2,
    y: off.top + b.y + b.height / 2,
  });

  const scenes: AgenticScene[] = [];
  const misses: UnfilledMiss[] = [];
  const MAX_STEPS = Math.max(6, +(process.env.AGENTIC_MAX_STEPS || 24));
  const BUDGET_MS = Math.max(60000, +(process.env.AGENTIC_BUDGET_MS || 360000)); // wall-clock cap (6 min) — never hang
  let masterDur = 0,
    done = false,
    stopReason: PlanStopReason = 'done',
    recorded = false;

  try {
    await assertPublicUrl(startUrl);
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    try {
      await page.waitForLoadState('networkidle', { timeout: 8000 });
    } catch {}
    await dismissConsentBanners(page);
    await sleep(400);
    await dismissConsentBanners(page);
    await page.bringToFront();
    await c.startRecording(masterFile, { warmupMs: 900 });
    const t0 = Date.now();
    const masterT = () => +(0.9 + (Date.now() - t0) / 1000).toFixed(2);
    let cursor = { x: off.left + 100, y: off.top + 120 };
    const history: HistoryEntry[] = [];

    for (let step = 1; step <= MAX_STEPS && !done; step++) {
      if (Date.now() - t0 > BUDGET_MS) {
        stopReason = 'budget';
        log.warn('agentic shoot hit time budget — finishing', { step });
        break;
      }
      const startSec = masterT();
      const ol = await withTimeout(outline(page), 8000, 'outline').catch(() => ({
        url: page.url(),
        title: '',
        inputs: [],
        clickables: [],
      }));
      const shot = await page.screenshot({ timeout: 4000 }).catch(() => null);
      let decision: StepDecision;
      try {
        const decisionContent: PromptContentBlock[] = [
          {
            type: 'text',
            text: `GOAL: ${brief}\n\nHISTORY:\n${JSON.stringify(history, null, 2)}\n\nCURRENT SCREEN:\n${JSON.stringify(ol, null, 2)}\n\n(screenshot attached)`,
          },
        ];
        if (shot)
          decisionContent.push({
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: shot.toString('base64') },
          });
        decision = await withTimeout(
          callTool<StepDecision>({
            model: config.authorModel,
            system: STEP_SYSTEM,
            tool: STEP_TOOL,
            maxTurns: 8,
            content: decisionContent,
          }),
          60000,
          'decision',
        );
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        log.warn('decision failed — stopping', { step, err: err.message.split('\n')[0] });
        stopReason = 'decision-error';
        break;
      }

      const a: AgenticAction = decision.action || {};
      const intent = decision.intent || a.op;
      log.info('step', {
        step,
        op: a.op,
        target: a.target || null,
        intent,
        reasoning: (decision.reasoning || '').slice(0, 100),
      });
      if (a.op === 'done') {
        done = true;
        break;
      }

      const before = await pageSignature(page);
      let box: ViewportBox | null = null,
        status: StepStatus = 'ok',
        why: string | null = null,
        effBox: ViewportBox | null = null;
      try {
        if (a.op === 'scroll') {
          const to =
            a.target && a.target !== 'bottom'
              ? await page.evaluate((t: string) => {
                  const el = [...document.querySelectorAll('h1,h2,h3,h4,a,button')].find((e) =>
                    (e.textContent || '').toLowerCase().includes(t.toLowerCase()),
                  );
                  if (el) {
                    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
                    return true;
                  }
                  return false;
                }, a.target)
              : (await page.evaluate(() =>
                  window.scrollTo({
                    top: window.scrollY + window.innerHeight * 0.85,
                    behavior: 'smooth',
                  }),
                ),
                true);
          await sleep(900);
          status = to ? 'ok' : 'blocked';
        } else if (a.op === 'wait') {
          const hold = Math.max(2, Math.min(20, a.holdSec || 4));
          const after = await waitForSignatureChange(page, before, hold * 1000);
          status = after ? 'ok' : 'ok';
          await sleep(300);
        } else if (a.op === 'navigate') {
          await assertPublicUrl(a.target);
          await page.goto(a.target as string, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await sleep(1200);
        } else if (a.op === 'type') {
          // ENFORCE [FILLED]-skip: the model is TOLD not to re-type a filled field but
          // sometimes does anyway, stalling the login on already-entered credentials
          // (run 3). Hard-check the live value here and skip physically re-typing it.
          const cur = await readFieldValue(page, a.target);
          const want = (a.value || '').trim();
          if (cur !== null && cur !== '' && (want ? cur === want : true)) {
            status = 'skip';
            why = 'field already holds its value — not re-typing';
          } else {
            box = await withTimeout(
              resolveBox(page, a.target, 'type'),
              15000,
              'resolve type',
            ).catch(() => null);
            if (!box) {
              status = 'blocked';
              why = 'field not found';
            } else {
              effBox = box;
              const p = toScreen(box);
              cursor = p;
              await clearInterceptors(page, box.x + box.width / 2, box.y + box.height / 2);
              await c.clickSmooth(p.x, p.y, { durationMs: 500 });
              await c.wait(120);
              // reliable framework-aware entry: fill via the field, then confirm
              const loc = page.getByPlaceholder(a.target || '', { exact: false }).first();
              try {
                await loc.fill('');
                await loc.fill(a.value || '');
              } catch {
                try {
                  await c.selectAll();
                  await c.type(a.value || '');
                } catch {}
              }
              await c.wait(300);
            }
          }
        } else {
          // click — real cursor + closed-loop verify (single resolution: no double vision call)
          box = await withTimeout(
            resolveBox(page, a.target, 'click'),
            20000,
            'resolve click',
          ).catch(() => null);
          if (!box) {
            status = 'blocked';
            why = 'target not found';
          } else {
            effBox = box;
            const p = toScreen(box);
            cursor = p;
            await clearInterceptors(page, box.x + box.width / 2, box.y + box.height / 2);
            await c.clickSmooth(p.x, p.y, { durationMs: 700 });
            await sleep(600);
          }
        }
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        status = 'blocked';
        why = `${a.op} failed: ${err.message.split('\n')[0]}`;
      }

      // VERIFY the step advanced state (signature change), for state-changing ops.
      let changedHow: string | null = null;
      if (
        a.op &&
        ['click', 'type', 'navigate', 'wait'].includes(a.op) &&
        status !== 'blocked' &&
        status !== 'skip'
      ) {
        const after = await waitForSignatureChange(page, before, a.op === 'wait' ? 500 : 6000);
        if (after) changedHow = signatureChanged(before, after).how;
        else if (a.op === 'click' || a.op === 'navigate') {
          status = 'noop';
          why = why || 'did not change page state';
        }
      }
      await sleep(400);

      const endSec = masterT();
      const url = page.url();
      const state: SceneState = {
        url: url.length > 200 ? url.split('?')[0] + '?…' : url,
        scrollY: await page.evaluate(() => Math.round(window.scrollY)).catch(() => 0),
        cursor: { x: Math.round(cursor.x), y: Math.round(cursor.y) },
      };
      // A caption effect grounded in the intent (only for meaningful, state-changing steps).
      const effects: Effect[] = [];
      if (effBox && (a.op === 'click' || a.op === 'type'))
        effects.push({
          fx: 'highlight',
          boxFrac: boxToFrac(effBox, vp),
          atSec: 0,
          holdSec: 1.2,
          _auto: 'agentic',
        });
      scenes.push({
        scene: scenes.length + 1,
        intent: intent || '',
        startSec,
        endSec,
        state,
        effects,
        changed: changedHow,
        status,
        expect: a.action?.expect || a.expect || null,
      });
      history.push({
        step,
        intent,
        op: a.op,
        target: a.target || null,
        status,
        changed: changedHow,
        why,
      });
      log.info('step done', { step, status, changed: changedHow, why, url: state.url });

      // Adapt / stop: if the last 3 steps made no progress, stop honestly.
      const last3 = history.slice(-3);
      if (
        last3.length === 3 &&
        last3.every((h) => h.status === 'noop' || h.status === 'blocked' || h.status === 'skip')
      ) {
        stopReason = 'stuck';
        log.warn('agentic shoot stuck — stopping', { step });
        break;
      }
      if (step === MAX_STEPS) stopReason = 'max-steps';
    }
    // Stop the recorder. The Linux backend records to crash-safe MKV, so a fast
    // kill costs at most the final few frames — then it remuxes MKV → MP4 losslessly
    // (a `-c copy`, seconds regardless of length). No more waiting on an x11grab
    // finalize that wedges on long sessions (the v1 0-duration bug). The outer cap
    // covers stop + remux; stopRecording's own SIGKILL backstop guarantees progress.
    try {
      await withTimeout(c.stopRecording({ tailMs: 400, timeoutMs: 8000 }), 40000, 'stopRecording');
      recorded = true;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      log.warn('stopRecording did not finalize', { err: err.message });
    }
    if (!recorded)
      await new Promise<void>((res) =>
        execFile(
          'pkill',
          [
            '-9',
            '-f',
            process.platform === 'linux' ? 'ffmpeg.*x11grab' : 'avfoundation.*Capture screen',
          ],
          () => res(),
        ),
      ).catch(() => {});
  } finally {
    await browser.close().catch(() => {});
    if (c.cleanup) await withTimeout(c.cleanup(), 8000, 'cleanup').catch(() => {});
  }

  // Recovery: if the graceful stop threw before remuxing, the crash-safe MKV is
  // still on disk — remux it by hand so a stop hiccup never costs us the take.
  if (!recorded) {
    const recPath = masterFile.replace(/\.mp4$/i, '') + '.rec.mkv';
    const haveMkv = await fs
      .stat(recPath)
      .then(() => true)
      .catch(() => false);
    if (haveMkv) {
      await new Promise<void>((res) =>
        execFile(
          FFMPEG,
          ['-y', '-i', recPath, '-c', 'copy', '-movflags', '+faststart', masterFile],
          () => res(),
        ),
      ).catch(() => {});
    }
  }
  masterDur = await new Promise<number>((r) =>
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', masterFile],
      (e, o) => r(e ? 0 : parseFloat(o) || 0),
    ),
  );
  const manifest: AgenticManifest = {
    startUrl,
    title: brief.slice(0, 60),
    viewport: { w: VW, h: VH },
    fps: 30,
    stage: { contentBox: off, screenLogical: (await c.screenSize?.().catch?.(() => null)) || null },
    master: path.relative(jobPaths.dir, masterFile),
    masterDurationSec: +masterDur.toFixed(2),
    leadInSec: 0.9,
    tailSec: 0.4,
    scenes,
    agentic: true,
    stopReason,
    ...(misses.length ? { unfilled: misses } : {}),
  };
  await fs.writeFile(path.join(jobPaths.dir, 'takes.json'), JSON.stringify(manifest, null, 2));
  log.info('agentic shoot complete', {
    scenes: scenes.length,
    durationSec: manifest.masterDurationSec,
    stopReason,
  });
  return manifest;
}
