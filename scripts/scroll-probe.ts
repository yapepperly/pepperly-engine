// Diagnostic: is the steppy scroll paint/JS-bound (browser can't produce smooth
// scroll positions) or capture-bound (browser is fine, avfoundation drops frames)?
// Runs the SAME rAF scroll as shoot.js scrollThrough and reports the achieved
// frame rate + per-frame scroll deltas — WITHOUT any screen capture.
import { chromium } from 'playwright';

const url = process.argv[2] || 'https://resend.com/';
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1512, height: 957 } });
await page.goto(url, { waitUntil: 'domcontentloaded' });
try {
  await page.waitForLoadState('networkidle', { timeout: 8000 });
} catch {}

const stats = await page.evaluate(async () => {
  const vh = window.innerHeight;
  const startY = window.scrollY;
  const destY = Math.min(document.documentElement.scrollHeight - vh, startY + 3000);
  const dist = destY - startY;
  const ms = 5000; // same scale as a 5s scrollThrough
  const roots = [document.documentElement, document.body, document.scrollingElement].filter(
    (el): el is HTMLElement => el != null,
  );
  roots.forEach((el) => {
    el.style.scrollBehavior = 'auto';
  });
  const ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
  const samples: Array<{ dt: number; y: number }> = [];
  const t0 = performance.now();
  await new Promise<void>((resolve) => {
    let last = t0;
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / ms);
      window.scrollTo(0, startY + dist * ease(p));
      samples.push({ dt: +(now - last).toFixed(1), y: Math.round(window.scrollY) });
      last = now;
      if (p < 1) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
  // achieved fps = #frames / elapsed seconds; jank = how many gaps > 25ms (i.e. <40fps)
  const elapsed = (performance.now() - t0) / 1000;
  const dts = samples.map((s) => s.dt).slice(1);
  const long = dts.filter((d) => d > 25).length;
  const max = Math.max(...dts);
  const distinctY = new Set(samples.map((s) => s.y)).size;
  return {
    frames: samples.length,
    elapsedSec: +elapsed.toFixed(2),
    achievedFps: +(samples.length / elapsed).toFixed(1),
    distinctScrollPositions: distinctY,
    longGaps_over25ms: long,
    maxGapMs: +max.toFixed(1),
    medianDtMs: +dts.sort((a, b) => a - b)[Math.floor(dts.length / 2)].toFixed(1),
  };
});
console.log(JSON.stringify(stats, null, 2));
await browser.close();
