// LINUX controller backend — the ISOLATED stage. Chromium renders into a virtual
// framebuffer (Xvfb) that exists on no physical screen; xdotool drives real
// OS-level input INTO that display; ffmpeg x11grab records it. Nothing touches a
// physical desktop, nothing else is ever in frame, and it runs headless / in
// parallel / on a server. Mirrors the public surface the shoot uses from the
// macOS Controller so shoot.js is platform-agnostic.
//
// Bonus over macOS: Chromium runs --kiosk filling the display, so the recording
// is PURE page (no browser chrome) and no crop is needed.
import { spawn, execFile, type ChildProcess } from 'child_process';
import { unlink } from 'fs/promises';
import { NO_PROMPT_FLAGS, seedProfilePrefs } from './chrome-prefs.js';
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const easeInOut = (t: number): number =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
const even = (n: number): number => Math.round(n / 2) * 2; // yuv420p + x11grab need even dims

function run(
  cmd: string,
  args: string[],
  { input, env }: { input?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 4 << 20, env }, (err, stdout, stderr) => {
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

/** Constructor options for the Linux controller. */
export interface LinuxControllerOpts {
  display?: string;
  width?: number;
  height?: number;
  ffmpeg?: string;
  chromium?: string;
}

/** Live recording state between startRecording and stopRecording. */
interface RecState {
  ff: ChildProcess;
  outPath: string;
  recPath: string;
}

// Chrome GL flag presets keyed by SHOOT_GL — see launchChrome comment below.
// Indexed with a non-null assertion (not `!` for safety, but to preserve the
// original behavior of throwing if an unrecognized SHOOT_GL value is spread).
const GL_FLAG_PRESETS: Record<string, string[]> = {
  hybrid: ['--disable-gpu', '--enable-unsafe-swiftshader'],
  disablegpu: ['--disable-gpu'],
  swiftshader: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
};

export class LinuxController implements ShootControllerLike {
  display: string;
  width: number;
  height: number;
  ffmpeg: string;
  chromium: string;
  env: NodeJS.ProcessEnv;
  private _xvfb: ChildProcess | null;
  private _chrome: ChildProcess | null;
  private _rec: RecState | null;

  constructor(opts: LinuxControllerOpts = {}) {
    this.display = opts.display || process.env.SHOOT_DISPLAY || ':99';
    this.width = even(opts.width || 1512);
    this.height = even(opts.height || 982);
    this.ffmpeg = opts.ffmpeg || process.env.FFMPEG_PATH || 'ffmpeg';
    this.chromium = opts.chromium || process.env.CHROMIUM_PATH || '/usr/bin/chromium';
    // A modern cursor theme (DMZ-White: clean white pointer with a dark edge,
    // legible on a light UI) so the recorded cursor isn't the dated default X
    // pointer. Falls back gracefully if the theme isn't installed.
    this.env = {
      ...process.env,
      DISPLAY: this.display,
      XCURSOR_THEME: process.env.XCURSOR_THEME || 'DMZ-White',
      XCURSOR_SIZE: process.env.XCURSOR_SIZE || '30',
    };
    this._xvfb = null;
    this._chrome = null;
    this._rec = null;
  }

  _x(args: Array<string | number>): Promise<string> {
    return run('xdotool', args.map(String), { env: this.env });
  }

  async startDisplay(): Promise<void> {
    if (this._xvfb) return;
    this._xvfb = spawn(
      'Xvfb',
      [this.display, '-screen', '0', `${this.width}x${this.height}x24`, '-ac', '-nolisten', 'tcp'],
      { stdio: 'ignore' },
    );
    await sleep(900);
  }

  async screenSize(): Promise<ScreenSize> {
    return { w: this.width, h: this.height };
  }

  async pos(): Promise<Point> {
    const o = await this._x(['getmouselocation', '--shell']);
    return { x: +(/X=(\d+)/.exec(o)?.[1] || 0), y: +(/Y=(\d+)/.exec(o)?.[1] || 0) };
  }

  async move(x: number, y: number): Promise<void> {
    await this._x(['mousemove', Math.round(x), Math.round(y)]);
  }

  // Smooth eased move — xdotool has no 100ms-per-command floor (unlike cliclick),
  // so we can do fine-grained interpolation with real sub-frame sleeps.
  async moveSmooth(x: number, y: number, { durationMs = 600 }: MoveSmoothOpts = {}): Promise<void> {
    const from = await this.pos();
    const steps = Math.max(6, Math.min(48, Math.round(durationMs / 22)));
    const stepSleep = (durationMs / steps / 1000).toFixed(3);
    const args: Array<string | number> = [];
    for (let i = 1; i <= steps; i++) {
      const t = easeInOut(i / steps);
      args.push(
        'mousemove',
        Math.round(from.x + (x - from.x) * t),
        Math.round(from.y + (y - from.y) * t),
      );
      if (i < steps) args.push('sleep', stepSleep);
    }
    await this._x(args);
  }

  async click(x?: number | null, y?: number | null): Promise<void> {
    if (x != null && y != null) await this.move(x, y);
    await this._x(['click', '1']);
  }

  async clickSmooth(
    x: number,
    y: number,
    { durationMs = 600, settleMs = 120 }: ClickSmoothOpts = {},
  ): Promise<void> {
    await this.moveSmooth(x, y, { durationMs });
    if (settleMs) await sleep(settleMs);
    await this._x(['click', '1']);
  }

  async drag(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    await this.move(x1, y1);
    await this._x(['mousedown', '1']);
    await this.moveSmooth(x2, y2, { durationMs: 500 });
    await this._x(['mouseup', '1']);
  }

  // Real, fast typing into a focused field (40ms/char — visible but not a crawl).
  async type(text: string, _opts?: TypeOpts): Promise<void> {
    if (text) await this._x(['type', '--delay', '40', '--', text]);
  }

  async key(name: string): Promise<void> {
    await this._x(['key', name]);
  } // xdotool keysym, e.g. 'Return','Page_Down'
  async enter(): Promise<void> {
    await this.key('Return');
  } // submit a field / search (platform-correct keysym)
  async combo(mod: string, letter: string): Promise<void> {
    await this._x(['key', `${mod}+${letter}`]);
  } // e.g. ctrl+l
  async selectAll(): Promise<void> {
    await this.combo('ctrl', 'a');
  } // select field contents (Linux modifier)
  // xclip FORKS a child that owns the selection until another client takes it; with
  // execFile's piped stdio the wrapper then waits on the fork's fds FOREVER (this was
  // the 25s "paste hang" that ate the type action's whole timeout). Spawn it with
  // ignored output, wait only for stdin to flush, serve exactly ONE paste (-l 1) so
  // the fork exits on its own right after ctrl+v is pressed.
  async paste(text: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('xclip', ['-selection', 'clipboard', '-l', '1'], {
        env: this.env,
        stdio: ['pipe', 'ignore', 'ignore'],
        detached: true,
      });
      child.on('error', reject);
      child.stdin?.on('error', () => {});
      child.stdin?.end(text, () => setTimeout(resolve, 120));
      child.unref();
    });
    await this._x(['key', 'ctrl+v']);
  }
  async wait(ms: number): Promise<void> {
    await sleep(ms);
  }
  async positionWindow(): Promise<void> {
    /* no-op: kiosk fills the virtual display */
  }

  // Kill spawned children (chromium, Xvfb) so the Node process can exit cleanly
  // — otherwise a chained command (shoot && edit) never proceeds.
  async cleanup(): Promise<void> {
    for (const p of [this._chrome, this._xvfb]) {
      try {
        p?.kill('SIGKILL');
      } catch {}
    }
    this._chrome = null;
    this._xvfb = null;
  }

  async launchChrome(
    url = 'about:blank',
    {
      remoteDebugPort = null,
      warmupMs = 2800,
      profileDir = '/tmp/pepperly-shoot-profile',
    }: LaunchChromeOpts = {},
  ): Promise<void> {
    await this.startDisplay();
    await seedProfilePrefs(profileDir);
    const args = [
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-session-crashed-bubble',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      // GL on a GPU-less Xvfb container — get BOTH smooth paint and working WebGL:
      //   `--disable-gpu`            → 2D compositing uses the fast Skia SOFTWARE path
      //                                (~30fps scroll). This is what job 63 used.
      //   `--enable-unsafe-swiftshader` → WebGL contexts still resolve, via SwiftShader,
      //                                so canvas/3D heroes don't render an error screen.
      // Do NOT add `--use-angle=swiftshader`: it routes ALL compositing through CPU GL,
      // which halves paint rate to ~15fps (the scroll-stutter regression from 394626e).
      // (Override for diagnostics with SHOOT_GL=swiftshader|disablegpu|hybrid.)
      ...GL_FLAG_PRESETS[process.env.SHOOT_GL || 'hybrid'],
      // Software raster is the paint bottleneck during scroll glides (blur/shadow
      // heavy pages repeat frames for 100-170ms). More raster workers keeps the
      // painted scroll close to capture rate on many-core hosts.
      '--num-raster-threads=4',
      ...NO_PROMPT_FLAGS, // shared: no save-password/translate/notification/infobar overlays
      '--kiosk',
      `--window-size=${this.width},${this.height}`,
      '--window-position=0,0',
      `--user-data-dir=${profileDir}`,
    ];
    if (remoteDebugPort) args.push(`--remote-debugging-port=${remoteDebugPort}`);
    args.push(url);
    this._chrome = spawn(this.chromium, args, { env: this.env, stdio: 'ignore' });
    await sleep(warmupMs);
  }

  async startRecording(
    outPath: string,
    { warmupMs = 900 }: StartRecordingOpts = {},
  ): Promise<string> {
    if (this._rec) throw new Error('already recording');
    // Record to Matroska, not directly to the requested .mp4. MKV is a streaming
    // container: every frame is self-contained and the file stays valid even if
    // ffmpeg is killed without a clean shutdown. MP4 instead needs a "moov atom"
    // written at EOF during finalize — and x11grab wedges on that stop for
    // multi-minute sessions, yielding a 0-duration, moov-less file. We remux
    // MKV → the requested MP4 losslessly on stop (see stopRecording).
    const recPath = outPath.replace(/\.mp4$/i, '') + '.rec.mkv';
    const args = [
      '-y',
      '-f',
      'x11grab',
      '-draw_mouse',
      '1',
      '-framerate',
      '30',
      '-video_size',
      `${this.width}x${this.height}`,
      '-i',
      this.display,
      '-pix_fmt',
      'yuv420p',
      // ULTRAFAST intermediate — the default (medium) x264 competed with
      // Chromium's software rasterizer for the same cores DURING filming, which
      // is exactly when the page must paint a smooth scroll; the stolen CPU
      // showed up as 100-170ms duplicated-frame stalls in the footage. The
      // intermediate is re-encoded by the edit anyway, so quality only needs
      // "visually clean", not "small".
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '18',
      '-tune',
      'zerolatency',
      recPath,
    ];
    const ff = spawn(this.ffmpeg, args, { env: this.env, stdio: ['pipe', 'ignore', 'pipe'] });
    this._rec = { ff, outPath, recPath };
    await sleep(warmupMs);
    return outPath;
  }

  async stopRecording({ tailMs = 400, timeoutMs = 8000 }: StopRecordingOpts = {}): Promise<string> {
    if (!this._rec) throw new Error('not recording');
    const { ff, outPath, recPath } = this._rec;
    if (tailMs) await sleep(tailMs);
    const done = new Promise((res) => ff.on('close', res));
    try {
      ff.stdin?.write('q');
      ff.stdin?.end();
    } catch {}
    const t1 = setTimeout(() => {
      try {
        ff.kill('SIGINT');
      } catch {}
    }, 3000);
    const t2 = setTimeout(() => {
      try {
        ff.kill('SIGTERM');
      } catch {}
    }, timeoutMs);
    // Last-resort: the MKV is crash-safe, so a SIGKILL costs us at most the final
    // few frames — never the whole recording. Guarantees stop can't hang forever.
    const t3 = setTimeout(() => {
      try {
        ff.kill('SIGKILL');
      } catch {}
    }, timeoutMs + 4000);
    await done;
    clearTimeout(t1);
    clearTimeout(t2);
    clearTimeout(t3);
    this._rec = null;
    // Losslessly remux the (always-valid) MKV into the requested MP4 container,
    // then drop the intermediate so we don't keep two copies of every take.
    await run(
      this.ffmpeg,
      ['-y', '-i', recPath, '-c', 'copy', '-movflags', '+faststart', outPath],
      { env: this.env },
    );
    await unlink(recPath).catch(() => {});
    return outPath;
  }
}
