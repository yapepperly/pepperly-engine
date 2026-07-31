/**
 * Shared domain types for the pepperly-engine pipeline, derived from how the
 * JSON artifacts are actually produced and consumed:
 *
 *   scout.js      → Bible (site-bible.json)
 *   screenplay.js → Screenplay (screenplay.json), built on the spine (spine.js)
 *   shoot.js      → Manifest (takes.json) — also synthesized by the wts/import paths
 *   edit.js       → renders the Manifest; reedit.js applies EditOp to it
 *   reshoot.js    → applies ScreenplayOp and splices new footage
 *   queue/worker  → JobData per job name, Stage progress
 *   planSession   → the conversational planning co-pilot state
 *
 * The Manifest / Effect / EditOp shapes are structurally compatible with the
 * consumer-side types in pepperly-studio/src/types/{manifest,ops}.ts — both
 * describe the same takes.json + ops JSON.
 */

// ── Config & shared primitives ────────────────────────────────────────────────

/** Which shoot pipeline a walkthrough uses (SHOOT_MODE env / per-job mode; run.js). */
export type ShootMode = 'wts' | 'studio' | 'agentic' | 'classic';

/** Storage backend (STORAGE_DRIVER): local volume or an S3-compatible bucket. */
export type StorageDriver = 'volume' | 's3';

/** Theme the film is shot in (prefers-color-scheme emulation); null = site default. */
export type ColorScheme = 'dark' | 'light';

/** Cursor look applied at record time (walkthrough-studio; not post-editable). */
export type CursorStyle = 'arrow' | 'pointer' | 'dot' | 'ring';

/** Emphasis preset shared by zoom/highlight/blur effects and their edit ops. */
export type EffectIntensity = 'subtle' | 'medium' | 'strong';

/** Element box in document/viewport pixels: [x, y, w, h]. */
export type BoxPx = [number, number, number, number];

/** Box as fractions (0..1) of the frame: [x, y, w, h]. */
export type FracBox = [number, number, number, number];

/** A point as viewport fractions — where the scout proved a click landed. */
export interface FracPoint {
  x: number;
  y: number;
}

/** Viewport in CSS pixels, as persisted in bible/screenplay/manifest. */
export interface Viewport {
  w: number;
  h: number;
}

// ── Scout (bible) ─────────────────────────────────────────────────────────────

/** Dark-mode probe result: can the site theme dark, and can we film it (scout.js). */
export interface DarkModeSupport {
  supported: boolean;
  viaPrefers: boolean;
  viaToggle: boolean;
}

/** A visible h1-h3 heading on a scouted screen, with its document-space box. */
export interface ScreenSection {
  label: string;
  y: number;
  box: BoxPx;
  tag: string;
}

/** A clickable control or input field the scout inventoried on a screen. */
export interface ScreenElement {
  kind: 'button' | 'input';
  text: string;
  box: BoxPx;
  href?: string | null;
  prominence?: 'primary' | 'secondary';
  /** Inputs only: the placeholder/aria-label the element is targeted by. */
  placeholder?: string;
}

/** A motion region (video/embed/gif) the scout saw — informs the screenwriter. */
export interface ScreenMedia {
  kind: 'video' | 'iframe-video' | 'gif';
  box: BoxPx;
  autoplay?: boolean;
  src?: string;
}

/** What the scout/navigator did on one step ('done' ends the adaptive walk). */
export type RouteActionType =
  'start' | 'click' | 'navigate' | 'back' | 'scroll' | 'type' | 'wait' | 'done';

/** One action in the walked route; typed values are redacted ('***') in the bible. */
export interface RouteAction {
  type: RouteActionType;
  target?: string;
  value?: string;
  /** Where the proven click/type landed, as viewport fractions (disambiguates same-text elements). */
  provenFrac?: FracPoint;
  /** wait only: seconds dwelt for an async result. */
  holdSec?: number;
}

/** Outcome of a walked step: ok = state changed, reveal = in-place, noop/blocked = failed. */
export type RouteStepStatus = 'ok' | 'reveal' | 'noop' | 'blocked';

/** One step of the route the scout actually walked (bible.route; the spine's input). */
export interface RouteStep {
  step: number;
  intent: string;
  action: RouteAction;
  /** Screen id captured after this step (null when nothing new was captured). */
  screen: string | null;
  status: RouteStepStatus;
  /** How state changed ('url' | 'dom' | 'new-tab' | 'type' | 'wait' | 'focus-input'), when it did. */
  changed?: string | null;
  why?: string | null;
}

/** A captured screen: full-page screenshot + grounded element inventory (scout.js). */
export interface ScoutScreen {
  id: string;
  reachedBy: RouteAction;
  /** Targets revealed in place on this screen (scrolled-to sections, focused inputs). */
  reveals: string[];
  title: string;
  url: string;
  docHeight: number;
  sections: ScreenSection[];
  elements: ScreenElement[];
  media: ScreenMedia[];
  /** Relative path of the full-page screenshot under the job's public dir. */
  screenshot: string;
}

/** The four-act arc position of a story beat / scene. */
export type SceneAct = 'hook' | 'show' | 'reveal' | 'cta';

/** One story beat of the narrative arc; `uses` references real inventory texts only. */
export interface NarrativeBeat {
  act: SceneAct;
  intent: string;
  uses: string[];
}

/** The narrative agent's draft story for the video (bible.narrative). */
export interface Narrative {
  logline: string;
  valueProp: string;
  tone: string;
  arc: NarrativeBeat[];
  title?: string;
}

/** One issue raised by a skeptic (scout or screenplay critique). */
export interface CritiqueIssue {
  severity: 'blocker' | 'warn' | 'nit';
  note: string;
}

/** The scout skeptic's verdict on route + narrative (bible.critique). */
export interface ScoutCritique {
  routeOk: boolean;
  issues: CritiqueIssue[];
  revisedRoute?: Array<{ step: number; intent: string; action: RouteAction }>;
  verdict: string;
}

/** A detected navigation loop that stopped the adaptive walk (scout.js findRouteLoop). */
export interface RouteLoop {
  kind: 'oscillation' | 'revisit';
  paths: string[];
  intents: string[];
  atStep: number;
}

/** A pre-render blocker the run gates on BEFORE shooting (e.g. navigation_loop). */
export interface ScoutBlocker {
  type: string;
  step?: number;
  intents?: string[];
  paths?: string[];
  message: string;
}

/** site-bible.json — the scout's grounded site map + proven route + draft narrative. */
export interface Bible {
  brief: string | null;
  startUrl: string;
  viewport: Viewport;
  colorScheme: ColorScheme | null;
  darkMode: DarkModeSupport;
  revised: boolean;
  route: RouteStep[];
  screens: ScoutScreen[];
  narrative: Narrative | null;
  critique: ScoutCritique | null;
  blockers: ScoutBlocker[];
  /** Human-readable summaries of blocked/noop steps. */
  unknowns: string[];
}

// ── Screenplay (spine + scenes) ───────────────────────────────────────────────

/** What the controller physically does on screen during a take (screenplay.js ACTION). */
export type ActionOp =
  | 'drift'
  | 'moveTo'
  | 'click'
  | 'type'
  | 'hover'
  | 'scroll'
  | 'scrollThrough'
  | 'wait'
  | 'navigate';

/** Where a scrollThrough parks its target in frame (reshoot scene.setScrollAlign). */
export type ScrollAlign = 'start' | 'center' | 'end' | 'media';

/** One physical beat of a scene; grounded actions carry the resolved doc-space box. */
export interface SceneAction {
  op: ActionOp;
  target?: string;
  /** type only: the real text to type (re-derived from the brief). */
  value?: string;
  durationSec?: number;
  /** type only (literal path): press Enter after typing to submit/search. */
  submit?: boolean;
  /** Functional spine action — the shoot MUST verify it changed state. */
  verify?: boolean;
  provenFrac?: FracPoint | null;
  /** Grounded document-space box for the target (ground() in screenplay.js). */
  box?: BoxPx;
  /** What the target resolved to: 'button' | 'input' | 'section'. */
  resolvedKind?: string;
  align?: ScrollAlign;
}

/** A post overlay the screenwriter plans (resolved to a live boxFrac by the shoot). */
export interface ScreenplayEffect {
  fx: 'caption' | 'zoom' | 'highlight';
  /** caption only, <=42 chars. */
  text?: string;
  /** zoom/highlight: element/section text to frame. */
  target?: string;
  pos?: 'top' | 'bottom';
  /** Seconds from the scene's start when the effect fires. */
  atSec?: number;
  holdSec?: number;
  intensity?: EffectIntensity;
  /** Grounded doc-space box (attached by ground()). */
  box?: BoxPx;
}

/** One scene of the shot list — a single continuous take on one screen. */
export interface Scene {
  act: SceneAct;
  screen: string;
  intent: string;
  actions: SceneAction[];
  effects?: ScreenplayEffect[];
  durationSec: number;
}

/** A target the writer referenced that resolves to nothing on the named screen. */
export interface UnresolvedTarget {
  scene: number;
  screen: string;
  kind: 'screen' | 'action' | 'type' | 'effect';
  idx?: number;
  target: string;
}

/** The screenplay skeptic's verdict (freeform path only). */
export interface ScreenplayCritique {
  ok: boolean;
  issues: CritiqueIssue[];
  verdict: string;
}

/** The visual skeptic's judgement of the marked final frame vs the brief. */
export interface VisualVerdict {
  observed?: string;
  matchesBrief: boolean;
  issue?: string;
  correctTarget?: string;
}

/** screenplay.json — the executable shot list the shoot films (screenplay.js). */
export interface Screenplay {
  title: string;
  startUrl: string;
  viewport: Viewport;
  colorScheme?: ColorScheme | null;
  fps: number;
  totalDurationSec: number;
  scenes: Scene[];
  unresolved?: UnresolvedTarget[];
  /** True when the skeptic loop revised the draft (freeform path). */
  revised?: boolean;
  /** Authored from the scout's proven functional spine. */
  fromSpine?: boolean;
  /** Literal shot-list brief followed verbatim (no decoration/continuity passes). */
  literal?: boolean;
  critique?: ScreenplayCritique;
  visualVerdict?: VisualVerdict;
}

/** One proven, state-changing action extracted from the route (spine.js buildSpine). */
export interface SpineStep {
  op: 'type' | 'click' | 'navigate' | 'wait';
  target?: string;
  value?: string;
  provenFrac?: FracPoint | null;
  /** Screen the action acts ON (where its target lives). */
  screen: string | null;
  /** Screen the action lands on. */
  resultScreen: string | null;
  verify?: boolean;
  /** wait only: seconds to dwell. */
  holdSec?: number;
}

/** A locked functional scene the LLM decorates but cannot alter (spine.js buildSkeleton). */
export interface SkeletonScene {
  kind: 'form' | 'action';
  screen: string | null;
  functional: SpineStep[];
  defaultIntent: string;
}

// ── Effects (overlay vocabulary shared by manifest + rendering) ──────────────

/** Caption typeface choice (overlays.js FONTS). */
export type CaptionFont = 'sans' | 'serif' | 'mono' | 'heavy';
/** Caption band placement (posFrac overrides it for free placement). */
export type CaptionPos = 'top' | 'bottom';
/** Highlight border look. */
export type HighlightLine = 'ring' | 'solid' | 'dashed' | 'dotted';
/** Highlight corner treatment. */
export type HighlightShape = 'rounded' | 'rect' | 'ellipse';
/** How the area AROUND a highlight is treated to make it pop. */
export type HighlightSpotlight = 'off' | 'dim' | 'blur';

/** Visual styling shared by caption effects and the style ops that set them. */
export interface CaptionStyle {
  scale?: number;
  color?: string;
  bg?: string;
  bgAlpha?: number;
  font?: CaptionFont;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strokeW?: number;
  strokeColor?: string;
}

/** A text overlay on a scene, timed scene-relative (rendered by overlays.js). */
export interface CaptionEffect extends CaptionStyle {
  fx: 'caption';
  text: string;
  pos?: CaptionPos;
  /** Free placement as a center point [x, y] in 0..1 of the frame; overrides `pos`. */
  posFrac?: [number, number];
  atSec?: number;
  holdSec?: number;
}

/** A highlight halo, Ken-Burns zoom, or blur anchored to a region of the frame. */
export interface BoxEffect {
  fx: 'highlight' | 'zoom' | 'blur';
  target?: string;
  atSec?: number;
  holdSec?: number;
  intensity?: EffectIntensity;
  /** Numeric punch-in factor for a zoom; overrides `intensity` when set. */
  zoom?: number;
  color?: string;
  lineStyle?: HighlightLine;
  shape?: HighlightShape;
  spotlight?: HighlightSpotlight;
  /** Pixel box [x, y, w, h] in viewport space (legacy/zoom math). */
  box?: BoxPx;
  /** Fractional box in 0..1 of the frame — what edit.js/overlays.js consume. */
  boxFrac?: FracBox;
  /** Engine-added marker for automatic effects ('wait-pushin' | 'submit'; shoot.js). */
  _auto?: string;
}

/** Any overlay effect carried on a manifest scene. */
export type Effect = CaptionEffect | BoxEffect;

// ── Shoot (manifest / takes.json) ─────────────────────────────────────────────

/** Stage geometry: where page content sits inside the recorded frame (edit.js crop source; named `Stage` on the studio side). */
export interface StageGeometry {
  contentBox: { left: number; top: number; innerW: number; innerH: number };
  screenLogical: { w: number; h: number };
  /** Logical px trimmed off the right edge (0 for chrome-less wts/import masters). */
  scrollbarW?: number;
}

/** Live entry state at a scene boundary — lets a per-scene reshoot splice cleanly. */
export interface SceneState {
  url: string;
  scrollY: number;
  cursor: { x: number; y: number };
}

/** A required (verify) action the shoot could not perform (manifest.unfilled). */
export interface UnfilledMiss {
  scene: number;
  op: string;
  target?: string;
  reason: string;
}

/** EDL clip: play a master range at a speed, or freeze a frame for `dur` seconds. */
export type TimelineClip =
  { kind: 'play'; s: number; e: number; speed: number } | { kind: 'hold'; at: number; dur: number };

/** Generation stats surfaced in the Studio TopBar (wts path; manifest.stats). */
export interface GenStats {
  genSeconds?: number | null;
  agentSeconds?: number | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  costUsd?: number | null;
  turns?: number | null;
  /** Agent wall-clock by phase (scout/record/frames/verify/reason/other), seconds. */
  phaseSeconds?: Record<string, number> | null;
  /** Recorder invocations; >1 means re-record cycles in the verify loop. */
  recordRuns?: number | null;
}

/** One scene boundary over the master footage, with its overlay effects (shoot.js). */
export interface Take {
  scene: number;
  /** Four-act label on the classic path; a prettified mark name on the wts path. */
  act?: string;
  screen?: string;
  intent?: string;
  /** The screenplay's planned durationSec (drives settle-overhang compression). */
  plannedSec?: number;
  startSec: number;
  endSec: number;
  /** Entry seam state, recorded so a later per-scene reshoot can splice here. */
  state?: SceneState;
  effects?: Effect[];
  /** All-dwell scene (an async wait) — flagged for dead-air compression. */
  wait?: boolean;
  /** A password-type field was typed in this scene. */
  secret?: boolean;
}

/** Alias: a manifest scene is called `Scene` on the studio (consumer) side. */
export type ManifestScene = Take;

/** takes.json — the editable description of a reel: scenes + effects over the master. */
export interface Manifest {
  title?: string;
  /** The full original user prompt (title is a truncated form). */
  brief?: string;
  startUrl?: string;
  viewport?: Viewport;
  stage?: StageGeometry;
  fps?: number;
  /** Relative path of the master recording within the job dir (e.g. out/takes/master.mp4). */
  master?: string;
  masterDurationSec?: number;
  leadInSec?: number;
  tailSec?: number;
  scenes: Take[];
  /** EDL re-timing the master (dead-air compression or time.* ops); absent = straight 1x. */
  timeline?: TimelineClip[];
  /** Required actions that failed — the shoot derailed here. */
  unfilled?: UnfilledMiss[];
  /** This manifest describes a re-filmed segment, not the full walkthrough. */
  segment?: boolean;
  /** 1-based inclusive scene range a segment covers. */
  sceneRange?: [number, number];
  stats?: GenStats;
  /** Provenance breadcrumbs for the wts path ('walkthrough-studio'). */
  source?: string;
  wtsId?: string;
  marks?: RecorderMark[];
  /** Opaque edit-plan DTO returned by walkthrough-studio (run.js wts branch). */
  editPlan?: unknown;
  warnings?: unknown[];
}

/** One entry of versions.json — every re-render is kept and undoable (reedit.js). */
export interface Version {
  v: number;
  ts: string;
  changes?: string[];
  label?: string | null;
  /** Set when this version is a revert pointer to an earlier one. */
  revertOf?: number;
  /** This version re-filmed footage (Tier-2). */
  reshoot?: boolean;
}

// ── Studio shoot (planner step scripts + recorder) ────────────────────────────

/** One deterministic step the studio recorder replays (planner.js emits, recorder.js runs). */
export interface PlannedStep {
  op: 'click' | 'type' | 'scroll' | 'wait' | 'waitFor' | 'navigate';
  /** Stable text/label the recorder re-resolves live (click/type). */
  target?: string;
  /** Explicit CSS selector override. */
  selector?: string;
  /** type only: the text to enter. */
  value?: string;
  /** type only: pixelate this field for its on-screen life (passwords). */
  secret?: boolean;
  /** Caption-worthy description of the step. */
  intent?: string;
  /** Timeline mark name recorded at the step's end. */
  mark?: string;
  /** navigate only: the href. */
  url?: string;
  /** scroll only: measured scrollY delta to replay (may be negative). */
  delta?: number;
  /** wait only: milliseconds to dwell. */
  ms?: number;
  settleMs?: number;
  /** Cursor-glide duration, ms. */
  dur?: number;
  /** waitFor only: URL regex to await + timeout ms. */
  urlRegex?: string;
  timeout?: number;
  /** Vision-located fraction box for icon-only controls with no text. */
  box?: FracBox;
}

/** Why the headless planning loop stopped. */
export type PlanStopReason = 'done' | 'budget' | 'stuck' | 'loop' | 'max-steps' | 'decision-error';

/** planFlow() output: the deterministic script the recorder films (studio/planner.js). */
export interface PlannedFlow {
  startUrl: string;
  viewport: { width: number; height: number };
  steps: PlannedStep[];
  stopReason: PlanStopReason;
}

/** A named timestamp on the take's timeline (seconds from recording start). */
export interface RecorderMark {
  name: string;
  t: number;
}

/** A viewport-px region to pixelate over [from, to] seconds (secret fields). */
export interface Redaction {
  x: number;
  y: number;
  w: number;
  h: number;
  from: number;
  to?: number;
}

/** Per-step record the recorder emits for the edit (intent + mark window).
 * deadSec = measured no-motion wait at the START of the scene (target polling /
 * wait dwell) — the edit time-warps it; absent when negligible. */
export interface RecorderScene {
  scene: number;
  intent: string;
  op: string;
  startSec: number;
  endSec: number;
  mark: string;
  deadSec?: number;
}

/** recordScripted() output: the raw take + marks/redactions (studio/recorder.js). */
export interface RecordResult {
  videoPath: string | null;
  marks: RecorderMark[];
  redactions: Redaction[];
  viewport: Viewport;
  scenes: RecorderScene[];
}

// ── Editing (ops / versions) ──────────────────────────────────────────────────

/** Box-anchored effect kinds targetable by effect.* ops. */
export type BoxFx = 'highlight' | 'zoom' | 'blur';

interface OpBase {
  /** UI-only identity used by the studio's pending tray; ignored by the engine. */
  id?: string;
}

/** Add a caption to a scene. */
export interface CaptionAddOp extends OpBase, CaptionStyle {
  op: 'caption.add';
  scene: number;
  text: string;
  pos?: CaptionPos;
  posFrac?: [number, number];
  atSec?: number;
  holdSec?: number;
}
/** Rewrite a caption's text. */
export interface CaptionSetTextOp extends OpBase {
  op: 'caption.setText';
  scene: number;
  text: string;
  matchText?: string;
}
/** Restyle a caption (color/bg/font/weight/stroke). */
export interface CaptionSetStyleOp extends OpBase, CaptionStyle {
  op: 'caption.setStyle';
  scene: number;
  matchText?: string;
}
/** Re-time a caption within its scene. */
export interface CaptionSetTimingOp extends OpBase {
  op: 'caption.setTiming';
  scene: number;
  matchText?: string;
  atSec?: number;
  holdSec?: number;
}
/** Reposition a caption: a band (top/bottom) or free placement (posFrac). */
export interface CaptionSetPosOp extends OpBase {
  op: 'caption.setPos';
  scene: number;
  pos?: CaptionPos;
  posFrac?: [number, number];
}
/** Scale a caption's text (0.4–3x). */
export interface CaptionSetSizeOp extends OpBase {
  op: 'caption.setSize';
  scene: number;
  scale: number;
}
/** Change a zoom/highlight/blur's intensity preset. */
export interface EffectSetIntensityOp extends OpBase {
  op: 'effect.setIntensity';
  scene: number;
  fx: BoxFx;
  target?: string;
  intensity: EffectIntensity;
}
/** Re-time a box effect within its scene. */
export interface EffectSetTimingOp extends OpBase {
  op: 'effect.setTiming';
  scene: number;
  fx: BoxFx;
  target?: string;
  atSec?: number;
  holdSec?: number;
}
/** Move/resize a box effect (drag on the frame). */
export interface EffectSetBoxOp extends OpBase {
  op: 'effect.setBox';
  scene: number;
  fx: BoxFx;
  target?: string;
  boxFrac: FracBox;
}
/** Set a numeric punch-in factor on a zoom. */
export interface EffectSetZoomOp extends OpBase {
  op: 'effect.setZoom';
  scene: number;
  target?: string;
  zoom: number;
}
/** Restyle a highlight (border look / shape / colour / spotlight). */
export interface EffectSetHlStyleOp extends OpBase {
  op: 'effect.setHlStyle';
  scene: number;
  target?: string;
  color?: string;
  lineStyle?: HighlightLine;
  shape?: HighlightShape;
  spotlight?: HighlightSpotlight;
}
/** Remove all matching effects of a kind from a scene. */
export interface EffectRemoveOp extends OpBase {
  op: 'effect.remove';
  scene: number;
  fx: BoxFx;
  target?: string;
}
/** Remove ONE specific effect (matched by fx + text/target + atSec). */
export interface EffectRemoveOneOp extends OpBase {
  op: 'effect.removeOne';
  scene: number;
  fx: 'caption' | BoxFx;
  target?: string;
  text?: string;
  atSec?: number;
}
/** Add a Ken-Burns zoom on the footage (no reshoot; boxFrac may fall back to a sibling effect's). */
export interface FrameZoomOp extends OpBase {
  op: 'frame.zoom';
  scene: number;
  target?: string;
  atSec?: number;
  holdSec?: number;
  intensity?: EffectIntensity;
  zoom?: number;
  boxFrac?: FracBox;
  box?: BoxPx;
}
/** Add a blur region on the frame (no reshoot). */
export interface FrameBlurOp extends OpBase {
  op: 'frame.blur';
  scene: number;
  target?: string;
  atSec?: number;
  holdSec?: number;
  intensity?: EffectIntensity;
  boxFrac?: FracBox;
  box?: BoxPx;
}
/** Add a highlight ring on a region of the frame (no reshoot). */
export interface FrameHighlightOp extends OpBase {
  op: 'frame.highlight';
  scene: number;
  target?: string;
  atSec?: number;
  holdSec?: number;
  intensity?: EffectIntensity;
  color?: string;
  lineStyle?: HighlightLine;
  shape?: HighlightShape;
  spotlight?: HighlightSpotlight;
  boxFrac?: FracBox;
  box?: BoxPx;
}
/** Rename the reel. */
export interface SetTitleOp extends OpBase {
  op: 'setTitle';
  title: string;
}
/** Speed up / slow down a MASTER-time range (post re-timing — no reshoot). */
export interface TimeSetSpeedOp extends OpBase {
  op: 'time.setSpeed';
  from: number;
  to: number;
  speed: number;
}
/** Remove a master-time range. */
export interface TimeCutOp extends OpBase {
  op: 'time.cut';
  from: number;
  to: number;
}
/** Freeze a frame at master time `at` for holdSec output seconds. */
export interface TimeHoldOp extends OpBase {
  op: 'time.hold';
  at: number;
  holdSec?: number;
  dur?: number;
}
/** Set the overall in/out points (master seconds). */
export interface TimeTrimOp extends OpBase {
  op: 'time.trim';
  startSec?: number;
  endSec?: number;
}
/** Drop the EDL — back to the full master at 1x. */
export interface TimeResetOp extends OpBase {
  op: 'time.reset';
}

/** Tier-1 edit vocabulary — applied to the Manifest by reedit.js applyOps (instant re-render). */
export type EditOp =
  | CaptionAddOp
  | CaptionSetTextOp
  | CaptionSetStyleOp
  | CaptionSetTimingOp
  | CaptionSetPosOp
  | CaptionSetSizeOp
  | EffectSetIntensityOp
  | EffectSetTimingOp
  | EffectSetBoxOp
  | EffectSetZoomOp
  | EffectSetHlStyleOp
  | EffectRemoveOp
  | EffectRemoveOneOp
  | FrameZoomOp
  | FrameBlurOp
  | FrameHighlightOp
  | SetTitleOp
  | TimeSetSpeedOp
  | TimeCutOp
  | TimeHoldOp
  | TimeTrimOp
  | TimeResetOp;

/** Change a scene's typed text. */
export interface SceneSetTypedValueOp {
  op: 'scene.setTypedValue';
  scene: number;
  target?: string;
  value: string;
}
/** Re-point the video's ending at a different element. */
export interface SceneSetEndingOp {
  op: 'scene.setEnding';
  target: string;
}
/** Re-pace a scene. */
export interface SceneSetDurationOp {
  op: 'scene.setDuration';
  scene: number;
  durationSec: number;
}
/** Drop a scene (structural — re-films to the end). */
export interface SceneRemoveOp {
  op: 'scene.remove';
  scene: number;
}
/** Re-frame where a scene's scrollThrough lands its target. */
export interface SceneSetScrollAlignOp {
  op: 'scene.setScrollAlign';
  scene: number;
  align: ScrollAlign;
}
/** Fold a caption onto a scene so it renders in the same reshoot pass. */
export interface SceneAddCaptionOp {
  op: 'scene.addCaption';
  scene: number;
  text: string;
  pos?: CaptionPos;
}

/** Tier-2 edit vocabulary — patches the Screenplay and re-films (reshoot.js). */
export type ScreenplayOp =
  | SceneSetTypedValueOp
  | SceneSetEndingOp
  | SceneSetDurationOp
  | SceneRemoveOp
  | SceneSetScrollAlignOp
  | SceneAddCaptionOp;

/** Which pipeline an NL edit routes to: instant re-render vs new footage. */
export type EditTier = 'edit' | 'reshoot';

/** The NL re-director's staged proposal (director.js planEdit) — not yet applied. */
export interface EditPlan {
  jobId: string;
  tier: EditTier;
  ops: Array<EditOp | ScreenplayOp>;
  note: string;
  hasScreenplay: boolean;
}

/** reeditJob() result: the new numbered version of the reel. */
export interface ReeditResult {
  jobId: string;
  version: number;
  videoUrl: string;
  durationSec: number;
  changes: string[];
  versions: number;
}

/** How much of the master a reshoot re-films (scopeForOps in reshoot.js). */
export type ReshootScopeMode = 'single' | 'range' | 'toEnd' | 'full';

/** reshootJob() result: new footage spliced (or a full re-film) + a new version. */
export interface ReshootResult {
  jobId: string;
  version: number;
  videoUrl: string;
  durationSec: number;
  changes: string[];
  reshoot: true;
  scope: ReshootScopeMode;
}

// ── Jobs & queue ──────────────────────────────────────────────────────────────

/** Job lifecycle stages surfaced to the client via progress (queue.js STAGES). */
export type Stage =
  | 'queued'
  | 'scouting'
  | 'screenwriting'
  | 'shooting'
  | 'editing'
  | 'transcoding'
  | 'analyzing'
  | 'uploading'
  | 'done'
  | 'failed'
  // Legacy (old screenshot+Remotion pipeline) — kept for back-compat.
  | 'capturing'
  | 'authoring'
  | 'resolving'
  | 'rendering'
  | 'reviewing';

/** BullMQ job names the worker dispatches on (worker/index.js). */
export type JobName =
  'walkthrough' | 'edit' | 'import' | 'reshoot' | 'direct' | 'plan' | 'plan-scout' | 'dom-demo';

/** Payload of a 'walkthrough' job (POST /jobs or a plan-session commit). */
export interface WalkthroughJobData {
  url: string;
  description?: string;
  /** Explicit shot-list beats — shot verbatim via the literal pipeline. */
  beats?: Beat[];
  /** Explicit studio step-script — replayed verbatim, planner skipped. */
  steps?: PlannedStep[];
  /** Opt into the one-session agentic shoot. */
  agentic?: boolean;
  /** Per-job shoot-mode override (else SHOOT_MODE env decides). */
  mode?: ShootMode | null;
  cursorStyle?: CursorStyle;
  colorScheme?: ColorScheme | null;
  /** Seed the reel with caption effects (still user-editable after). */
  captions?: boolean;
  /** Co-pilot session this job was committed from. */
  planSessionId?: string;
  /** Free no-card preview: scout on the cheap model, then trim + watermark the
   *  final into a short shareable sample. */
  sample?: boolean;
}

/** Payload of an 'edit' job — Tier-1 ops against an existing reel's artifacts. */
export interface EditJobData {
  sourceJobId: string;
  ops: EditOp[];
  label?: string;
}
/** Payload of a 'reshoot' job — Tier-2 screenplay ops against an existing reel. */
export interface ReshootJobData {
  sourceJobId: string;
  ops: ScreenplayOp[];
  label?: string;
}
/** Payload of a 'direct' job — NL instruction, planned AND applied by the worker. */
export interface DirectJobData {
  sourceJobId: string;
  instruction: string;
}
/** Payload of a 'plan' job — NL instruction planned only (staged for review). */
export interface PlanJobData {
  sourceJobId: string;
  instruction: string;
}
/** Payload of an 'import' job — the user's own recording becomes the master. */
export interface ImportJobData {
  uploadKey: string;
  title?: string;
  aiCaptions?: boolean;
}
/** Payload of a 'plan-scout' job — grounds a planning co-pilot session. */
export interface PlanScoutJobData {
  sessionId: string;
}
/** Payload of a 'dom-demo' job — a captured rrweb session (stored as events.json)
 *  reconstructed and filmed as a clean guided walkthrough. */
export interface DomDemoJobData {
  /** Storage key of the captured rrweb events JSON (e.g. `${jobId}/events.json`). */
  eventsKey: string;
  title?: string;
  /** Seed caption effects on the resulting reel (still user-editable after). */
  captions?: boolean;
}

/** Any queue payload, keyed by job name at dispatch (worker/index.js). */
export type JobData =
  | WalkthroughJobData
  | EditJobData
  | ReshootJobData
  | DirectJobData
  | PlanJobData
  | ImportJobData
  | PlanScoutJobData
  | DomDemoJobData;

/** Progress object the worker reports via job.updateProgress. */
export interface JobProgress {
  stage: Stage;
  pct?: number;
  round?: number;
}

/** Claude token accounting for a job/phase (stats.js getTokens/tokensSince). */
export interface TokenUsage {
  input: number;
  output?: number;
  cacheRead: number;
  cacheCreate: number;
  calls: number;
  /** Everything fed to the model: fresh input + cached input (read & written). */
  in: number;
  out: number;
  total: number;
}

/** Wall-clock + token cost of one pipeline phase (run.js runPhase). */
export interface PhaseStats {
  sec: number;
  tokens: TokenUsage;
}

/** stats.json — per-phase timing + token usage for one generation (run.js). */
export interface JobStats {
  jobId: string;
  totalSec: number;
  phases: Record<string, PhaseStats>;
  tokens: TokenUsage;
  videoDurationSec: number;
  wts?: boolean;
  wtsId?: string;
  studio?: boolean;
  agentic?: boolean;
}

/** A completed walkthrough job's return value (run.js runJob). */
export interface WalkthroughResult {
  videoUrl: string;
  durationSec: number;
  scenes: number;
  screensVisited: number;
  effects: { captions: number; highlights: number; zooms: number };
  stats: JobStats;
  /** Artifact name → public URL ('master.mp4', 'takes.json', 'screenplay.json', …). */
  artifacts: Record<string, string>;
}

/** GET /jobs/:id — BullMQ state shaped into the stable client contract (api/server.js). */
export interface JobStatus {
  jobId: string;
  state: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed';
  stage: Stage;
  round: number;
  pct: number;
  /** job.returnvalue — shape varies by job name (WalkthroughResult, ReeditResult, …). */
  result?: unknown;
  error?: string;
}

// ── Planning sessions (co-pilot + literal brief) ──────────────────────────────

/** Camera/interaction directive vocabulary shared by brief.js and planner.js. */
export type BeatOp = 'hover' | 'scroll' | 'wait' | 'click' | 'type' | 'scrollTop';

/** One ordered stage direction of a literal shot list (shot verbatim). */
export interface Beat {
  op: BeatOp;
  /** Exact label/heading text on the page; null when the op names no target. */
  target: string | null;
  /** hover only: "each item from target to `to`" — expanded from the live page. */
  to?: string | null;
  /** Dwell/glide seconds the user asked for. */
  seconds?: number | null;
  /** type only: the text to type. */
  value?: string | null;
  /** type only: press Enter after typing (run a search / submit). */
  submit?: boolean;
}

/** brief.js output: is the brief an explicit shot list, and if so its beats. */
export interface BriefPlan {
  explicit: boolean;
  beats: Beat[];
}

/** One message of the co-pilot conversation. */
export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
}

/** State of the grounding scout for a planning session. */
export type ScoutStatus = 'pending' | 'ready' | 'failed';

/** Whether the co-pilot still needs input or is confident it can shoot. */
export type PlanSessionStatus = 'asking' | 'ready';

/** _plan/<id>.json — one co-pilot session's conversation + evolving shot list. */
export interface PlanSession {
  id: string;
  /** The user who created the session; enforced on every /plan/sessions/:id route. */
  ownerId: string;
  url: string;
  description: string;
  scoutStatus: ScoutStatus;
  scoutJobId: string | null;
  history: ChatTurn[];
  beats: Beat[];
  colorScheme: ColorScheme | null;
  status: PlanSessionStatus;
  createdAt: string;
  /** Set once the session's walkthrough has been enqueued. */
  committedJobId?: string;
}

/** One planner turn's result (planner.js planTurn); ok=false preserves prior beats. */
export interface PlanTurnResult {
  ok: boolean;
  reply: string;
  beats: Beat[];
  status: PlanSessionStatus;
  colorScheme?: ColorScheme | null;
}
