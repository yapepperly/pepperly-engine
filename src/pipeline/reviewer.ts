// VISUAL REVIEWER — one round, post-edit. After the film is rendered, sample ONE
// frame per scene from the rendered walkthrough, have a vision model judge each
// scene against its INTENT + the BRIEF, and apply AT MOST ONE round of fixes by
// reusing the existing reshoot/reedit machinery (which version + re-render on
// their own). Two fix kinds:
//   • caption  — a meaningful scene with no on-screen text → fast reedit overlay.
//   • reframe  — the held subject is cut off / badly framed → scoped reshoot that
//                re-lands the scrollThrough (align=start|end), folding in any
//                caption that scene also wants so one render does both.
// One round only. Defensive by design: the video already rendered, so ANY error
// here is logged and swallowed — review must NEVER fail the job.
import path from 'path';
import { spawn } from 'child_process';
import { callTool, imageBlock } from './claude.js';
import type { ToolDef, PromptContentBlock } from './claude.js';
import { config } from '../config.js';
import { reshootJob } from './reshoot.js';
import { reeditJob } from './reedit.js';
import { logger } from '../logger.js';
import type {
  Bible,
  Manifest,
  Screenplay,
  Scene,
  Effect,
  CaptionEffect,
  UnfilledMiss,
  Beat,
  BeatOp,
  ScreenplayOp,
  EditOp,
  ScrollAlign,
} from '../types.js';

const log = logger('reviewer');

// Mismatch note: src/pipeline/paths.ts is not yet typed — this is the shape
// makeJobDir()'s return is actually used as here (paths.ts:12-29).
interface JobPaths {
  dir: string;
  targetsPath: string;
  publicDir: string;
  outDir: string;
  reviewDir: string;
}

// Mismatch note: manifest.scenes (Take[]) carries scene/startSec/endSec/secret/intent;
// when a manifest isn't available (yet) the code falls back to screenplay.scenes
// (Scene[]), which has a DIFFERENT effects type (ScreenplayEffect[], not Effect[]) and
// no scene/startSec/endSec/secret at all (it has act/screen/actions/durationSec
// instead). That fallback path is pre-existing (and effectively dead/buggy — endSec
// etc. resolve to undefined) — preserved as-is; the merge is cast (not assigned) to
// this superset shape so both branches typecheck without changing behavior.
interface ReviewSceneLike {
  scene?: number;
  startSec?: number;
  endSec?: number;
  intent?: string;
  effects?: Effect[];
  secret?: boolean;
}

// Use the SAME ffmpeg the edit stage uses (system binary in the Linux worker via
// FFMPEG_PATH; homebrew on macOS). NOT ffmpeg-static — that isn't installed in the
// shoot container, so its bundled binary path 404s (ENOENT) and review extracts
// zero frames.
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

const REVIEW_SYSTEM = `You are a product-walkthrough video QA reviewer. You see ONE frame — the SETTLED
frame where a scene HOLDS (the camera has stopped; this is what the viewer dwells on)
— plus the scene's INTENT and the overall BRIEF. Decide if the held frame shows what
the scene intends.

Two fixable problems:

(a) CAPTION — the scene is a meaningful moment but has NO on-screen text explaining
    it. -> fix.kind='caption'. You MUST then fill fix.caption.text with a <=42-char
    caption (never leave it empty) and fix.caption.pos ('top' or 'bottom').
    NEVER put a password, credential, token, or other secret value in a caption —
    the BRIEF may contain one, and the page masks it on screen for a reason.
    Describe the action ("Enter your password") without the value.

(b) REFRAME — the thing the scene is about (per INTENT, usually a named section, its
    heading, and the graphic/animation that goes with it) is NOT well framed in the
    HELD frame: it's cut off, or the camera overshot/undershot and is holding on the
    wrong thing (e.g. holding on the plain text/links BELOW a section instead of on
    the section's hero graphic, or a graphic that runs off the bottom/top edge).
    -> fix.kind='reframe'. Pick align:
      • align='media' — the scene is about a GRAPHIC / ANIMATION / product demo /
        dashboard / chart and it is cut off or not centered. This centers that VISUAL
        in frame (the heading above it may move up or partly off — that's fine; the
        viewer is here to SEE THE VISUAL). USE THIS whenever the subject of the hold
        is a picture/animation/demo rather than text. THIS IS THE DEFAULT for any
        "see the animation / see the graphic" scene.
      • align='start' — park the named element near the TOP of frame. Use when the
        subject is mostly TEXT (a heading + copy) with content below it.
      • align='end' — park it near the BOTTOM. Use ONLY when the content of interest
        is ABOVE the named subject.
      • align='center' — only if the subject is a single compact element.

Otherwise the frame is fine: ok=true, fix.kind='none'. Be conservative — only flag a
clear problem. If you flag one, ok=false.

CAPTION GROUNDING (separate from the above): you may be given an EXISTING caption that
will be burned onto THIS frame. Judge ONLY whether the frame VISUALLY SUPPORTS the
caption's literal claim. Set captionSupported=false when the caption asserts something
the frame does NOT show, e.g.:
  • names a page/section/screen that isn't the one shown (caption "Dashboard loaded"
    over a login or account-picker screen);
  • claims a state/outcome not visible ("account opened", "fully loaded" while still on
    a chooser/list);
  • claims a language/value the screen doesn't display ("Now in Kazakh" while the UI is
    still Russian).
A caption that merely LABELS what is visible, or narrates the obvious current action,
is supported=true. When no caption is given, set captionSupported=true. This is a
truthfulness gate — an unsupported caption is removed, so only fail a caption whose
claim the frame clearly contradicts or does not evidence.`;

// MISMATCH / pre-existing bug (src/pipeline/reviewer.ts, this object): the field below
// is named `schema`, but ToolDef (claude.ts) — and callTool() itself, which
// JSON.stringifies toolDef.input_schema straight into the model's system instruction
// (claude.ts ~L117) — require `input_schema`. GOAL_TOOL further down does use
// `input_schema` correctly. So at runtime this tool's real schema is never shown to the
// model (it JSON.stringifies `undefined`) — left exactly as-is (frozen behavior, not
// fixed here); cast below so it still satisfies callTool()'s now-typed signature.
const REVIEW_TOOL = {
  name: 'review_scene',
  description: 'Return your verdict for this single scene frame.',
  // Real schema (the MCP tool advertises a freeform payload; this is spelled out
  // in the prompt by callTool). Shape:
  // { ok:boolean, issue:string, fix:{ kind:'none'|'caption'|'reframe',
  //   caption?:{ text:string, pos:'top'|'bottom' }, align?:'start'|'center'|'end' } }
  schema: {
    type: 'object',
    properties: {
      ok: {
        type: 'boolean',
        description: 'true if the frame does what the scene intends (no fixable problem)',
      },
      issue: { type: 'string', description: 'short description of the problem, or "" when ok' },
      captionSupported: {
        type: 'boolean',
        description:
          'true if the frame visually supports the EXISTING caption you were given (or none was given); false if the caption claims something not shown — that caption will be removed.',
      },
      fix: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['none', 'caption', 'reframe'] },
          caption: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'caption text, <=42 chars' },
              pos: { type: 'string', enum: ['top', 'bottom'] },
            },
          },
          align: {
            type: 'string',
            enum: ['media', 'start', 'center', 'end'],
            description:
              "for reframe: 'media' centers a graphic/animation/demo (default for visual scenes); 'start' for text-heading scenes; 'end' if content is above the subject",
          },
        },
        required: ['kind'],
      },
    },
    required: ['ok', 'issue', 'fix'],
  },
} as unknown as ToolDef;

// Bounded-concurrency map: review calls are independent per scene, and running
// them sequentially made review the longest phase of the whole pipeline
// (~30s x N scenes). 4 concurrent vision calls is well inside rate limits.
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const lane = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

function extractFrame(file: string, t: number, outPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, [
      '-ss',
      String(t),
      '-i',
      file,
      '-frames:v',
      '1',
      '-vf',
      'scale=640:-2',
      '-y',
      outPath,
    ]);
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(outPath) : reject(new Error(`ffmpeg frame @${t} failed`)),
    );
  });
}

// ── GOAL-LEVEL REVIEW ───────────────────────────────────────────────────────────
// The closed loop: hold the GOAL, look at the WHOLE result, and judge whether the
// video actually accomplished it — the reasoning a human (or Claude in the chat)
// applies when watching the finished cut. Unlike the per-scene reviewer (framing/
// captions), this asks the one question that matters: "did it do what was asked?"
// When it didn't, it returns a CORRECTED shot-list so the pipeline can replan+reshoot.
const GOAL_BEAT = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['hover', 'scroll', 'wait', 'click', 'type', 'scrollTop'] },
    target: {
      type: 'string',
      description:
        'EXACT on-screen label/heading/field text — copy a REAL element, never an ambiguous word. For a search box, target its placeholder/role, not the word "Search".',
    },
    to: { type: 'string', description: 'hover-range end (hover each from target→to); else null.' },
    seconds: { type: 'number' },
    value: { type: 'string', description: 'text to type (op:type).' },
    submit: {
      type: 'boolean',
      description: 'op:type — press Enter to run it (a search box → true).',
    },
  },
  required: ['op'],
};

const GOAL_TOOL = {
  name: 'assess_goal',
  description:
    'Judge whether the finished video accomplishes the goal; if not, return a corrected shot-list.',
  input_schema: {
    type: 'object',
    properties: {
      met: {
        type: 'boolean',
        description: 'true ONLY if the video clearly ACCOMPLISHES the goal end-to-end.',
      },
      reason: {
        type: 'string',
        description:
          'one sentence: what the video actually did, and (if met=false) what went wrong.',
      },
      correctedBeats: {
        type: 'array',
        items: GOAL_BEAT,
        description:
          'When met=false: the FIXED ordered shot-list that WOULD accomplish the goal, grounded in what is actually on screen. Empty when met=true.',
      },
    },
    required: ['met', 'reason', 'correctedBeats'],
  },
};

const GOAL_SYSTEM = `You are the FINAL QA for a product-walkthrough video engine. You are given the GOAL
(what the user asked the video to show), the SHOT-LIST that was attempted, and an
ORDERED sequence of frames sampled across the FINISHED video (frame 1 = start … last =
end). Judge ONE thing: does the video ACTUALLY accomplish the goal, end to end?

Be strict and literal. met=false if the video:
- navigated to the WRONG place (e.g. clicked a nav link instead of acting in-page),
- never performed the KEY action (didn't type the query, didn't submit the search,
  didn't reach the section/result asked for),
- ended somewhere unintended (a random page, a PDF, a footer), or
- shows the steps in a way that doesn't achieve the stated outcome.
Only met=true if a viewer would clearly see the goal achieved.

USE THE "PAGES ACTUALLY REACHED" LIST as ground truth over the frames: if the goal
requires reaching a place the flow never navigated to (e.g. the goal is to act inside an
account/app but every scene stayed on the login or account-CHOOSER URL), met=false even
if captions or frames suggest otherwise — a caption can claim a state the URL proves the
flow never reached. Your corrected plan must add the missing navigation (e.g. a click
that actually enters the account) BEFORE the later steps that depend on it.

When met=false, return correctedBeats: the shot-list that WOULD achieve the goal, using
what's actually on the page. Rules learned from failures:
- To search, DON'T click a "Search" nav link and DON'T target the ambiguous word
  "Search" — emit a single type beat targeting the actual SEARCH BOX (its placeholder),
  value = the query, submit = true. No redundant click before typing a field.
- To SUBMIT a form (login, signup, search), NEVER emit a separate click beat on a named
  button — set submit=true on the form's LAST type beat instead. The shoot then presses
  Enter and mechanically locates the form's real submit control, and VERIFIES the page
  changed. A named click is fragile: on a login page the word "Войти"/"Sign in" often
  fuzzy-matches an alternative-login option (QR code, SSO) and derails the flow.
- NEVER add a beat that closes/dismisses a popup, modal, cookie banner, or notification
  (ЗАКРЫТЬ / Close / ✕ / Accept / Got it). The shoot clears blocking overlays
  automatically before every action, and a popup you saw in one run may not appear in
  the next — a dismissal beat then FAILS the film ("target never appeared"). If a
  popup blocked a step, just re-plan the step itself; the shoot handles the popup.
- An ICON-ONLY control (globe/language switcher, bell, gear, avatar) MAY be a click
  target: describe it plainly and unambiguously ("globe language icon in the top bar"),
  not with an emoji character. When no text matches, the shoot locates it VISUALLY
  from your description.
- Ground every target to a REAL, unambiguous element. Drop steps that don't serve the goal.
- Keep it minimal: the fewest beats that accomplish the goal.

You may also receive SHOOT FAILURES — required actions the shoot itself reports it could
NOT perform even after recovery (a submit that never changed the page, a click target
that never appeared). These are GROUND TRUTH: met=false. Filming STOPPED at the first
failure, so later frames don't exist — judge from the failure report, not just frames.
Correct the plan to achieve the same outcome ANOTHER WAY (e.g. a submit that never
landed → an explicit click beat on the form's real submit button by its exact on-screen
label; a target that never appeared → insert the missing step that makes it appear).
If the failure looks unfixable by re-planning (wrong credentials, a captcha, the site
rejects the flow), return correctedBeats=[] so the pipeline stops with a truthful error.

If met=true, correctedBeats = [].`;

// Judge the finished video against the goal. Returns { met, reason, correctedBeats }.
// `misses` = the shoot's own report of required actions it could not perform (ground
// truth, passed through to the judge so it can replan around the ACTUAL failure).
// Defensive: any failure → { met:true } so review NEVER blocks shipping a rendered video
// (the deterministic miss-gate in run.js still applies regardless).
interface AssessGoalParams {
  jobId: string;
  goal?: string | null;
  jobPaths: JobPaths;
  manifest?: Manifest | null;
  screenplay?: Screenplay | null;
  /** Optional: absent when a round produced no watchable render (frames are then skipped). */
  videoPath?: string;
  misses?: UnfilledMiss[];
  /** The shot-list came verbatim from the user — corrections must stay within it. */
  explicit?: boolean;
}

interface GoalAssessment {
  met: boolean;
  reason: string;
  correctedBeats: Beat[];
}

/** Raw shape of assess_goal's tool payload (GOAL_TOOL's input_schema, above). */
interface GoalToolResult {
  met?: boolean;
  reason?: string;
  correctedBeats?: Array<{
    op?: string;
    target?: string | null;
    to?: string | null;
    seconds?: number | null;
    value?: string | null;
    submit?: boolean;
  }>;
}

export async function assessGoal({
  jobId,
  goal,
  jobPaths,
  manifest,
  screenplay,
  videoPath,
  misses = [],
  explicit = false,
}: AssessGoalParams): Promise<GoalAssessment> {
  try {
    const g = (goal || '').trim();
    if (!g) return { met: true, reason: 'no explicit goal to check', correctedBeats: [] };
    const scenes = ((manifest?.scenes?.length ? manifest.scenes : screenplay?.scenes) ||
      []) as ReviewSceneLike[];
    const dur = manifest?.masterDurationSec || scenes[scenes.length - 1]?.endSec || 0;
    if (!dur) return { met: true, reason: 'no duration to sample', correctedBeats: [] };
    const reviewDir = jobPaths.reviewDir || path.join(jobPaths.dir, 'review');
    // Sample an evenly-spaced STORYBOARD across the whole video (start → end).
    const N = Math.min(6, Math.max(3, scenes.length));
    const sampled = await mapLimit(
      Array.from({ length: N }, (_, i) => i),
      4,
      async (i): Promise<{ label: string; block: PromptContentBlock } | null> => {
        if (!videoPath) return null;
        const t = +(0.4 + (dur - 0.8) * (i / (N - 1))).toFixed(2);
        const f = path.join(reviewDir, `goal-${i}.jpg`);
        try {
          await extractFrame(videoPath, Math.max(0.1, t), f);
          return { label: `frame ${i + 1}/${N} @${t}s`, block: await imageBlock(f) };
        } catch {
          return null; /* skip this frame */
        }
      },
    );
    const imgs = sampled.filter((x): x is { label: string; block: PromptContentBlock } => !!x);
    if (!imgs.length) return { met: true, reason: 'could not sample frames', correctedBeats: [] };
    // Describe the shot-list that was attempted (so the judge sees intent vs result).
    const attempted = (screenplay?.scenes || [])
      .map(
        (s: Scene, i: number) =>
          `${i + 1}. ${(s.actions || []).map((a) => `${a.op}${a.target ? ` "${String(a.target).slice(0, 40)}"` : ''}${a.value ? `="${a.value}"` : ''}${a.submit ? '+Enter' : ''}`).join(', ')}`,
      )
      .join('\n');
    const failures = (misses || [])
      .map((m) => `- scene ${m.scene}: ${m.op}${m.target ? ` "${m.target}"` : ''} — ${m.reason}`)
      .join('\n');
    // REACHED STATES — the ACTUAL page each scene filmed on (from the shoot, not the
    // plan). This is ground truth the frames can't reliably convey: whether the flow
    // truly navigated (e.g. reached the app cabinet) or just parked on an earlier screen.
    // A collapsed run of scenes that never left one URL is the tell for "never actually
    // entered X" (job 90 sat on the account-picker the whole back half while captions
    // claimed the cabinet was open).
    const urls = (manifest?.scenes || [])
      .map((s) => (s.state?.url || '').replace(/\?.*$/, ''))
      .filter(Boolean);
    const reached = [...new Set(urls)];
    const reachedBlock = reached.length
      ? `\nPAGES ACTUALLY REACHED (in order, deduped — the real URLs filmed):\n${reached.map((u, i) => `${i + 1}. ${u}`).join('\n')}\n`
      : '';
    const content: PromptContentBlock[] = [
      {
        type: 'text',
        text: `GOAL: ${g}\n\nSHOT-LIST ATTEMPTED:\n${attempted || '(none)'}\n${failures ? `\nSHOOT FAILURES (ground truth — filming stopped at the first one):\n${failures}\n` : ''}${reachedBlock}\nFINISHED VIDEO — ${imgs.length} frames in order:`,
      },
      ...imgs.flatMap((im) => [{ type: 'text' as const, text: im.label }, im.block]),
    ];
    // GOAL_TOOL's input_schema shape isn't a zod schema callTool() can infer from
    // (see claude.ts) — the generic pins the payload to the shape it actually asks for.
    // Explicit briefs: the user dictated the steps verbatim. The judge may only
    // repair steps that FAILED — never widen the plan with interactions the user
    // didn't ask for (a page's own animated demo widget is NOT part of the goal).
    const system = explicit
      ? `${GOAL_SYSTEM}\n\nTHE SHOT-LIST CAME VERBATIM FROM THE USER — these are explicit instructions,\nnot a brief to interpret. met=true if the listed steps were performed, even if the\npage shows other things a video COULD do. correctedBeats may only repair steps that\nfailed, expressed another way; NEVER add typing/clicking/navigation the user's steps\ndon't contain.`
      : GOAL_SYSTEM;
    const r = await callTool<GoalToolResult>({
      model: config.reviewModel || config.authorModel,
      system,
      content,
      tool: GOAL_TOOL,
    });
    const VALID: Set<string> = new Set(['hover', 'scroll', 'wait', 'click', 'type', 'scrollTop']);
    const correctedBeats: Beat[] = (Array.isArray(r?.correctedBeats) ? r.correctedBeats : [])
      .filter((b) => !!b && !!b.op && VALID.has(b.op))
      .map((b) => ({
        op: b.op as BeatOp,
        target: b.target != null ? String(b.target) : null,
        to: b.op === 'hover' && b.to != null ? String(b.to) : null,
        seconds: typeof b.seconds === 'number' ? b.seconds : null,
        value: b.value != null ? String(b.value) : null,
        submit: b.op === 'type' ? b.submit !== false : undefined,
      }));
    const met = r?.met === true;
    log.info('goal assessment', {
      jobId,
      met,
      reason: (r?.reason || '').slice(0, 120),
      corrected: correctedBeats.length,
    });
    return { met, reason: r?.reason || '', correctedBeats: met ? [] : correctedBeats };
  } catch (e) {
    log.warn('goal assessment failed — not blocking', {
      jobId,
      err: e instanceof Error ? e.message.split('\n')[0] : String(e),
    });
    return { met: true, reason: 'assessment error', correctedBeats: [] };
  }
}

interface ReviewFilmParams {
  jobId: string;
  jobPaths: JobPaths;
  bible?: Bible | null;
  screenplay?: Screenplay | null;
  manifest?: Manifest | null;
}

/** Shape of fix.* on the review_scene tool payload (REVIEW_TOOL's schema, above). */
interface SceneFix {
  kind?: 'none' | 'caption' | 'reframe';
  caption?: { text?: string; pos?: 'top' | 'bottom' };
  align?: 'media' | 'start' | 'center' | 'end';
}

/** Raw shape of review_scene's tool payload. */
interface ReviewToolResult {
  ok?: boolean;
  issue?: string;
  captionSupported?: boolean;
  fix?: SceneFix;
}

interface SceneVerdict {
  scene: number;
  ok: boolean;
  kind: string;
  issue: string;
  fix: SceneFix;
  existingCaption: string | null;
  captionUnsupported: boolean;
}

interface ReviewResult {
  verdicts: SceneVerdict[];
  applied: { reframeOps: ScreenplayOp[]; reeditOps: EditOp[] } | null;
  videoUrl?: string | null;
}

export async function reviewFilm({
  jobId,
  jobPaths,
  bible,
  screenplay,
  manifest,
}: ReviewFilmParams): Promise<ReviewResult> {
  try {
    // 1. Resolve the rendered video + the scenes to review.
    const videoPath = path.join(jobPaths.dir, 'out', 'walkthrough.mp4');
    const scenes = ((manifest?.scenes?.length ? manifest.scenes : screenplay?.scenes) ||
      []) as ReviewSceneLike[];
    if (!scenes.length) {
      log.warn('review skipped — no scenes', { jobId });
      return { verdicts: [], applied: null };
    }
    const masterDur = manifest?.masterDurationSec || scenes[scenes.length - 1]?.endSec || 0;
    const reviewDir = jobPaths.reviewDir || path.join(jobPaths.dir, 'review');

    // 2 + 3. For each scene: extract ONE settled frame, then vision-review it.
    // Scenes are judged independently, so extraction + vision calls run in a
    // bounded pool — this was the pipeline's single longest stretch when serial.
    const brief = bible?.brief || '(none)';
    const reviewOne = async (sc: ReviewSceneLike): Promise<SceneVerdict | null> => {
      // See the ReviewSceneLike mismatch note above: `scene` is only ever missing when
      // falling back to screenplay-only scenes, a pre-existing (effectively dead) path.
      const n = sc.scene as number;
      const startSec = sc.startSec ?? 0;
      const endSec = sc.endSec ?? startSec + 1;
      // settled time: just before the cut, but not past the midpoint; clamped to clip.
      let t = Math.min(endSec - 0.3, (startSec + endSec) / 2);
      t = Math.max(0, Math.min(t, (masterDur || endSec) - 0.1));
      const frame = path.join(reviewDir, `scene-${n}.jpg`);
      try {
        await extractFrame(videoPath, +t.toFixed(2), frame);
      } catch (e) {
        log.warn('frame extract failed — skipping scene', {
          jobId,
          scene: n,
          err: e instanceof Error ? e.message.split('\n')[0] : String(e),
        });
        return null;
      }
      // The caption ALREADY burned onto this scene (baked by the decorator, or added by
      // an earlier pass) — the reviewer verifies it against the real frame below.
      const existingCaption =
        (sc.effects || []).find((e): e is CaptionEffect => e.fx === 'caption' && !!e.text)?.text ||
        null;
      let v: ReviewToolResult;
      try {
        const img = await imageBlock(frame);
        // REVIEW_TOOL's schema isn't a zod schema callTool() can infer from (see
        // claude.ts) — the generic pins the payload to the shape it actually asks for.
        const r = await callTool<ReviewToolResult>({
          model: config.sceneReviewModel || config.reviewModel || config.authorModel,
          system: REVIEW_SYSTEM,
          content: [
            {
              type: 'text',
              text: `BRIEF: ${brief}\n\nSCENE ${n} INTENT: "${sc.intent || '(none)'}"\n${existingCaption ? `\nEXISTING CAPTION ON THIS FRAME: "${existingCaption}" — set captionSupported=false if the frame does not visually support this claim.\n` : ''}\nJudge the attached frame for this scene.`,
            },
            img,
          ],
          tool: REVIEW_TOOL,
        });
        v = r || {};
      } catch (e) {
        log.warn('vision review failed — treating scene as ok', {
          jobId,
          scene: n,
          err: e instanceof Error ? e.message.split('\n')[0] : String(e),
        });
        return null;
      }
      const fix = v.fix || {};
      const kind = fix.kind || 'none';
      // captionSupported defaults to true (don't remove a caption the model didn't judge).
      const captionUnsupported = !!existingCaption && v.captionSupported === false;
      if (captionUnsupported)
        log.warn('caption not supported by its frame — will remove', {
          scene: n,
          caption: existingCaption.slice(0, 50),
        });
      log.info('scene verdict', {
        scene: n,
        ok: !!v.ok,
        kind,
        issue: (v.issue || '').slice(0, 90),
        captionSupported: v.captionSupported,
      });
      return {
        scene: n,
        ok: !!v.ok,
        kind,
        issue: v.issue || '',
        fix,
        existingCaption,
        captionUnsupported,
      };
    };
    const verdicts: SceneVerdict[] = (await mapLimit(scenes, 4, reviewOne)).filter(
      (v): v is SceneVerdict => v !== null,
    );

    // SECRET GUARD (deterministic — the prompt rule alone is probabilistic). The shoot
    // marks scenes that typed into a password-type field; any caption echoing such a
    // scene's typed value is dropped outright. This is what stopped working the moment
    // a reviewer captioned a login scene with the literal password from the brief.
    const secretVals = new Set<string>();
    for (const ms of scenes) {
      if (!ms.secret) continue;
      const sp = screenplay?.scenes?.[(ms.scene as number) - 1];
      for (const act of sp?.actions || [])
        if (act.op === 'type' && act.value && act.value.length >= 4) secretVals.add(act.value);
    }
    const leaksSecret = (text?: string | null) =>
      [...secretVals].some((v) => (text || '').includes(v));

    // 4. Build fixes from verdicts (skip ok=true).
    // Only scenes whose screenplay scene actually has a scrollThrough can be reframed —
    // setScrollAlign on a click/type/wait scene throws and (pre-fix) aborted the whole
    // review. A reframe verdict on a non-scroll scene degrades to its caption, if any.
    const scrollScenes = new Set<number>(
      (screenplay?.scenes || [])
        .map((s, i) => ((s.actions || []).some((a) => a.op === 'scrollThrough') ? i + 1 : null))
        .filter((n): n is number => n != null),
    );
    const ALIGN_VALUES: ScrollAlign[] = ['media', 'start', 'center', 'end'];
    const reframeScenes = new Set<number>();
    const reframeOps: ScreenplayOp[] = [];
    const reeditOps: EditOp[] = [];
    for (const vd of verdicts) {
      if (vd.ok) continue;
      const fix = vd.fix || {};
      if (fix.kind === 'reframe' && scrollScenes.has(vd.scene)) {
        const align: ScrollAlign =
          fix.align && ALIGN_VALUES.includes(fix.align) ? fix.align : 'media';
        reframeScenes.add(vd.scene);
        reframeOps.push({ op: 'scene.setScrollAlign', scene: vd.scene, align });
        // fold a caption into the SAME reshoot if this scene also wants one
        if (fix.caption?.text && !leaksSecret(fix.caption.text)) {
          reframeOps.push({
            op: 'scene.addCaption',
            scene: vd.scene,
            text: fix.caption.text,
            pos: fix.caption.pos === 'top' ? 'top' : 'bottom',
          });
        }
      } else if (fix.kind === 'reframe' && fix.caption?.text && !leaksSecret(fix.caption.text)) {
        // can't scroll-reframe a non-scroll scene → fall back to the caption it offered.
        reeditOps.push({
          op: 'caption.add',
          scene: vd.scene,
          text: fix.caption.text,
          pos: fix.caption.pos === 'top' ? 'top' : 'bottom',
        });
      } else if (fix.kind === 'reframe') {
        log.info('reframe verdict skipped — scene has no scrollThrough and no caption', {
          jobId,
          scene: vd.scene,
        });
      }
    }
    // CAPTION GROUNDING (truthfulness gate) — remove any pre-existing caption the frame
    // did NOT visually support. Runs regardless of the framing verdict: a scene can be
    // well-framed yet carry a caption that claims something not on screen (job 90:
    // "B&B LTD cabinet — fully loaded" burned over the account-picker screen). Skip
    // scenes being reframed (their reshoot re-derives effects). Removal precedes any
    // caption.add below, so a scene can lose a false caption and gain a true one.
    for (const vd of verdicts) {
      if (vd.captionUnsupported && vd.existingCaption && !reframeScenes.has(vd.scene)) {
        reeditOps.push({
          op: 'effect.removeOne',
          scene: vd.scene,
          fx: 'caption',
          text: vd.existingCaption,
        });
        log.info('removing unsupported caption', {
          jobId,
          scene: vd.scene,
          caption: vd.existingCaption.slice(0, 50),
        });
      }
    }
    for (const vd of verdicts) {
      if (vd.ok) continue;
      const fix = vd.fix || {};
      // caption-only verdicts for scenes NOT already being reframed
      if (fix.kind === 'caption' && fix.caption?.text && !reframeScenes.has(vd.scene)) {
        if (leaksSecret(fix.caption.text)) {
          log.warn('caption dropped — echoes a secret typed value', { jobId, scene: vd.scene });
          continue;
        }
        reeditOps.push({
          op: 'caption.add',
          scene: vd.scene,
          text: fix.caption.text,
          pos: fix.caption.pos === 'top' ? 'top' : 'bottom',
        });
      }
    }

    // 5. Apply. reshoot first (touches footage), then reedit (overlay-only) — the
    // scene sets are disjoint and reedit reads the latest versioned artifacts. Each
    // returns the new current render's public URL; the last one applied is current.
    // Each path is isolated: a failure in the reshoot (e.g. one bad op) must NOT lose
    // the reedit captions, and vice-versa.
    let videoUrl: string | null = null;
    if (reframeOps.length) {
      try {
        // MISMATCH note: reshootJob's real param is `screenplayOps` (reshoot.ts),
        // not `ops` as ReshootJobData in types.ts declares.
        const r = await reshootJob({ jobId, screenplayOps: reframeOps, label: 'review:reframe' });
        videoUrl = r?.videoUrl || videoUrl;
      } catch (e) {
        log.warn('reframe reshoot failed — keeping other fixes', {
          jobId,
          err: e instanceof Error ? e.message.split('\n')[0] : String(e),
        });
      }
    }
    if (reeditOps.length) {
      try {
        const r = await reeditJob({ jobId, ops: reeditOps, label: 'review:captions' });
        videoUrl = r?.videoUrl || videoUrl;
      } catch (e) {
        log.warn('caption reedit failed — keeping other fixes', {
          jobId,
          err: e instanceof Error ? e.message.split('\n')[0] : String(e),
        });
      }
    }

    // 6. Summarize.
    const reframed = reframeScenes.size;
    const captioned = reeditOps.length;
    log.info('review summary', { jobId, reviewed: verdicts.length, reframed, captioned });
    return { verdicts, applied: { reframeOps, reeditOps }, videoUrl };
  } catch (e) {
    log.warn('review phase error (non-fatal)', {
      jobId,
      err: e instanceof Error ? e.message.split('\n')[0] : String(e),
    });
    return { verdicts: [], applied: null };
  }
}
