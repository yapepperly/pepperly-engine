// macOS counterpart of paint-probe.mjs — runs the SAME rAF scroll on the REAL
// Mac Chrome (GPU) via the macOS Controller, measuring true painted-frame cadence
// and recording it. Proves whether the GPU is the difference vs the container.
// Usage: node scripts/mac-paint-probe.mjs <url> [outfile]
import { chromium, type Browser } from 'playwright';
import { execFileSync } from 'child_process';
import { Controller } from '../src/controller/controller.js';

const url = process.argv[2] || 'https://pepperly.dev';
const out = process.argv[3] || null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const c = new Controller({ ffmpeg: '/opt/homebrew/bin/ffmpeg' });
await c.launchChrome('about:blank', { remoteDebugPort: 9222, warmupMs: 3000 });
try {
  await c.positionWindow('Google Chrome', 0, 0, 1512, 982);
} catch {}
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
await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
await sleep(1500);

if (out) {
  await c.startRecording(out, { warmupMs: 1000 });
}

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
  const t0 = performance.now();
  await new Promise<void>((resolve) => {
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / ms);
      window.scrollTo(0, startY + dist * ease(p));
      ts.push(now);
      if (p < 1) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
  const gaps: number[] = [];
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  gaps.sort((a, b) => a - b);
  const elapsed = ts[ts.length - 1] - ts[0];
  return {
    frames: ts.length,
    fps: +(ts.length / (elapsed / 1000)).toFixed(1),
    medGap: +(gaps[Math.floor(gaps.length * 0.5)] || 0).toFixed(0),
    p90Gap: +(gaps[Math.floor(gaps.length * 0.9)] || 0).toFixed(0),
    maxGap: +(gaps[gaps.length - 1] || 0).toFixed(0),
  };
});

if (out) await c.stopRecording();
console.log(
  `MAC PAINT: fps=${result.fps}  frames=${result.frames}/5s  medGap=${result.medGap}ms  p90=${result.p90Gap}ms  MAXgap=${result.maxGap}ms`,
);
try {
  if (browser) await browser.close();
} catch {}
try {
  execFileSync('pkill', ['-f', 'user-data-dir=/tmp/pepperly-chrome-profile']);
} catch {}
process.exit(0);
