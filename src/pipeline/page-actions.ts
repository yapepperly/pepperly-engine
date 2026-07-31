/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// (tsconfig's lib is ES2022-only; the DOM lib is needed for the code that runs
// INSIDE the browser via page.evaluate — document, getComputedStyle, etc. The
// dom.iterable lib is needed on top so `[...document.querySelectorAll(...)]`
// spreads a NodeListOf<T> — plain "dom" alone doesn't give it a Symbol.iterator.)
//
// SHARED page-interaction primitives — the SINGLE engine both the scout
// (exploration) and the shoot (filming) use to reason about the live page. The
// whole point: what the scout proves works must behave identically when the
// shoot replays it. Everything here is MECHANISM-LEVEL (hit-testing, geometry,
// viewport coverage) — never keyed on a framework's class names — so it
// generalizes to any site (CDK backdrops, cookie banners, modals, sticky bars).
import type { Page } from 'playwright';
import type { ColorScheme } from '../types.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── Presentation preference: color scheme ───────────────────────────────────
// A video request can ask to be filmed in dark or light mode. We honor it the
// GENERIC web way — by emulating the `prefers-color-scheme` media feature — so
// any site that themes on it renders its own dark/light skin. No per-site toggle
// hunting. Returns 'dark' | 'light' | null (null = the site's default). Applied
// in the scout's context AND the shoot's CDP page so both render identically.
export function preferredColorScheme(brief: string | null | undefined): ColorScheme | null {
  const t = (brief || '').toLowerCase();
  if (/\b(dark[\s-]?mode|in dark|dark theme|night mode)\b/.test(t)) return 'dark';
  if (/\b(light[\s-]?mode|in light|light theme)\b/.test(t)) return 'light';
  return null;
}

// ── State signature ─────────────────────────────────────────────────────────
/** Cheap fingerprint of the page's interactive state (pageSignature() below). */
export interface PageSignature {
  url: string;
  docHeight: number;
  hash: number;
}
/** signatureChanged()'s verdict: did the state change, and how. */
export interface SignatureDiff {
  changed: boolean;
  how: string;
}

// A cheap fingerprint of the page's interactive state. Used to VERIFY that an
// action actually changed something — both when the scout proves a step and when
// the shoot replays it (closed loop). Includes any OPEN overlay's text so that
// opening / switching a dropdown counts as a real change (filter dropdowns live
// in an overlay layer, not in the sampled controls).
export async function pageSignature(page: Page): Promise<PageSignature> {
  try {
    return await page.evaluate((): PageSignature => {
      const txt = [...document.querySelectorAll('a,button,h1,h2,h3,input')]
        .slice(0, 60)
        .map((e) => (e.textContent || (e as HTMLInputElement).placeholder || '').trim())
        .join('|');
      const ov = [
        ...document.querySelectorAll(
          '.cdk-overlay-pane,[role="listbox"],[role="menu"],[role="dialog"]',
        ),
      ]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 4 && r.height > 4;
        })
        .map((e) => (e.textContent || '').trim())
        .join('|');
      // RENDERED text (innerText respects display/visibility, unlike textContent) so
      // an in-place content swap — a tab/accordion/story-panel that changes what's
      // shown without changing the url or scroll — is detected as a state change.
      const body = ((document.body && document.body.innerText) || '')
        .replace(/\s+/g, ' ')
        .slice(0, 6000);
      const full = `${txt}##${ov}##${body}`;
      let hash = 0;
      for (let i = 0; i < full.length; i++) {
        hash = (hash * 31 + full.charCodeAt(i)) | 0;
      }
      return { url: location.href, docHeight: document.documentElement.scrollHeight, hash };
    });
  } catch {
    return { url: '', docHeight: 0, hash: 0 };
  }
}

export function signatureChanged(
  a: PageSignature | null | undefined,
  b: PageSignature | null | undefined,
): SignatureDiff {
  if (!a || !b) return { changed: !!b, how: 'first' };
  const how: string[] = [];
  if (a.url !== b.url) how.push('url');
  if (Math.abs(a.docHeight - b.docHeight) > 80) how.push('layout');
  if (a.hash !== b.hash) how.push('dom');
  return { changed: how.length > 0, how: how.join('+') || 'none' };
}

// Poll for a DELAYED state change after an action. Login submits and SSO redirects
// settle AFTER the click returns, so an immediate signature check would wrongly
// read "no change". Returns the changed signature, or null if it never changed.
export async function waitForSignatureChange(
  page: Page,
  before: PageSignature | null,
  ms = 9000,
): Promise<PageSignature | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await sleep(500);
    const now = await pageSignature(page);
    if (signatureChanged(before, now).changed) return now;
  }
  return null;
}

// ── Interceptor recovery (generic, framework-agnostic) ───────────────────────
/** Where the top element at a hit-tested point sits (inspectPoint() below). */
interface InterceptorPoint {
  tag: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
/** inspectPoint()'s verdict: is an interceptor covering this point, and what is it. */
interface InterceptorInfo {
  interceptor: boolean;
  cov?: number;
  z?: number;
  atPoint: InterceptorPoint | null;
}

// At the viewport point we intend to click, find what element is actually on top.
// If it's an INTERCEPTOR (a scrim/backdrop/overlay covering most of the viewport)
// rather than our target, it will eat the click. This detects that by GEOMETRY,
// not by class name: an interceptor covers a large fraction of the viewport and
// is positioned (fixed/absolute/sticky) or stacked (z-index). A real button is
// tiny, so it never trips this.
async function inspectPoint(page: Page, x: number, y: number): Promise<InterceptorInfo> {
  return page
    .evaluate(
      ({ x, y }): InterceptorInfo => {
        const top = document.elementFromPoint(x, y);
        if (!top) return { interceptor: false, atPoint: null };
        const r = top.getBoundingClientRect();
        const cov = (r.width * r.height) / (window.innerWidth * window.innerHeight);
        const cs = getComputedStyle(top);
        const z = parseInt(cs.zIndex, 10) || 0;
        const positioned =
          cs.position === 'fixed' || cs.position === 'absolute' || cs.position === 'sticky';
        // A scrim covers most of the screen AND is positioned/stacked above content.
        const interceptor = cov > 0.5 && (positioned || z > 0);
        return {
          interceptor,
          cov,
          z,
          atPoint: { tag: top.tagName, x: r.x, y: r.y, w: r.width, h: r.height },
        };
      },
      { x, y },
    )
    .catch(() => ({ interceptor: false, atPoint: null }));
}

// Ensure the viewport point (x,y) is clickable: if a scrim/overlay is covering it,
// clear it with a generic ladder — Escape (closes overlays that honor it), then a
// coordinate click on the scrim's own corner (the backdrop's purpose is to dismiss
// the layer it dims). Returns true if the point ended up clear.
export async function clearInterceptors(
  page: Page,
  x: number,
  y: number,
  { tries = 3 }: { tries?: number } = {},
): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const info = await inspectPoint(page, x, y);
    if (!info.interceptor) return true; // target is reachable
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(150);
    const after = await inspectPoint(page, x, y);
    if (!after.interceptor) return true; // Escape cleared it
    // Click the scrim's top-left corner (away from any panel content) to dismiss it.
    const b = after.atPoint;
    if (b) {
      await page.mouse.click(b.x + 3, b.y + 3).catch(() => {});
      await sleep(220);
    }
  }
  return !(await inspectPoint(page, x, y)).interceptor;
}

// Cookie/consent banners that DON'T cover a click point are never tripped by
// clearInterceptors (they're small, edge-anchored), so they linger on camera.
// Dismiss them GENERICALLY: inside any fixed/sticky element whose visible text reads
// like a consent notice (cookie/consent/gdpr/privacy/tracking), click the button
// whose label is a standard accept/dismiss verb. Scoped to consent containers so we
// never click an unrelated "OK"/"Accept" elsewhere; accept-type verbs are preferred
// (least likely to hide content). Full-page modals are left to clearInterceptors.
// Programmatic .click() (no real cursor move) so nothing shows on film. Best-effort.
export async function dismissConsentBanners(page: Page): Promise<number> {
  try {
    return await page
      .evaluate((): number => {
        const CONSENT = /(cookie|consent|gdpr|privacy|tracking|we use|your data)/i;
        const VERBS = [
          /^(accept all|accept|i agree|agree|got it|allow all|allow|continue|ok|okay)$/i,
          /^(dismiss|close|no thanks|reject all|decline)$/i,
        ];
        const shown = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return (
            r.width > 40 && r.height > 20 && cs.visibility !== 'hidden' && cs.display !== 'none'
          );
        };
        const banners = [
          ...document.querySelectorAll<HTMLElement>(
            'div,section,aside,footer,dialog,[role="dialog"]',
          ),
        ].filter((el) => {
          const cs = getComputedStyle(el);
          if (cs.position !== 'fixed' && cs.position !== 'sticky') return false;
          if (!shown(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.width * r.height > window.innerWidth * window.innerHeight * 0.7) return false; // full-page modal — clearInterceptors' job
          return CONSENT.test((el.innerText || '').slice(0, 400));
        });
        let n = 0;
        for (const banner of banners) {
          // Prefer clicking a real accept/dismiss button (records consent properly).
          const btns = [...banner.querySelectorAll<HTMLElement>('button,[role="button"],a')].filter(
            shown,
          );
          let hit: HTMLElement | null = null;
          for (const re of VERBS) {
            hit = btns.find((b) => re.test((b.textContent || '').trim())) || null;
            if (hit) break;
          }
          if (hit) hit.click();
          // ALWAYS hide the container too: many banners (e.g. jokey "we only use one
          // cookie" notices) have no standard verb button, or reappear — and for a film
          // we just need it gone. Safe because it's a fixed/sticky overlay (out of flow),
          // so removing it doesn't shift page content.
          banner.style.setProperty('display', 'none', 'important');
          n++;
        }
        return n;
      })
      .catch(() => 0);
  } catch {
    return 0;
  }
}

// After a click that may navigate (login submit, picking a company → the app),
// wait for the transition to settle before the next action.
export async function settleAfterClick(page: Page): Promise<void> {
  try {
    await page.waitForLoadState('networkidle', { timeout: 7000 });
  } catch {}
  await sleep(400);
}
