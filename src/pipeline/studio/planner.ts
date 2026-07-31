/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// (tsconfig's lib is ES2022-only; the DOM lib is needed for the code that runs
// INSIDE the browser via page.evaluate — document, getComputedStyle, etc. The
// dom.iterable lib is needed on top so `[...document.querySelectorAll(...)]`
// spreads a NodeListOf<T> — plain "dom" alone doesn't give it a Symbol.iterator.)
//
// STUDIO SHOOT — the planner. Runs a headless observe→act→verify loop (the agentic
// approach, but with NO recording and NO OS cursor) to discover the flow, and emits a
// DETERMINISTIC step script the recorder replays fast. Intelligence happens here, once;
// the recorder then films at human speed. Icon-only controls (the globe) are resolved by
// vision and emitted as a viewport-fraction box; everything else as a stable text target
// so the recorder re-resolves it live.
import { chromium, type Page, type Locator } from 'playwright';
import { logger } from '../../logger.js';
import { callTool, type PromptContentBlock } from '../claude.js';
import { config } from '../../config.js';
import { assertPublicUrl, guardContext } from '../../security/url-guard.js';
import {
  dismissConsentBanners,
  pageSignature,
  signatureChanged,
  waitForSignatureChange,
} from '../page-actions.js';
import { installNameShim } from '../nameShim.js';
import { isSensitiveStep } from './sensitive.js';
import type { PlannedFlow, PlannedStep, PlanStopReason, FracBox } from '../../types.js';

const log = logger('plan-studio');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const withTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms: ${label}`)), ms)),
  ]);

type PlanOp = 'click' | 'type' | 'scroll' | 'wait' | 'navigate' | 'done';

// decision.action, as returned by the model — `op` is technically required by the
// tool schema, but callTool's payload is unvalidated model output, so we treat it as
// possibly absent to mirror the original untyped `decision.action || {}` fallback
// (an action with no recognized op falls through every branch to the click default,
// same as before).
interface PlanToolAction {
  op?: PlanOp;
  target?: string;
  value?: string;
  holdSec?: number;
  sensitive?: boolean;
}

const PLAN_TOOL = {
  name: 'next_step',
  description:
    'Given the CURRENT screen (image + elements) and the GOAL, choose the single next action to advance the walkthrough.',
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
          'short caption-worthy description of THIS step (e.g. "Switch language to English"). Write it in the SAME LANGUAGE as the GOAL text — it becomes an on-screen caption.',
      },
      action: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['click', 'type', 'scroll', 'wait', 'navigate', 'done'] },
          target: {
            type: 'string',
            description:
              'click: EXACT visible text/label of the control, OR a plain description of an icon-only control ("globe language icon, top bar"). type: the field placeholder/label. navigate: an href. scroll: the EXACT text of a visible heading to scroll to, or "top" or "bottom".',
          },
          value: {
            type: 'string',
            description:
              'type only: the exact text to enter (a credential/IIN/password the goal provides).',
          },
          sensitive: {
            type: 'boolean',
            description:
              'type only: true when value is a secret or personal identifier (password, government ID / IIN, token, card number, one-time code) — the video pixelates the field and artifacts never store the value.',
          },
          holdSec: {
            type: 'number',
            description: 'wait only: seconds to dwell for an async result. Default 4.',
          },
        },
        required: ['op'],
      },
    },
    required: ['reasoning', 'intent', 'action'],
  },
};
const PLAN_SYSTEM = `You are PLANNING a product-walkthrough video by driving a real browser ONE action at a
time toward a GOAL. After each action you are shown the RESULTING screen (a screenshot plus
the visible elements) and the history of steps taken. Choose the SINGLE best next action.

You SEE the screenshot — use it. Icon-only controls (a globe/language switcher, a bell, a
gear) have no text; locate them visually and describe them plainly in target.

Rules:
- ONE action per call, then stop. The system performs it and shows you the new screen.
- Only act on what is actually visible NOW. If what you need isn't present, do the step
  that brings it about (submit, scroll, open a menu).
- To log in: type each empty credential field (values are in the goal), then click the
  enabled submit button. Don't re-type a field that already shows its value.
- After a click that opens a menu/dropdown, the next screen shows its options — then pick one.
  To switch language across several, reopen the switcher each time.
- When the GOAL asks to show ALL of something (every filter, each menu item, all tabs),
  showing the list once is NOT the goal: open the list, then click EACH item in turn —
  reopening the list each time if it closes — and only then done. If an item opens a
  panel/editor, dismiss it (close button, or click empty space) before the next item.
- Write intent in the SAME LANGUAGE as the GOAL text (intents become on-screen captions).
- op:done as soon as the whole goal is visibly achieved end-to-end. Count what the HISTORY
  already shows; don't do redundant extra steps. If genuinely stuck, also return done.
- Never repeat an action that already succeeded; trust the screenshot over your assumptions.`;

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

/** Live element outline the planner reads each step (page.evaluate() DOM snapshot). */
interface Outline {
  url: string;
  title: string;
  inputs: string[];
  clickables: string[];
}

// Live element outline (mechanism-level accessible names + [FILLED]/[disabled] flags).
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

/** A vision-located control box, in viewport px, plus the fraction box for the recorder. */
interface VisionBox {
  x: number;
  y: number;
  width: number;
  height: number;
  frac: FracBox;
}

interface LocateToolResult {
  found?: boolean;
  box?: number[];
}

async function visionBox(
  page: Page,
  target: string,
  vp: { width: number; height: number },
): Promise<VisionBox | null> {
  try {
    const png = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 3000 });
    const r = await callTool<LocateToolResult>({
      model: config.reviewModel || config.authorModel,
      system:
        'Locate ONE control in this screenshot of a web page. Return a tight box around the clickable control. If not clearly visible, found=false.',
      content: [
        { type: 'text', text: `TARGET: ${JSON.stringify(target)} (may be an icon with no text).` },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/jpeg', data: png.toString('base64') },
        },
      ],
      tool: LOCATE_TOOL,
    });
    if (!r?.found || !Array.isArray(r.box) || r.box.length < 4) return null;
    const [fx, fy, fw, fh] = r.box.map(Number);
    if (!(fw > 0 && fh > 0 && fx >= 0 && fy >= 0 && fx + fw <= 1.05 && fy + fh <= 1.05))
      return null;
    const frac = [fx, fy, fw, fh].map((v) => +v.toFixed(4)) as FracBox;
    return {
      x: fx * vp.width,
      y: fy * vp.height,
      width: fw * vp.width,
      height: fh * vp.height,
      frac,
    };
  } catch {
    return null;
  }
}

/** A box in viewport px, however it was resolved (text locator or vision fallback). */
interface ResolvedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** resolveWithMethod() result: HOW the target was found — 'text' carries the live locator
 * for direct interaction; 'vision' carries the fraction box for the recorder to re-resolve. */
interface ResolveResult {
  box: ResolvedBox;
  via: 'text' | 'vision';
  locator?: Locator;
  frac?: FracBox;
}

// Resolve a target to a live box, reporting HOW: 'text' (recorder re-resolves by target) or
// 'vision' (recorder uses the emitted fraction box). For type, also return the input locator.
async function resolveWithMethod(
  page: Page,
  target: string,
  kind: 'type' | 'click',
  vp: { width: number; height: number },
): Promise<ResolveResult | null> {
  const tiers: Locator[] = [];
  if (kind === 'type') {
    tiers.push(
      page.getByPlaceholder(target, { exact: false }),
      page.getByLabel(target, { exact: false }),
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
      if (b && b.width > 3 && b.height > 3) return { box: b, via: 'text', locator: el };
    } catch {
      /* next */
    }
  }
  const vb = await visionBox(page, target, vp);
  if (vb) return { box: vb, via: 'vision', frac: vb.frac };
  return null;
}

/** One prior step's outcome, fed back into the next decision as HISTORY context. */
interface HistoryEntry {
  step: number;
  intent: string | undefined;
  op: PlanOp | undefined;
  target: string | null;
  status: 'ok' | 'blocked' | 'skip';
  changed: string | null;
}

interface PlanDecision {
  reasoning?: string;
  intent?: string;
  action?: PlanToolAction;
}

export interface PlanFlowArgs {
  brief: string;
  startUrl: string;
  viewport?: { width: number; height: number };
}

// Plan a flow headlessly and return { startUrl, viewport, steps } for the recorder.
export async function planFlow({
  brief,
  startUrl,
  viewport = { width: 1512, height: 957 },
}: PlanFlowArgs): Promise<PlannedFlow> {
  const vp = viewport;
  // Defaults sized for enumeration flows ("show every filter" ≈ 3 steps per item:
  // open list, click item, dismiss panel) — 24 steps starved them into a one-peek plan.
  const MAX_STEPS = Math.max(6, +(process.env.STUDIO_MAX_STEPS || 40));
  const BUDGET_MS = Math.max(60000, +(process.env.STUDIO_PLAN_BUDGET_MS || 420000));
  await assertPublicUrl(startUrl);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({ viewport: vp, deviceScaleFactor: 1 });
  await guardContext(context); // SSRF defense-in-depth: abort requests to literal internal hosts
  await installNameShim(context); // define __name in-page (tsx keepNames + page.evaluate)
  const page = await context.newPage();
  const steps: PlannedStep[] = [];
  const history: HistoryEntry[] = [];
  let stopReason: PlanStopReason = 'done';
  // Start on the fast plan model; if it won't emit the tool call (some fast models
  // balk at the heavy multimodal planner prompt), fall back to the reliable author
  // model and stay there for the rest of the run — so a fast default never breaks a flow.
  let planModelForRun = config.planModel;

  try {
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    try {
      await page.waitForLoadState('networkidle', { timeout: 8000 });
    } catch {}
    await dismissConsentBanners(page).catch(() => {});
    await sleep(400);
    const t0 = Date.now();

    for (let step = 1; step <= MAX_STEPS; step++) {
      if (Date.now() - t0 > BUDGET_MS) {
        stopReason = 'budget';
        break;
      }
      const ol = await withTimeout(outline(page), 8000, 'outline').catch(() => ({
        url: page.url(),
        title: '',
        inputs: [],
        clickables: [],
      }));
      // Compressed JPEG, not full-res PNG: the screenshot is sent on EVERY step, so its
      // size drives per-step upload + processing latency. q55 is well within what the
      // planner needs to read layout and locate controls.
      const shot = await page
        .screenshot({ type: 'jpeg', quality: 55, timeout: 4000 })
        .catch(() => null);
      // One next-action decision. maxTurns is generous: callTool stops at the first tool
      // payload, so a high cap costs nothing on success but lets the model emit the call.
      const decisionContent: PromptContentBlock[] = [
        {
          type: 'text',
          text: `GOAL: ${brief}\n\nHISTORY:\n${JSON.stringify(history, null, 2)}\n\nCURRENT SCREEN:\n${JSON.stringify(ol, null, 2)}\n\n(screenshot attached)`,
        },
      ];
      if (shot)
        decisionContent.push({
          type: 'image',
          source: { type: 'base64', media_type: 'image/jpeg', data: shot.toString('base64') },
        });
      const decideWith = (model: string): Promise<PlanDecision> =>
        withTimeout(
          callTool<PlanDecision>({
            model,
            system: PLAN_SYSTEM,
            tool: PLAN_TOOL,
            maxTurns: 8,
            content: decisionContent,
          }),
          60000,
          'decision',
        );
      let decision: PlanDecision;
      try {
        decision = await decideWith(planModelForRun);
      } catch (e) {
        // Fast model didn't produce a tool call → drop to the reliable author model for
        // this step and every step after (don't keep paying the failed fast attempt).
        const err = e instanceof Error ? e : new Error(String(e));
        if (planModelForRun !== config.authorModel) {
          log.warn('plan model failed — falling back to authorModel', {
            step,
            from: planModelForRun,
            err: err.message?.split('\n')[0],
          });
          planModelForRun = config.authorModel;
          try {
            decision = await decideWith(planModelForRun);
          } catch (e2) {
            const err2 = e2 instanceof Error ? e2 : new Error(String(e2));
            log.warn('decision failed — stopping', { step, err: err2.message?.split('\n')[0] });
            stopReason = 'decision-error';
            break;
          }
        } else {
          log.warn('decision failed — stopping', { step, err: err.message?.split('\n')[0] });
          stopReason = 'decision-error';
          break;
        }
      }

      const a: PlanToolAction = decision.action || {};
      const intent = decision.intent || a.op;
      log.info('plan step', { step, op: a.op, target: a.target || null, intent });
      if (a.op === 'done') break;

      const before = await pageSignature(page);
      let status: 'ok' | 'blocked' | 'skip' = 'ok';
      let emitted: PlannedStep | null = null;
      try {
        if (a.op === 'navigate') {
          await assertPublicUrl(a.target);
          await page.goto(a.target as string, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await sleep(1000);
          emitted = { op: 'navigate', url: a.target, intent, mark: `nav_${step}` };
        } else if (a.op === 'scroll') {
          // Direction-aware: scroll to a named heading / top / bottom, and emit the MEASURED
          // scrollY delta so the recorder replays the exact same (possibly upward) motion.
          // A scroll that moves nothing is a no-op → blocked, so the stuck-detector can fire
          // instead of burning the whole budget re-issuing it (job 1003 looped 9 scrolls).
          const y0 = await page.evaluate(() => window.scrollY);
          await page.evaluate((t) => {
            const tt = (t || '').toLowerCase();
            if (tt === 'top') {
              window.scrollTo({ top: 0, behavior: 'instant' });
              return;
            }
            if (!t || tt === 'bottom') {
              window.scrollBy({ top: window.innerHeight * 0.8, behavior: 'instant' });
              return;
            }
            const el = [
              ...document.querySelectorAll('h1,h2,h3,h4,a,button,section,[role="heading"]'),
            ].find(
              (e) =>
                (e.textContent || '').toLowerCase().includes(tt) &&
                ((e as HTMLElement).offsetWidth || (e as HTMLElement).offsetHeight),
            );
            if (el) el.scrollIntoView({ block: 'center', behavior: 'instant' });
            else window.scrollBy({ top: window.innerHeight * 0.8, behavior: 'instant' });
          }, a.target || '');
          await sleep(600);
          const y1 = await page.evaluate(() => window.scrollY);
          if (y1 === y0) {
            status = 'blocked';
          } else emitted = { op: 'scroll', delta: y1 - y0, intent, mark: `scroll_${step}` };
        } else if (a.op === 'wait') {
          const hold = Math.max(2, Math.min(20, a.holdSec || 4));
          await waitForSignatureChange(page, before, hold * 1000);
          await sleep(300);
          emitted = { op: 'wait', ms: hold * 1000, intent, mark: `wait_${step}` };
        } else if (a.op === 'type') {
          const target = a.target || '';
          const r = await withTimeout(
            resolveWithMethod(page, target, 'type', vp),
            15000,
            'resolve type',
          ).catch(() => null);
          if (!r?.locator) {
            status = 'blocked';
          } else {
            const isSecret: boolean = await r.locator
              .evaluate((el) => ((el as HTMLInputElement).type || '').toLowerCase() === 'password')
              .catch(() => false);
            const cur = await r.locator.inputValue().catch(() => '');
            const want = (a.value || '').trim();
            if (
              want &&
              cur &&
              (cur === want || cur.replace(/\D/g, '') === want.replace(/\D/g, ''))
            ) {
              status = 'skip';
            } else {
              await r.locator.fill('').catch(() => {});
              await r.locator.fill(a.value || '').catch(() => {});
              await sleep(300);
            }
            // secret = pixelate in the video + scrub from artifacts. Three signals OR'd:
            // input type=password, the model's own sensitive flag, and the field-name
            // heuristic (catches IIN-style IDs typed into plain text inputs).
            const secret =
              isSecret || a.sensitive === true || isSensitiveStep({ op: 'type', target: a.target });
            emitted = {
              op: 'type',
              target: a.target,
              value: a.value || '',
              secret,
              intent,
              mark: `type_${step}`,
            };
          }
        } else {
          // click
          const target = a.target || '';
          const r = await withTimeout(
            resolveWithMethod(page, target, 'click', vp),
            20000,
            'resolve click',
          ).catch(() => null);
          if (!r) {
            status = 'blocked';
          } else {
            if (r.via === 'text' && r.locator) {
              await r.locator.click({ timeout: 5000 }).catch(async () => {
                await page.mouse.click(r.box.x + r.box.width / 2, r.box.y + r.box.height / 2);
              });
            } else {
              await page.mouse.click(r.box.x + r.box.width / 2, r.box.y + r.box.height / 2);
            }
            await sleep(600);
            emitted = {
              op: 'click',
              target: a.target,
              intent,
              mark: `click_${step}`,
              settleMs: 1200,
            };
            if (r.via === 'vision' && r.frac) emitted.box = r.frac; // icon-only fallback for the recorder
          }
        }
      } catch (e) {
        status = 'blocked';
        const err = e instanceof Error ? e : new Error(String(e));
        log.warn('plan action failed', { step, op: a.op, err: err.message?.split('\n')[0] });
      }

      // verify the step advanced state
      let changed: string | null = null;
      if (a.op && ['click', 'type', 'navigate', 'wait'].includes(a.op) && status === 'ok') {
        const after = await waitForSignatureChange(page, before, a.op === 'wait' ? 500 : 6000);
        if (after) changed = signatureChanged(before, after).how;
      }
      await sleep(300);
      if (emitted && status !== 'blocked' && status !== 'skip') steps.push(emitted);
      history.push({ step, intent, op: a.op, target: a.target || null, status, changed });

      const last3 = history.slice(-3);
      if (last3.length === 3 && last3.every((h) => h.status === 'blocked' || h.status === 'skip')) {
        stopReason = 'stuck';
        break;
      }
      // Loop-break: 3 identical consecutive actions (same op+target) even when each
      // "succeeds" means we're spinning (job 1003 scrolled to the same heading 5x and
      // burned the whole budget). Stop instead of paying more per-step LLM calls.
      const sig = (h: HistoryEntry) => `${h.op}:${(h.target || '').toLowerCase()}`;
      if (last3.length === 3 && new Set(last3.map(sig)).size === 1) {
        stopReason = 'loop';
        break;
      }
      if (step === MAX_STEPS) stopReason = 'max-steps';
    }
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
  log.info('plan complete', { steps: steps.length, stopReason });
  return { startUrl, viewport: vp, steps, stopReason };
}
