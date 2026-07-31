// Ground-truth paint-rate probe. Launches the SAME container Chromium the shoot
// uses, navigates to a URL, and runs the SAME rAF scroll the pipeline uses while
// measuring the ACTUAL painted-frame cadence (performance.now per rAF tick) —
// codec/capture independent. Optionally runs a concurrent x11grab recording so we
// can compare "paint fps with encode running" vs "without", isolating CPU
// contention. Usage: node scripts/paint-probe.mjs <url> [rec]
import { chromium, type Browser } from 'playwright';
import { LinuxController } from '../src/controller/controller-linux.js';

const url = process.argv[2] || 'https://resend.com';
const rec = process.argv[3] === 'rec';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const c = new LinuxController();
await c.launchChrome(url, { remoteDebugPort: 9222, warmupMs: 3500 });
let browser: Browser | undefined;
for (let i = 0; i < 20; i++) {
  try {
    browser = await chromium.connectOverCDP('http://127.0.0.1:9222');
    break;
  } catch {
    await sleep(800);
  }
}
if (!browser) throw new Error('failed to connect to Chrome over CDP');
const ctx = browser.contexts()[0];
const page = ctx.pages()[0];
await page.waitForLoadState('networkidle').catch(() => {});
await sleep(1500);

if (process.env.PREWARM === '1') {
  // Scroll through the whole page once (off-camera) so lazy content loads and
  // images decode + cache — then the filmed pass has no decode/layout freezes.
  // Bounded (max 50 steps) so a very tall page can't hang the prewarm.
  await page
    .evaluate(async () => {
      const vh = window.innerHeight,
        max = document.documentElement.scrollHeight;
      const stepY = Math.max(1, Math.round(vh * 0.8));
      const steps = Math.min(50, Math.ceil(max / stepY));
      for (let i = 0; i <= steps; i++) {
        window.scrollTo(0, i * stepY);
        await new Promise((r) => setTimeout(r, 90));
      }
      window.scrollTo(0, 0);
    })
    .catch(() => {});
  await sleep(1200); // let decodes/lazy content settle
}

const OUT = process.env.OUT || '/tmp/probe.mp4';
if (rec) {
  await c.startRecording(OUT, { warmupMs: 800 });
}

if (process.env.CALM === '1') {
  await page.evaluate(() => {
    try {
      document.getAnimations().forEach((a) => a.pause());
    } catch {}
    document.querySelectorAll('video,audio').forEach((m) => {
      try {
        (m as HTMLMediaElement).pause();
      } catch {}
    });
    const s = document.createElement('style');
    s.textContent =
      '*,*::before,*::after{animation:none!important;transition:none!important}*{backdrop-filter:none!important;filter:none!important}';
    document.documentElement.appendChild(s);
    // Save the REAL rAF for our own measure/scroll loop, then neuter the page's so
    // canvas/WebGL/JS animation loops stop burning CPU during the filmed scroll.
    (window as typeof window & { __realRAF?: typeof requestAnimationFrame }).__realRAF =
      window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = () => 0;
    window.cancelAnimationFrame = () => {};
  });
}

// The exact rAF scroll the pipeline runs, but instrumented: record each painted
// frame's timestamp + scroll position over a 5s glide from top toward mid-page.
const result = await page.evaluate(async () => {
  const roots = [document.documentElement, document.body, document.scrollingElement].filter(
    (el): el is HTMLElement => el != null,
  );
  roots.forEach((el) => {
    el.style.scrollBehavior = 'auto';
  });
  const vh = window.innerHeight;
  const maxY = Math.max(0, document.documentElement.scrollHeight - vh);
  const startY = 0,
    destY = Math.min(maxY, 4000),
    dist = destY - startY;
  const ms = 5000,
    ease = (p: number) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
  const ts: number[] = [];
  // measure at true paint rate even when page rAF is neutered
  const raf =
    (window as typeof window & { __realRAF?: typeof requestAnimationFrame }).__realRAF ||
    window.requestAnimationFrame.bind(window);
  const t0 = performance.now();
  await new Promise<void>((resolve) => {
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / ms);
      window.scrollTo(0, startY + dist * ease(p));
      ts.push(now);
      if (p < 1) raf(step);
      else resolve();
    };
    raf(step);
  });
  const gaps: number[] = [];
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  gaps.sort((a, b) => a - b);
  const elapsed = ts[ts.length - 1] - ts[0];
  const med = gaps[Math.floor(gaps.length * 0.5)] || 0;
  const p90 = gaps[Math.floor(gaps.length * 0.9)] || 0;
  const max = gaps[gaps.length - 1] || 0;
  return {
    frames: ts.length,
    elapsedMs: Math.round(elapsed),
    fps: +(ts.length / (elapsed / 1000)).toFixed(1),
    medGap: +med.toFixed(0),
    p90Gap: +p90.toFixed(0),
    maxGap: +max.toFixed(0),
  };
});

if (rec) await c.stopRecording();
await c.cleanup();
console.log(
  `REC=${rec}  PAINT: fps=${result.fps}  frames=${result.frames}/${(result.elapsedMs / 1000).toFixed(1)}s  medGap=${result.medGap}ms  p90=${result.p90Gap}ms  MAXgap=${result.maxGap}ms`,
);
process.exit(0);
