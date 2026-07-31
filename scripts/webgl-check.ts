// Checks whether a WebGL context is obtainable in the container under the current
// SHOOT_GL mode — the thing forced-SwiftShader was meant to guarantee.
import { chromium, type Browser } from 'playwright';
import { LinuxController } from '../src/controller/controller-linux.js';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const c = new LinuxController();
await c.launchChrome('about:blank', { remoteDebugPort: 9222, warmupMs: 3000 });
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
const page = browser.contexts()[0].pages()[0];
const r = await page.evaluate(() => {
  const cv = document.createElement('canvas');
  // 'experimental-webgl' is a legacy context id some older browsers used; cast
  // documents that both branches are really a WebGLRenderingContext.
  const gl = (cv.getContext('webgl') ||
    cv.getContext('experimental-webgl')) as WebGLRenderingContext | null;
  if (!gl) return { webgl: false, renderer: null };
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    webgl: true,
    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
  };
});
console.log(
  `SHOOT_GL=${process.env.SHOOT_GL || 'swiftshader'}  WEBGL=${r.webgl}  renderer="${r.renderer}"`,
);
process.exit(0);
