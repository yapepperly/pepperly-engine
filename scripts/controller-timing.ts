// Isolate navigation reliability + per-step timing, NO recording.
import { Controller } from '../src/controller/controller.js';

const c = new Controller();
const t0 = Date.now();
const mark = (label: string) => console.log(`+${String(Date.now() - t0).padStart(5)}ms  ${label}`);

async function main() {
  await c.openChrome();
  mark('openChrome (existing instance, new tab) done');
  const { w, h } = await c.screenSize();
  mark(`screenSize ${w}x${h}`);
  await c.positionWindow('Google Chrome', 0, 25, w, h - 25);
  mark('positionWindow done');

  await c.goto('example.com', { loadWaitMs: 3000 });
  mark('goto example.com done');

  const { execFile } = await import('child_process');
  execFile(
    'osascript',
    ['-e', 'tell application "Google Chrome" to get URL of active tab of front window'],
    (e, sout) => {
      mark('active tab = ' + (sout || '').trim());
    },
  );
}
main().catch((e: unknown) => {
  console.error('FAILED:', e instanceof Error ? e.message : e);
  process.exit(1);
});
