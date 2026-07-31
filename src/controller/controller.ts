// The CONTROLLER — the "film crew" for real-screen shoots. It wraps three
// OS-level primitives, each proven on macOS 15 (see scratchpad/controller.sh):
//
//   • camera   — ffmpeg avfoundation screen recording
//   • mouse    — cliclick (CoreGraphics events): move / click / drag / smooth
//   • keyboard — cliclick: per-char type / key / modifier combo / atomic paste
//
// Everything here drives the machine exactly like a human would — real cursor,
// real keystrokes, real screen pixels — so whatever it records is genuine
// motion, not a composited screenshot.
//
// HARD-WON RULES baked in (do not "simplify" these away):
//   1. Select the screen device BY NAME ("Capture screen 0"), never by numeric
//      index — a Continuity Camera (iPhone) connecting mid-session shuffles
//      indices and index 2 silently becomes the webcam.
//   2. Hold the display awake (caffeinate) for the whole take — an asleep
//      display records pure black at a 1920x1440 fallback resolution.
//   3. Enter URLs via atomic clipboard PASTE — Chrome's omnibox autocomplete
//      mutates/re-selects the field on every keystroke and drops chars.
//   4. Focus + select-all before entering text, else it appends.
//   5. Per-char typing is reliable for ordinary form fields (not the omnibox);
//      cliclick's -w spaces events only BETWEEN commands, so type one char per
//      command.
import { spawn, execFile, type ChildProcess } from 'child_process';
import { NO_PROMPT_FLAGS, seedProfilePrefs } from './chrome-prefs.js';
import { logger } from '../logger.js';
import type {
  ShootControllerLike,
  Point,
  ScreenSize,
  MoveSmoothOpts,
  ClickSmoothOpts,
  TypeOpts,
  LaunchChromeOpts,
  StartRecordingOpts,
  StopRecordingOpts,
} from './types.js';

const log = logger('controller');

// Promisified one-shot process runner. Returns trimmed stdout.
function run(cmd: string, args: string[], { input }: { input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err)
        return reject(new Error(`${cmd} ${args.join(' ')} failed: ${err.message} ${stderr || ''}`));
      resolve((stdout || '').trim());
    });
    if (input !== undefined) {
      child.stdin?.write(input);
      child.stdin?.end();
    }
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Cubic ease-in-out — natural cursor acceleration/deceleration for smooth moves.
const easeInOut = (t: number): number =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

/** Constructor options for the macOS controller. */
export interface ControllerOpts {
  ffmpeg?: string;
  cliclick?: string;
  screenDevice?: string;
  fps?: number;
  typeDelayMs?: number;
}

/** Live recording state between startRecording and stopRecording. */
interface RecState {
  ff: ChildProcess;
  caffeinate: ChildProcess;
  outPath: string;
  stderrRef: () => string;
}

export class Controller implements ShootControllerLike {
  ffmpeg: string;
  cliclick: string;
  screenDevice: string;
  fps: number;
  typeDelayMs: number;
  private _rec: RecState | null;
  private _screen: ScreenSize | null;

  constructor(opts: ControllerOpts = {}) {
    this.ffmpeg = opts.ffmpeg || 'ffmpeg';
    this.cliclick = opts.cliclick || 'cliclick';
    this.screenDevice = opts.screenDevice || 'Capture screen 0';
    this.fps = opts.fps || 30;
    this.typeDelayMs = opts.typeDelayMs || 90; // per-char keystroke spacing
    this._rec = null; // { ffmpeg, caffeinate, outPath }
    this._screen = null; // cached logical screen size
  }

  // ── cliclick helper ──────────────────────────────────────────────────────
  // Runs a chained cliclick command. We ALWAYS pass -w explicitly (default 0):
  // cliclick otherwise injects a ~100ms wait between EVERY command, which makes
  // a chained smooth-move of ~100 steps take ~11s instead of <1s. With -w 0,
  // only our own explicit `w:<ms>` tokens (or globalWaitMs) control timing.
  _cc(args: string[], { globalWaitMs = 0 }: { globalWaitMs?: number } = {}): Promise<string> {
    return run(this.cliclick, ['-w', String(globalWaitMs), ...args]);
  }

  // ── mouse ─────────────────────────────────────────────────────────────────
  async pos(): Promise<Point> {
    const p = await this._cc(['p:']);
    const [x, y] = p.split(',').map(Number);
    return { x, y };
  }

  async move(x: number, y: number): Promise<void> {
    await this._cc([`m:${Math.round(x)},${Math.round(y)}`]);
  }

  // Human-like move: interpolate from the current cursor to (x,y) with eased
  // velocity. cliclick has a ~100ms floor PER command (move or wait), so we do
  // NOT add explicit waits — instead we pick the step count so cliclick's own
  // per-step latency IS the animation timing (~STEP_MS per step). A single
  // chained invocation of N moves takes ~N*100ms and reads as a smooth glide.
  async moveSmooth(x: number, y: number, { durationMs = 600 }: MoveSmoothOpts = {}): Promise<void> {
    const STEP_MS = 100; // empirical cliclick per-command floor
    const from = await this.pos();
    const steps = Math.max(4, Math.min(18, Math.round(durationMs / STEP_MS)));
    const args: string[] = [];
    for (let i = 1; i <= steps; i++) {
      const t = easeInOut(i / steps);
      args.push(
        `m:${Math.round(from.x + (x - from.x) * t)},${Math.round(from.y + (y - from.y) * t)}`,
      );
    }
    await this._cc(args);
  }

  async click(x?: number | null, y?: number | null): Promise<void> {
    if (x != null && y != null) await this._cc([`c:${Math.round(x)},${Math.round(y)}`]);
    else await this._cc(['c:.']); // click at current position
  }

  async clickSmooth(
    x: number,
    y: number,
    { durationMs = 600, settleMs = 120 }: ClickSmoothOpts = {},
  ): Promise<void> {
    await this.moveSmooth(x, y, { durationMs });
    if (settleMs) await sleep(settleMs);
    await this.click();
  }

  async drag(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    await this._cc([
      `dd:${Math.round(x1)},${Math.round(y1)}`,
      `du:${Math.round(x2)},${Math.round(y2)}`,
    ]);
  }

  // ── keyboard ────────────────────────────────────────────────────────────
  // Typing for ORDINARY form fields (NOT the omnibox — see goto/paste). cliclick
  // has a ~100ms floor per command, so per-CHAR typing is needlessly slow. Form
  // fields don't mutate/drop multi-char input (unlike the autocompleting
  // omnibox), so we type in small CHUNKS: ~chunk chars per ~100ms reads as fast,
  // natural progressive typing instead of a 5s-per-field crawl.
  async type(text: string, { chunk = 4 }: TypeOpts = {}): Promise<void> {
    if (!text) return;
    const parts: string[] = [];
    for (let i = 0; i < text.length; i += chunk) parts.push(`t:${text.slice(i, i + chunk)}`);
    await this._cc(parts);
  }

  async key(name: string): Promise<void> {
    await this._cc([`kp:${name}`]);
  } // e.g. 'return','space','page-down','esc'
  async enter(): Promise<void> {
    await this.key('return');
  } // submit a field / search (platform-correct keysym)

  // Modifier combo, e.g. combo('cmd','a'). letterKey is a single character.
  async combo(modifier: string, letterKey: string): Promise<void> {
    await this._cc([`kd:${modifier}`, `t:${letterKey}`, `ku:${modifier}`]);
  }
  async selectAll(): Promise<void> {
    await this.combo('cmd', 'a');
  } // select field contents (macOS modifier)

  // Atomic paste — the bulletproof way to enter text immune to async field
  // mutation (Chrome omnibox autocomplete). Still OS-driven (Cmd+V).
  async paste(text: string): Promise<void> {
    await run('pbcopy', [], { input: text });
    await this.combo('cmd', 'v');
  }

  async wait(ms: number): Promise<void> {
    await sleep(ms);
  }

  // ── browser stage helpers (osascript = stage setup, not faked input) ──────
  async screenSize(): Promise<ScreenSize> {
    if (this._screen) return this._screen;
    const out = await run('osascript', [
      '-e',
      'tell application "Finder" to get bounds of window of desktop',
    ]);
    const [, , w, h] = out.split(',').map((s) => Number(s.trim()));
    this._screen = { w, h };
    return this._screen;
  }

  // Launch a DEDICATED, CLEAN Chrome instance for the shoot: its own profile
  // dir => no clutter tabs, no "switch to this tab" ambiguity, no signed-in
  // notifications, and a single window we fully control. This is also the seam
  // for stage isolation later (a throwaway profile == a clean stage).
  async launchChrome(
    url = 'about:blank',
    {
      profileDir = '/tmp/pepperly-chrome-profile',
      warmupMs = 2800,
      remoteDebugPort = null,
    }: LaunchChromeOpts = {},
  ): Promise<void> {
    await seedProfilePrefs(profileDir);
    const args = [
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      ...NO_PROMPT_FLAGS,
    ];
    // For the SHOOT: open a debugging port so Playwright can connect over CDP to
    // this same real Chrome (read/scroll the DOM) while the controller drives
    // real OS input and ffmpeg records the screen.
    if (remoteDebugPort) args.push(`--remote-debugging-port=${remoteDebugPort}`);
    args.push('--new-window', url);
    spawn('open', ['-na', 'Google Chrome', '--args', ...args], { stdio: 'ignore' });
    await sleep(warmupMs);
  }

  // Bring an already-running Chrome forward and open a fresh tab.
  async openChrome(): Promise<void> {
    await run('osascript', [
      '-e',
      `
tell application "Google Chrome"
  activate
  if (count of windows) = 0 then make new window
  tell front window to make new tab with properties {URL:"about:blank"}
end tell`,
    ]);
    await sleep(400);
  }

  // Pin a window to a known box so coordinate choreography is deterministic.
  async positionWindow(app: string, x: number, y: number, w: number, h: number): Promise<void> {
    await run('osascript', [
      '-e',
      `
tell application "System Events" to tell process "${app}"
  try
    set position of front window to {${Math.round(x)}, ${Math.round(y)}}
    set size of front window to {${Math.round(w)}, ${Math.round(h)}}
  end try
end tell`,
    ]);
    await sleep(250);
  }

  // Navigate the front Chrome tab to a URL via real OS input. The focus +
  // select-all + paste + Return MUST be one chained cliclick invocation: a
  // lone trailing Return in its own process doesn't commit the omnibox (the
  // event source is torn down before Chrome registers it). This mirrors the
  // proven bash sequence exactly.
  async goto(url: string, { loadWaitMs = 2500 }: { loadWaitMs?: number } = {}): Promise<void> {
    await run('pbcopy', [], { input: url });
    await this._cc([
      'kd:cmd',
      't:l',
      'ku:cmd',
      'w:700', // focus omnibox
      'kd:cmd',
      't:a',
      'ku:cmd',
      'w:300', // select-all (replace, not append)
      'kd:cmd',
      't:v',
      'ku:cmd',
      'w:600', // atomic paste
      'kp:return', // commit — in the SAME invocation
    ]);
    if (loadWaitMs) await sleep(loadWaitMs);
  }

  async scrollPageDown(times = 1): Promise<void> {
    for (let i = 0; i < times; i++) {
      await this.key('page-down');
      await sleep(250);
    }
  }
  async scrollPageUp(times = 1): Promise<void> {
    for (let i = 0; i < times; i++) {
      await this.key('page-up');
      await sleep(250);
    }
  }

  // ── camera ────────────────────────────────────────────────────────────────
  // Start recording the screen to outPath. Keeps the display awake for the
  // whole take. Resolves once ffmpeg has warmed up (warmupMs).
  async startRecording(
    outPath: string,
    { warmupMs = 1200, cursor = true }: StartRecordingOpts = {},
  ): Promise<string> {
    if (this._rec) throw new Error('already recording');
    // caffeinate: -d no display sleep, -i no idle sleep, -u declare user active.
    const caffeinate = spawn('caffeinate', ['-d', '-i', '-u'], { stdio: 'ignore' });
    const args = [
      '-y',
      '-f',
      'avfoundation',
      ...(cursor ? ['-capture_cursor', '1', '-capture_mouse_clicks', '1'] : []),
      '-framerate',
      String(this.fps),
      '-i',
      this.screenDevice,
      // GPU (VideoToolbox) H.264 for the live capture. The previous default
      // (libx264, preset medium) had to encode the FULL Retina screen at 30fps in
      // real time while a heavy headful Chrome was also rendering — it couldn't keep
      // up, so avfoundation dropped fresh frames and duplicated the last one to hold
      // 30fps CFR. That is the steppy/stuttery scroll (measured: only ~1/3 of frames
      // unique during a scroll). Offloading encode to the GPU frees the CPU for
      // Chrome's paint and lets the grabber deliver genuinely distinct frames.
      // -realtime 1 prioritises latency; a high bitrate keeps this intermediate
      // near-lossless (the edit re-encodes to 1080p downstream).
      '-c:v',
      'h264_videotoolbox',
      '-realtime',
      '1',
      '-b:v',
      '40M',
      '-pix_fmt',
      'yuv420p',
      outPath,
    ];
    const ff = spawn(this.ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    ff.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });
    ff.on('error', (e) => log.error('ffmpeg spawn error', { err: e.message }));
    this._rec = { ff, caffeinate, outPath, stderrRef: () => stderr };
    await sleep(warmupMs); // let avfoundation warm up before choreography starts
    log.info('recording started', { outPath, device: this.screenDevice, fps: this.fps });
    return outPath;
  }

  // Stop recording gracefully: send 'q' so ffmpeg finalizes the moov atom
  // (SIGKILL would corrupt the MP4). Falls back to SIGINT then SIGTERM.
  async stopRecording({ tailMs = 600, timeoutMs = 8000 }: StopRecordingOpts = {}): Promise<string> {
    if (!this._rec) throw new Error('not recording');
    const { ff, caffeinate, outPath } = this._rec;
    if (tailMs) await sleep(tailMs); // capture a beat after the last action
    const done = new Promise((resolve) => ff.on('close', resolve));
    try {
      ff.stdin?.write('q');
      ff.stdin?.end();
    } catch {}
    const timer = setTimeout(() => {
      try {
        ff.kill('SIGINT');
      } catch {}
    }, 3000);
    const hardTimer = setTimeout(() => {
      try {
        ff.kill('SIGTERM');
      } catch {}
    }, timeoutMs);
    await done;
    clearTimeout(timer);
    clearTimeout(hardTimer);
    try {
      caffeinate.kill();
    } catch {}
    this._rec = null;
    log.info('recording stopped', { outPath });
    return outPath;
  }
}
