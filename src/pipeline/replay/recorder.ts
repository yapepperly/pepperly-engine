/// <reference lib="dom" />
// (tsconfig's lib is ES2022-only; the DOM lib is needed for the `window` refs in
// the page.evaluate / page.waitForFunction callbacks that run inside the browser.)
//
// Guided-replay recorder: films a captured rrweb session as a clean walkthrough.
//
// A DOM-demo is captured in the browser extension (rrweb events — DOM snapshot +
// mutations + interactions). Here we reconstruct it in a headless Chromium page and
// let guided-render.js regenerate smooth scroll + a synthetic cursor, while
// Playwright's recordVideo screencast films the result to a .webm. The caller
// encodes that to mp4 (editStudio) and runs it through the normal pipeline.
//
// Fully headless & self-contained: the page is built with setContent (no external
// navigation) and the rrweb bundles + events are injected as local script tags.
import { chromium } from 'playwright';
import path from 'path';
import fs from 'fs/promises';
import { fileURLToPath } from 'url';
import { logger } from '../../logger.js';

const log = logger('replay-recorder');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(HERE, 'vendor');
const GUIDED_SCRIPT = path.join(HERE, 'guided-render.js');

export interface Viewport {
  width: number;
  height: number;
}

export interface RecordGuidedReplayArgs {
  /** rrweb events array captured by the extension. */
  events: unknown[];
  /** Directory the .webm is written into (created if missing). */
  outDir: string;
  /** Override the recorded viewport (defaults to the events' Meta event). */
  viewport?: Viewport;
  headless?: boolean;
  /** Hard cap on how long we wait for the replay to finish (ms). */
  timeoutMs?: number;
  /** Passed to guided-render as window.__PEPPERLY_OPTS (dwellMs, pxPerSec, …). */
  opts?: Record<string, number>;
}

export interface RecordGuidedReplayResult {
  /** Path to the recorded .webm (encode to mp4 downstream). */
  videoPath: string;
  viewport: Viewport;
  /** Wall-clock length of the guided playback, in seconds. */
  durationSec: number;
  /**
   * Seconds of blank lead-in at the FRONT of the video (white shell + player mount
   * + font loading, all filmed before content is ready). The caller trims this.
   */
  leadInSec: number;
}

/**
 * Fetch remote web-font URLs referenced in the capture and inline them as `data:`
 * URLs, so the headless replay renders the page's real typography.
 *
 * rrweb keeps `@font-face { src: url(<origin URL>) }` as-is, and those fonts are
 * commonly served WITHOUT CORS headers (no `access-control-allow-origin`). A replay
 * runs on a different origin, so the browser fetches the font cross-origin but then
 * REFUSES TO APPLY it, silently falling back to a system font. That quietly breaks
 * typography — e.g. a heading tuned with `word-spacing:-0.3em` for a wide monospace
 * webfont collapses its spaces ("Shared AI" -> "SharedAI") once it lands on Arial.
 *
 * Fetching in Node has no CORS restriction, so we bake the bytes in ahead of time.
 * Failures are non-fatal: the URL is left remote and the browser falls back as before.
 */
export async function inlineRemoteFonts(events: unknown[]): Promise<unknown[]> {
  // JSON.stringify does not escape '/', so font URLs appear verbatim in the text.
  const raw = JSON.stringify(events);
  const urls = new Set<string>();
  const re = /https?:\/\/[^"'()\s\\]+?\.(?:woff2|woff|ttf|otf)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) urls.add(m[0]);
  if (!urls.size) return events;

  const mimeOf = (u: string) => {
    const ext = u.split('?')[0].split('.').pop()!.toLowerCase();
    return ext === 'woff2' ? 'font/woff2' : ext === 'woff' ? 'font/woff' : ext === 'otf' ? 'font/otf' : 'font/ttf';
  };

  let out = raw;
  let inlined = 0;
  await Promise.all(
    [...urls].map(async (u) => {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) return;
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length || buf.length > 4_000_000) return; // skip empty / pathological faces
        const dataUrl = `data:${mimeOf(u)};base64,${buf.toString('base64')}`;
        out = out.split(u).join(dataUrl); // replace every occurrence of this URL
        inlined++;
      } catch {
        /* leave remote; the browser will fall back */
      }
    }),
  );
  if (!inlined) return events;
  log.info('inlined remote fonts', { found: urls.size, inlined });
  try {
    return JSON.parse(out) as unknown[];
  } catch {
    return events; // never let a bad rewrite break the render
  }
}

/** Read the recorded viewport from the first rrweb Meta event (type 4). */
function viewportFromEvents(events: unknown[]): Viewport {
  for (const e of events) {
    const ev = e as { type?: number; data?: { width?: number; height?: number } };
    if (ev && ev.type === 4 && ev.data && ev.data.width && ev.data.height) {
      return { width: ev.data.width, height: ev.data.height };
    }
  }
  return { width: 1280, height: 720 };
}

export async function recordGuidedReplay({
  events,
  outDir,
  viewport,
  headless = true,
  timeoutMs = 180_000,
  opts,
}: RecordGuidedReplayArgs): Promise<RecordGuidedReplayResult> {
  if (!Array.isArray(events) || events.length < 2) {
    throw new Error('recordGuidedReplay: events array is empty or too short');
  }
  // Bake remote (CORS-less) web-fonts into the capture so real typography renders.
  events = await inlineRemoteFonts(events);
  const vp = viewport || viewportFromEvents(events);
  const { width: VW, height: VH } = vp;
  await fs.mkdir(outDir, { recursive: true });

  const browser = await chromium.launch({
    headless,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [
      '--no-sandbox',
      '--disable-blink-features=AutomationControlled',
      // we scroll programmatically, so never paint a scrollbar gutter (the stray
      // light strip down the right edge of the replay)
      '--hide-scrollbars',
      // lift the vsync/frame-rate cap so the screencast captures our smooth
      // requestAnimationFrame motion at a high rate instead of a choppy ~real-time
      // sample (otherwise slow glides read as static/steppy)
      '--disable-gpu-vsync',
      '--disable-frame-rate-limit',
      // let cloned <video>/<audio> "play" without a gesture so rrweb's media sync
      // doesn't spew benign warnings mid-render
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: VW, height: VH },
      deviceScaleFactor: 1,
      recordVideo: { dir: outDir, size: { width: VW, height: VH } },
    });
    const page = await context.newPage();
    // Video recording starts ~now; measure the blank lead-in against this.
    const recStart = Date.now();

    // Benign media races (see guided-render) shouldn't fail the render.
    page.on('pageerror', (e) => log.warn('page error (non-fatal)', { err: e.message }));

    await page.setContent(
      // Dark shell (not white) so the brief pre-content moment isn't a white flash
      // even before the lead-in trim.
      `<!doctype html><html><head><meta charset="utf-8"><style>` +
        `html,body{margin:0;padding:0;background:#0a0a0b;width:${VW}px;height:${VH}px;overflow:hidden}` +
        `</style></head><body></body></html>`,
      { waitUntil: 'load' },
    );

    await page.addStyleTag({ path: path.join(VENDOR, 'rrweb-player.css') });
    await page.addScriptTag({ path: path.join(VENDOR, 'rrweb.min.js') });
    await page.addScriptTag({ path: path.join(VENDOR, 'rrweb-player.js') });
    // Inject the events + options, then the guided player. addScriptTag(content)
    // keeps the (potentially multi-MB) payload out of the CDP evaluate arg path.
    await page.addScriptTag({
      content:
        `window.__PEPPERLY_EVENTS=${JSON.stringify(events)};` +
        `window.__PEPPERLY_OPTS=${JSON.stringify(opts || {})};`,
    });
    await page.addScriptTag({ path: GUIDED_SCRIPT });

    const startedAt = Date.now();
    // When content is painted & fonts are loaded, guided-render sets __PEPPERLY_READY.
    // Everything filmed before that is a blank lead-in the caller trims off.
    let leadInSec = 0;
    try {
      await page.waitForFunction(
        () => (window as unknown as { __PEPPERLY_READY?: boolean }).__PEPPERLY_READY === true,
        undefined,
        { timeout: timeoutMs, polling: 100 },
      );
      leadInSec = +((Date.now() - recStart) / 1000).toFixed(2);
    } catch {
      /* if it never signals, don't trim */
    }
    await page.waitForFunction(() => (window as unknown as { __PEPPERLY_DONE?: boolean }).__PEPPERLY_DONE === true, undefined, {
      timeout: timeoutMs,
      polling: 200,
    });
    const renderErr = await page.evaluate(
      () => (window as unknown as { __PEPPERLY_ERROR?: string }).__PEPPERLY_ERROR || null,
    );
    if (renderErr) throw new Error(`guided render failed: ${renderErr}`);
    const durationSec = +((Date.now() - startedAt) / 1000).toFixed(2);

    const video = page.video();
    await context.close(); // flushes the webm to disk
    const videoPath = video ? await video.path().catch(() => null) : null;
    if (!videoPath) throw new Error('recordGuidedReplay: no video produced');

    log.info('guided replay recorded', { videoPath, durationSec, leadInSec, viewport: vp });
    return { videoPath, viewport: vp, durationSec, leadInSec };
  } finally {
    await browser.close().catch(() => {});
  }
}
