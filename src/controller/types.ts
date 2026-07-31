// The de-facto contract shared by the two shoot backends (macOS Controller +
// LinuxController). shoot.js / shootAgentic.js pick one at runtime and use them
// interchangeably through exactly this surface — real OS mouse/keyboard input,
// a real browser on a real (or virtual) display, and an ffmpeg screen recorder.
// Each class also has platform-specific extras (mac: goto/openChrome/scroll
// helpers; linux: startDisplay) that are NOT part of the common contract.

/** Cursor position / screen coordinates, in logical pixels. */
export interface Point {
  x: number;
  y: number;
}

/** Logical screen (or virtual display) size. */
export interface ScreenSize {
  w: number;
  h: number;
}

export interface MoveSmoothOpts {
  durationMs?: number;
}
export interface ClickSmoothOpts {
  durationMs?: number;
  settleMs?: number;
}
export interface TypeOpts {
  chunk?: number;
}
export interface LaunchChromeOpts {
  profileDir?: string;
  warmupMs?: number;
  /** Open a CDP debugging port so Playwright can attach to the same browser. */
  remoteDebugPort?: number | null;
}
export interface StartRecordingOpts {
  warmupMs?: number;
  cursor?: boolean;
}
export interface StopRecordingOpts {
  tailMs?: number;
  timeoutMs?: number;
}

export interface ShootControllerLike {
  // ── mouse ──
  pos(): Promise<Point>;
  move(x: number, y: number): Promise<void>;
  moveSmooth(x: number, y: number, opts?: MoveSmoothOpts): Promise<void>;
  click(x?: number | null, y?: number | null): Promise<void>;
  clickSmooth(x: number, y: number, opts?: ClickSmoothOpts): Promise<void>;
  drag(x1: number, y1: number, x2: number, y2: number): Promise<void>;
  // ── keyboard ──
  type(text: string, opts?: TypeOpts): Promise<void>;
  key(name: string): Promise<void>;
  enter(): Promise<void>;
  combo(modifier: string, letterKey: string): Promise<void>;
  selectAll(): Promise<void>;
  paste(text: string): Promise<void>;
  wait(ms: number): Promise<void>;
  // ── stage ──
  screenSize(): Promise<ScreenSize>;
  positionWindow(app: string, x: number, y: number, w: number, h: number): Promise<void>;
  launchChrome(url?: string, opts?: LaunchChromeOpts): Promise<void>;
  // ── camera ──
  startRecording(outPath: string, opts?: StartRecordingOpts): Promise<string>;
  stopRecording(opts?: StopRecordingOpts): Promise<string>;
  /** Linux only: kill spawned children (chromium, Xvfb) so the process can exit
   * cleanly. shoot.js feature-tests it (`if (c.cleanup)`). */
  cleanup?(): Promise<void>;
}
