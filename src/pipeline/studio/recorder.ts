/// <reference lib="dom" />
// (tsconfig's lib is ES2022-only; the DOM lib is needed for the code that runs
// INSIDE the browser via page.evaluate — window, document, requestAnimationFrame, etc.)
//
// STUDIO SHOOT — the scripted recorder (ported from the walkthrough-video skill).
//
// The opposite bet from the agentic/OS-capture shoot: instead of filming a live
// vision-LLM loop with a real OS cursor (slow — you film the AI thinking — and it
// wedges on finalize), we film a DETERMINISTIC step script with Playwright's own
// recordVideo screencast and an IN-PAGE cursor overlay. Fully headless: recordVideo
// captures the browser compositor, and the cursor is a drawn SVG, so no display /
// Xvfb / cliclick / OS ffmpeg is involved. Fast take, reliable finalize, polish in edit.
//
// Baked-in lessons from the skill (do NOT simplify away):
//  - Cursor overlay attaches to <html>, not <body> (sites set body{zoom} which scales
//    anything inside body — cursor would draw at the wrong place). Divide by html zoom.
//  - The init script runs before documentElement exists → all DOM work is lazy and
//    throw-proof (a top-level throw after the guard flag poisons every reinstall).
//  - The visual cursor is driven explicitly from Node each move step.
//  - Scrolling uses rAF eased smoothScroll (mouse.wheel ticks look choppy at 25fps).
//  - typeInto enforces focus + reads back the value (a click can miss focus during
//    entry animations and silently lose the whole string).
import { chromium, type Page, type Locator } from 'playwright';
import path from 'path';
import fs from 'fs/promises';
import { logger } from '../../logger.js';
import { assertPublicUrl, guardContext } from '../../security/url-guard.js';
import { dismissConsentBanners } from '../page-actions.js';
import { installNameShim } from '../nameShim.js';
import { isSensitiveStep } from './sensitive.js';
import type {
  PlannedStep,
  RecorderMark,
  Redaction,
  RecorderScene,
  RecordResult,
} from '../../types.js';

// Custom globals the overlayScript init-script installs on the page's window —
// not part of lib.dom's Window, so the evaluate() callbacks below need this
// augmentation to reference them without `any`.
declare global {
  interface Window {
    __cur?: boolean;
    __curPos?: { x: number; y: number };
    __setCur?: (x: number, y: number) => void;
    __ripple?: (x: number, y: number) => void;
  }
}

const log = logger('shoot-studio');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const rnd = (a: number, b: number): number => a + Math.random() * (b - a);

// The in-page overlay: an SVG cursor + click ripple, both attached to <html> and
// counter-scaled by html zoom. Reinstalled after each navigation.
const overlayScript = (VW: number, VH: number): string => `
(() => {
  if (window.__cur) return;
  window.__cur = true;
  const c = document.createElement('div');
  c.id = '__fakecursor';
  c.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;width:22px;height:22px;margin-left:-2px;margin-top:-2px;will-change:transform;';
  c.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22" xmlns="http://www.w3.org/2000/svg"><path d="M2 2 L2 17 L6.2 13 L9 19.5 L11.6 18.4 L8.9 12 L14.5 12 Z" fill="#111" stroke="#fff" stroke-width="1.3" stroke-linejoin="round"/></svg>';
  let x = ${VW / 2}, y = ${VH * 0.4};
  window.__curPos = { x, y };
  const zoom = (root) => parseFloat(getComputedStyle(root).zoom) || 1;
  const apply = () => {
    const root = document.documentElement;
    if (!root) return;
    if (!c.isConnected) { try { root.appendChild(c); } catch (e) {} }
    const z = zoom(root);
    c.style.transform = 'translate(' + (x / z) + 'px,' + (y / z) + 'px)';
  };
  window.__setCur = (nx, ny) => { x = nx; y = ny; window.__curPos = { x, y }; apply(); };
  window.__ripple = (rx, ry) => {
    const root = document.documentElement;
    if (!root) return;
    const z = zoom(root);
    const px = rx / z, py = ry / z;
    const r = document.createElement('div');
    r.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;left:'+(px-6)+'px;top:'+(py-6)+'px;width:12px;height:12px;border-radius:50%;border:2px solid #2563eb;opacity:.9;transition:all .5s ease-out;';
    try { root.appendChild(r); } catch (e) { return; }
    requestAnimationFrame(() => { r.style.width='46px';r.style.height='46px';r.style.left=(px-23)+'px';r.style.top=(py-23)+'px';r.style.opacity='0'; });
    setTimeout(() => r.remove(), 550);
  };
  document.addEventListener('DOMContentLoaded', apply);
  apply();
})();
`;

/** A box in viewport px — either a resolved element's live boundingBox(), or the
 * planner's vision fraction box scaled up to px. */
interface BoxPx {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** resolveTarget()/resolveWithRetry() result: the live locator (if resolved by
 * selector/role/text) plus its box, or a synthetic box-only result for the
 * planner's icon-only vision fallback (no locator to re-click by). */
interface ResolvedTarget {
  locator: Locator | null;
  box: BoxPx;
}

// The planner never emits `kind` (steps carry `op` — see resolveTarget below), but the
// skill this was ported from supported it as an override, so we keep reading it
// speculatively. types.ts's PlannedStep has no `kind` field — this local type notes
// the mismatch without forcing it onto the shared shape used elsewhere.
interface RecorderStep extends PlannedStep {
  kind?: string;
}

// A recorder session — holds the page, cursor state, marks, and redaction regions.
class Take {
  page: Page;
  VW: number;
  VH: number;
  t0: number;
  cur: { x: number; y: number };
  marks: RecorderMark[];
  redactions: Redaction[];
  /** Redactions whose field is still on screen — each paired with its live locator
   * so closeStaleRedactions() can end the pixelation when the field goes away. */
  private openRedactions: { r: Redaction; locator: Locator }[];

  constructor(page: Page, VW: number, VH: number, t0: number) {
    this.page = page;
    this.VW = VW;
    this.VH = VH;
    this.t0 = t0;
    this.cur = { x: VW / 2, y: VH * 0.4 };
    this.marks = [];
    this.redactions = []; // { x,y,w,h, from } — viewport px + final-timeline start (to filled at close)
    this.openRedactions = [];
  }
  now(): number {
    return (Date.now() - this.t0) / 1000;
  }
  mark(name: string): number {
    const t = this.now();
    this.marks.push({ name, t });
    log.info('mark', { name, t: +t.toFixed(1) });
    return t;
  }

  addRedaction(r: Redaction, locator: Locator): void {
    this.redactions.push(r);
    this.openRedactions.push({ r, locator });
  }

  // End every redaction whose field is no longer where it was (navigated away,
  // panel closed, layout moved). Without this a login-field pixelation runs to
  // the end of the take and floats over unrelated pages at the same coordinates.
  // Cheap: one short-timeout boundingBox() per OPEN redaction per step.
  async closeStaleRedactions(): Promise<void> {
    if (!this.openRedactions.length) return;
    const still: { r: Redaction; locator: Locator }[] = [];
    for (const o of this.openRedactions) {
      const b = await o.locator.boundingBox({ timeout: 800 }).catch(() => null);
      const moved = b ? Math.abs(b.x - o.r.x) > 40 || Math.abs(b.y - o.r.y) > 40 : true;
      if (!b || moved) {
        o.r.to = this.now();
        log.info('redaction closed', { at: +this.now().toFixed(1), gone: !b, moved: !!b && moved });
      } else still.push(o);
    }
    this.openRedactions = still;
  }
  async reinstall(): Promise<void> {
    try {
      await this.page.evaluate(overlayScript(this.VW, this.VH));
    } catch {}
  }
  async drawCur(x: number, y: number): Promise<void> {
    try {
      await this.page.evaluate(
        ([px, py]: [number, number]) => window.__setCur && window.__setCur(px, py),
        [x, y] as [number, number],
      );
    } catch {}
  }

  // ease-in-out glide with slight jitter; keeps the drawn cursor glued to the real mouse
  async humanMove(x: number, y: number, { dur = 700 }: { dur?: number } = {}): Promise<void> {
    const p = this.page,
      steps = Math.max(18, Math.round(dur / 16));
    const sx = this.cur.x,
      sy = this.cur.y;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const nx = sx + (x - sx) * e + (Math.random() - 0.5) * 1.2;
      const ny = sy + (y - sy) * e + (Math.random() - 0.5) * 1.2;
      await p.mouse.move(nx, ny);
      await this.drawCur(nx, ny);
      await sleep(dur / steps);
    }
    await p.mouse.move(x, y);
    await this.drawCur(x, y);
    this.cur = { x, y };
  }
  async moveToBox(box: BoxPx, opts?: { dur?: number }): Promise<void> {
    await this.humanMove(
      box.x + box.width / 2 + rnd(-3, 3),
      box.y + box.height / 2 + rnd(-2, 2),
      opts,
    );
  }
  async clickHere(): Promise<void> {
    try {
      await this.page.evaluate(
        ([px, py]: [number, number]) => window.__ripple && window.__ripple(px, py),
        [this.cur.x, this.cur.y] as [number, number],
      );
    } catch {}
    await this.page.mouse.down();
    await sleep(rnd(60, 110));
    await this.page.mouse.up();
  }
  async smoothScroll(delta: number, dur = 1500): Promise<void> {
    await this.page.evaluate(
      ([d, ms]: [number, number]) =>
        new Promise<void>((res) => {
          const y0 = scrollY,
            t0 = performance.now();
          const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
          const step = (now: number) => {
            const t = Math.min(1, (now - t0) / ms);
            scrollTo(0, y0 + d * ease(t));
            if (t < 1) requestAnimationFrame(step);
            else res();
          };
          requestAnimationFrame(step);
        }),
      [delta, dur] as [number, number],
    );
  }
  async typeInto(
    locator: Locator,
    text: string,
    { delay = 55, secret = false }: { delay?: number; secret?: boolean } = {},
  ): Promise<void> {
    const box = await locator.boundingBox().catch(() => null);
    if (box) await this.moveToBox(box, { dur: 750 });
    await sleep(300);
    await this.clickHere();
    await locator.focus().catch(() => {});
    // fill() is the RELIABLE primary: it sets the value + fires events atomically, which
    // masked/controlled inputs (idocs IIN is an Angular Material masked field) accept —
    // char-by-char page typing loses the string when such a field reformats/steals focus.
    // We keep the cursor glide + click ripple above so it still reads as "typing here".
    let ok = false,
      got = '',
      ferr: string | undefined | null = null;
    try {
      await locator.fill('');
      await locator.fill(text);
      await sleep(150);
      got = (await locator.inputValue().catch(() => '')) || '';
      ok =
        got === text ||
        got.length >= text.length ||
        (/^\d+$/.test(text) && got.replace(/\D/g, '') === text);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      ferr = err.message?.split('\n')[0];
    }
    // Fallback for plain inputs where fill is blocked: real keystrokes, char by char.
    if (!ok) {
      try {
        for (const ch of text) {
          await this.page.keyboard.type(ch);
          await sleep(delay);
        }
        got = (await locator.inputValue().catch(() => '')) || got;
      } catch {}
    }
    // Mask by the step's OWN secret flag — the old `/password/i.test(text)` only
    // masked values that literally contained the word "password", i.e. never.
    log.info('typed', { ok, got: secret ? '***' : got.slice(0, 20), ferr });
  }
}

// Resolve a click/type target to a live Playwright locator. Prefers stable selectors
// (role/placeholder/label/text, case-insensitive), so a plan made in one session films
// correctly in another. `box` (viewport fractions) is the icon-only fallback the planner
// emits for controls with no text (e.g. the globe) — returned as a synthetic box.
async function resolveTarget(
  page: Page,
  step: RecorderStep,
  VW: number,
  VH: number,
): Promise<ResolvedTarget | null> {
  const { target, selector, box } = step;
  const kind = step.kind || step.op; // steps carry `op`; 'type' → input tiers, else click tiers
  const tiers: Locator[] = [];
  if (selector) tiers.push(page.locator(selector));
  if (target && kind === 'type') {
    tiers.push(
      page.getByPlaceholder(target, { exact: false }),
      page.getByLabel(target, { exact: false }),
    );
  } else if (target) {
    tiers.push(
      page.getByRole('menuitem', { name: target, exact: true }),
      page.getByRole('button', { name: target, exact: true }),
      page.getByRole('link', { name: target, exact: true }),
      page.getByText(target, { exact: true }),
      page.getByRole('button', { name: target }),
      page.getByText(target, { exact: false }),
    );
    // case-insensitive text fallback (CSS uppercase lies about DOM text)
    try {
      tiers.push(page.locator(`text=/${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/i`));
    } catch {}
  }
  for (const loc of tiers) {
    try {
      const n = await loc.count();
      if (!n) continue;
      const el = loc.first();
      await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      const b = await el.boundingBox();
      if (b && b.width > 3 && b.height > 3) return { locator: el, box: b };
    } catch {
      /* next tier */
    }
  }
  if (box && Array.isArray(box) && box.length === 4) {
    // planner's vision box (fractions)
    const [fx, fy, fw, fh] = box;
    return { locator: null, box: { x: fx * VW, y: fy * VH, width: fw * VW, height: fh * VH } };
  }
  return null;
}

// Replay tolerates page-transition timing: a target that isn't on screen yet (login
// redirect, SPA route, menu open) is awaited by re-resolving for up to `ms`.
async function resolveWithRetry(
  page: Page,
  step: RecorderStep,
  VW: number,
  VH: number,
  ms = 8000,
): Promise<ResolvedTarget | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const r = await resolveTarget(page, step, VW, VH);
    if (r) return r;
    if (Date.now() > deadline) return null;
    await sleep(500);
  }
}

/** recordScripted() args: the planner's deterministic step script + where to film it. */
export interface RecordScriptedArgs {
  steps: RecorderStep[];
  startUrl: string;
  outDir: string;
  viewport?: { width: number; height: number };
  headless?: boolean;
}

// Record a deterministic step script into an MP4 (via webm→mp4 handled by caller/edit).
// Returns { videoPath, marks, redactions, viewport, scenes }.
export async function recordScripted({
  steps,
  startUrl,
  outDir,
  viewport = { width: 1440, height: 900 },
  headless = true,
}: RecordScriptedArgs): Promise<RecordResult> {
  const VW = viewport.width,
    VH = viewport.height;
  await assertPublicUrl(startUrl);
  await fs.mkdir(outDir, { recursive: true });
  // Use the system chromium in the container (CHROMIUM_PATH); fall back to
  // Playwright's bundled browser locally (macOS dev).
  const browser = await chromium.launch({
    headless,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });
  const context = await browser.newContext({
    viewport: { width: VW, height: VH },
    deviceScaleFactor: 1,
    recordVideo: { dir: outDir, size: { width: VW, height: VH } },
  });
  await guardContext(context); // SSRF defense-in-depth: abort requests to literal internal hosts
  await installNameShim(context); // define __name in-page (tsx keepNames + page.evaluate)
  await context.addInitScript(overlayScript(VW, VH));
  const page = await context.newPage();
  await page.bringToFront();
  const t0 = Date.now();
  const take = new Take(page, VW, VH, t0);
  const scenes: RecorderScene[] = []; // per-step record for the edit (intent + mark window)

  try {
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await take.reinstall();
    await dismissConsentBanners(page).catch(() => {});
    take.mark('start');
    await sleep(1600);

    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const startSec = take.now();
      // No-motion wait measured at the start of the scene (target polling across a
      // page load, or an explicit dwell) — reported so the edit can time-warp it.
      let deadSec = 0;
      try {
        if (s.op === 'type') {
          const r = await resolveWithRetry(page, s, VW, VH);
          deadSec = take.now() - startSec;
          if (!r?.locator) {
            log.warn('type target unresolved', { target: s.target });
          } else {
            const secret = isSensitiveStep(s); // planner flag OR field-name heuristic
            await take.typeInto(r.locator, s.value || '', { secret });
            if (secret) {
              // pixelate this field for its on-screen life (closed when it leaves)
              const b = await r.locator.boundingBox().catch(() => null);
              if (b)
                take.addRedaction(
                  {
                    x: Math.round(b.x),
                    y: Math.round(b.y),
                    w: Math.round(b.width),
                    h: Math.round(b.height),
                    from: startSec,
                  },
                  r.locator,
                );
            }
          }
        } else if (s.op === 'click') {
          const r = await resolveWithRetry(page, s, VW, VH);
          deadSec = take.now() - startSec;
          if (!r) {
            log.warn('click target unresolved', { target: s.target });
          } else {
            await take.moveToBox(r.box, { dur: s.dur || 750 });
            await sleep(300);
            await take.clickHere();
          }
        } else if (s.op === 'scroll') {
          await take.smoothScroll(s.delta ?? VH * 0.8, s.dur || 1500);
        } else if (s.op === 'wait') {
          await sleep(Math.max(200, s.ms || 1500));
          deadSec = take.now() - startSec;
        } else if (s.op === 'waitFor') {
          await page
            .waitForURL(new RegExp(s.urlRegex || ''), { timeout: s.timeout || 30000 })
            .catch(() => {});
          deadSec = take.now() - startSec;
        }
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        log.warn('step failed', { i, op: s.op, err: err.message?.split('\n')[0] });
      }
      // let the result settle + reinstall the overlay if the DOM swapped
      await sleep(s.settleMs ?? 900);
      await take.reinstall();
      await take.closeStaleRedactions(); // end pixelation for fields that left the screen
      const mk = s.mark || `${s.op}_${i + 1}`;
      take.mark(mk);
      scenes.push({
        scene: i + 1,
        intent: s.intent || mk,
        op: s.op,
        startSec,
        endSec: take.now(),
        mark: mk,
        ...(deadSec >= 2 ? { deadSec: +deadSec.toFixed(2) } : {}),
      });
    }

    await take.humanMove(VW * 0.5, VH * 0.4, { dur: 700 });
    await sleep(1800);
    take.mark('end');
  } finally {
    const vid = page.video();
    await context.close(); // flushes the webm
    await browser.close().catch(() => {});
    const vpath = vid ? await vid.path().catch(() => null) : null;
    // fill redaction end-times: a secret field is on screen until the take ends
    const endT = take.now();
    for (const r of take.redactions) if (r.to == null) r.to = endT;
    const marksFile = path.join(outDir, 'marks.json');
    await fs
      .writeFile(
        marksFile,
        JSON.stringify(
          { video: vpath, marks: take.marks, redactions: take.redactions, scenes },
          null,
          2,
        ),
      )
      .catch(() => {});
    log.info('take finalized', {
      video: vpath,
      marks: take.marks.length,
      redactions: take.redactions.length,
    });
    // Intentional: finalize and return from `finally` so a partial take is
    // always persisted and returned, even if a scene threw mid-shoot. The
    // recorder is best-effort — a single failed step must not lose the footage
    // already captured.
    // eslint-disable-next-line no-unsafe-finally -- see comment above
    return {
      videoPath: vpath,
      marks: take.marks,
      redactions: take.redactions,
      viewport: { w: VW, h: VH },
      scenes,
    };
  }
}
