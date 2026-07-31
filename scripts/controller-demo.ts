// Proves the Controller API end-to-end: open Chrome, record the screen, drive
// the omnibox to pepperly.dev with real OS input, move the cursor cinematically,
// scroll, then stop. Usage: node scripts/controller-demo.js [url] [outPath]
import { Controller } from '../src/controller/controller.js';

const url = process.argv[2] || 'pepperly.dev';
const out = process.argv[3] || '/tmp/controller_demo.mp4';

const c = new Controller({ ffmpeg: '/opt/homebrew/bin/ffmpeg' });

async function main() {
  const { w, h } = await c.screenSize();
  console.log('screen', w, h);

  // Stage: bring Chrome forward, fresh tab, window pinned to a known box so
  // coordinate choreography is deterministic. (Single instance — launchChrome's
  // dedicated-profile path is for isolated environments, a later step.)
  await c.openChrome();
  await c.positionWindow('Google Chrome', 0, 25, w, h - 25);

  // Roll camera.
  await c.startRecording(out);

  // Act 1 — type the URL (atomic paste) and load.
  await c.goto(url, { loadWaitMs: 3000 });

  // Act 2 — cinematic cursor: glide across the hero, pause, glide to a CTA-ish
  // area. (No real target resolution yet — this just proves smooth OS moves.)
  await c.moveSmooth(w * 0.25, h * 0.45, { durationMs: 700 });
  await c.wait(400);
  await c.moveSmooth(w * 0.5, h * 0.75, { durationMs: 700 });
  await c.wait(400);

  // Act 3 — scroll down the page, then back up.
  await c.scrollPageDown(2);
  await c.wait(500);
  await c.scrollPageUp(1);
  await c.wait(400);

  await c.stopRecording();

  // Verify navigation independent of the recording.
  const { execFile } = await import('child_process');
  execFile(
    'osascript',
    ['-e', 'tell application "Google Chrome" to get URL of active tab of front window'],
    (e, sout) => console.log('active tab:', (sout || '').trim(), '\nsaved:', out),
  );
}

main().catch((e) => {
  console.error('DEMO FAILED:', e.message);
  process.exit(1);
});
