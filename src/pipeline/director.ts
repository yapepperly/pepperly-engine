// NL RE-DIRECTOR — turns a plain-language edit instruction ("make the ending
// softer", "change that caption to X", "end on Start free instead") into a
// structured plan: a TIER (edit = instant re-render of overlays/effects;
// reshoot = new footage because the cursor must DO something different) plus an
// ordered op list, then routes to reeditJob (Tier-1) or reshootJob (Tier-2).
// Same structured-output pattern as the screenwriter — the model fills a tool.
import path from 'path';
import fs from 'fs/promises';
import { makeJobDir } from './paths.js';
import { reeditJob } from './reedit.js';
import { reshootJob } from './reshoot.js';
import { getStorage } from '../storage/index.js';
import { callTool } from './claude.js';
import type { ToolDef } from './claude.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type {
  EditOp,
  EditPlan,
  EditTier,
  Manifest,
  ReeditResult,
  ReshootResult,
  Screenplay,
  ScreenplayOp,
  Take,
} from '../types.js';

const log = logger('director');

const DIRECTOR_TOOL: ToolDef = {
  name: 'emit_edit_plan',
  description: 'Translate the edit instruction into a tier + ordered ops.',
  input_schema: {
    type: 'object',
    properties: {
      tier: {
        type: 'string',
        enum: ['edit', 'reshoot'],
        description:
          'edit = only captions/highlights/zoom/title/timing change (instant, reuses the footage). reshoot = the cursor must do something different (click/type/scroll/ending/scene order) — needs new footage.',
      },
      ops: {
        type: 'array',
        description: 'Ordered ops. Use Tier-1 ops for tier="edit", Tier-2 ops for tier="reshoot".',
        items: { type: 'object' },
      },
      note: { type: 'string', description: 'One sentence telling the user what you changed.' },
    },
    required: ['tier', 'ops', 'note'],
  },
};

const SYSTEM = `You are the RE-DIRECTOR for a product-walkthrough video. The user gives a
plain-language edit; you translate it into a TIER and an ordered list of OPS that
strictly reference the CURRENT video below. Never invent scenes/elements.

The master is RAW FOOTAGE. TIER "edit" can now re-time and re-frame it in post —
speed, cut, hold, trim, and add zooms — so almost everything except changing what
the cursor DOES is an instant edit.

TIER "edit" (instant, no re-shoot):
  OVERLAYS / TITLE:
  { "op":"caption.setText", "scene":N, "text":"..." }
  { "op":"caption.setTiming", "scene":N, "atSec":S, "holdSec":S }
  { "op":"caption.add", "scene":N, "text":"...", "pos":"top|bottom" }
  { "op":"effect.setIntensity", "scene":N, "fx":"zoom|highlight", "intensity":"subtle|medium|strong", "target":"<optional element text>" }  // MODIFIES an existing effect
  { "op":"effect.setTiming", "scene":N, "fx":"zoom|highlight", "atSec":S, "holdSec":S }  // MODIFIES an existing effect
  { "op":"effect.remove", "scene":N, "fx":"zoom|highlight", "target":"<optional>" }
  { "op":"setTitle", "title":"..." }
  TIME (master seconds — use the scene "from"/"to" times below to pick ranges):
  { "op":"time.setSpeed", "from":S, "to":S, "speed":F }   // F>1 faster, F<1 slower
  { "op":"time.cut", "from":S, "to":S }                   // remove a stretch
  { "op":"time.hold", "at":S, "holdSec":S }               // freeze on a frame
  { "op":"time.trim", "startSec":S, "endSec":S }          // overall in/out
  { "op":"time.reset" }                                   // back to full, 1×
  FRAME — ADD a new Ken-Burns zoom on the footage. Use THIS to add a zoom (not
  effect.setIntensity). "target" is optional: name an element already in the scene to
  zoom onto it, or OMIT target for a centred whole-frame punch-in.
  { "op":"frame.zoom", "scene":N, "target":"<optional element text in that scene>", "intensity":"subtle|medium|strong", "atSec":S, "holdSec":S }

TIER "reshoot" (new footage) — ONLY when the cursor must DO something different:
  { "op":"scene.setTypedValue", "scene":N, "target":"<input placeholder>", "value":"..." }
  { "op":"scene.setEnding", "target":"<exact button/element text>" }
  { "op":"scene.setDuration", "scene":N, "durationSec":S }
  { "op":"scene.remove", "scene":N }

RULES
- Prefer TIER "edit". Pacing, length, and framing are now post edits:
    • "faster" / "shorter" / "smooth scroll without stops" → time.setSpeed (or
      time.cut) over the relevant scenes' [from,to] master range. A scroll that
      "stops" is dwell time — speed that range up (e.g. 1.8×) to remove the pauses.
    • "linger / hold on X" → time.hold at that frame, or slow that range.
    • "zoom into X" where X is already on screen → frame.zoom on its scene.
- ADD vs MODIFY: to ADD a zoom/highlight/blur use frame.zoom / frame.highlight /
  frame.blur (they create the effect; omit "target" for a centred whole-frame zoom).
  effect.setIntensity / effect.setTiming / effect.remove ONLY change an effect that
  is ALREADY listed in that scene's "effects" below — never use them to add one.
  Only choose "reshoot" when the on-screen ACTION itself must change (different
  click target, different typed text, dropped/added scene, different ending).
- "scene" is the scene NUMBER. TIME ops use master SECONDS — read each scene's
  "from"/"to" below and pick ranges inside them. Effect/frame/ending "target"
  must match text that already exists in that scene.
- Output ONLY ops the instruction requires. Keep it minimal.`;

/** Compact, model-readable view of one scene for the director prompt. */
interface DescribedScene {
  scene: number;
  act?: string;
  intent?: string;
  from: number;
  to: number;
  effects: Array<{ fx: string; text?: string; target?: string; intensity?: string }>;
  actions?: Array<{ op: string; target?: string; value?: string }>;
}

/** Compact, model-readable view of the current video (describe()'s return shape). */
interface DescribedVideo {
  title?: string;
  durationSec?: number;
  scenes: DescribedScene[];
}

// Build a compact, model-readable view of the current video.
function describe(manifest: Manifest, screenplay: Screenplay | null): DescribedVideo {
  const scenes: DescribedScene[] = (manifest.scenes || []).map((s: Take) => {
    const sp = (screenplay?.scenes || [])[s.scene - 1];
    return {
      scene: s.scene,
      act: s.act,
      intent: s.intent,
      from: s.startSec,
      to: s.endSec, // master seconds — TIME ops target these ranges
      effects: (s.effects || []).map((e) =>
        e.fx === 'caption'
          ? { fx: 'caption', text: e.text }
          : { fx: e.fx, target: e.target, intensity: e.intensity },
      ),
      // actions only matter for reshoot; include when we have the screenplay.
      // A screenplay scene may carry no `actions` (e.g. a pure scroll/wait beat), so guard it.
      actions:
        sp && Array.isArray(sp.actions)
          ? sp.actions
              .map((a) => ({ op: a.op, target: a.target, value: a.value }))
              .filter((a) => a.target || a.value)
          : undefined,
    };
  });
  return { title: manifest.title, durationSec: manifest.masterDurationSec, scenes };
}

/** The model's raw captured payload for emit_edit_plan, before coercion into `EditPlan`. */
interface RawEditPlanPayload {
  tier?: unknown;
  ops?: unknown;
  note?: unknown;
}

// Translate an instruction into a {tier, ops, note} plan — WITHOUT applying it.
// The editor uses this to stage the AI's proposal in the pending tray for review.
export async function planEdit({
  jobId,
  instruction,
}: {
  jobId: string;
  instruction: string;
}): Promise<EditPlan> {
  const storage = getStorage();
  const jp = await makeJobDir(`${jobId}-direct`);
  // Current manifest (effects) + screenplay (actions, for reshoot) if persisted.
  const takesPath = path.join(jp.dir, 'takes.json');
  await storage.fetch(`${jobId}/takes.json`, takesPath);
  const manifest = JSON.parse(await fs.readFile(takesPath, 'utf8')) as Manifest;
  let screenplay: Screenplay | null = null;
  if (await storage.exists(`${jobId}/screenplay.json`)) {
    screenplay = JSON.parse(await storage.getText(`${jobId}/screenplay.json`)) as Screenplay;
  }

  const plan = await callTool<RawEditPlanPayload>({
    model: config.reviewModel || config.authorModel,
    system: SYSTEM,
    content: [
      {
        type: 'text',
        text: `CURRENT VIDEO:\n${JSON.stringify(describe(manifest, screenplay), null, 2)}\n\nINSTRUCTION: ${instruction}${screenplay ? '' : '\n\n(NOTE: shot list not available — only TIER "edit" is possible for this video.)'}`,
      },
    ],
    tool: DIRECTOR_TOOL,
  });
  const tier: EditTier = plan.tier === 'reshoot' ? 'reshoot' : 'edit';
  const ops = (Array.isArray(plan.ops) ? plan.ops : []) as Array<EditOp | ScreenplayOp>;
  const note = typeof plan.note === 'string' ? plan.note : '';
  log.info('edit plan', { jobId, tier, ops: ops.length, note });
  return { jobId, tier, ops, note, hasScreenplay: !!screenplay };
}

/** directEdit() result: either a no-op (nothing to apply) or the applied edit/reshoot result. */
export type DirectEditResult =
  | { jobId: string; tier: EditTier; note: string; applied: false }
  | (ReshootResult & { tier: 'reshoot'; note: string })
  | (ReeditResult & { tier: 'edit'; note: string });

export async function directEdit({
  jobId,
  instruction,
}: {
  jobId: string;
  instruction: string;
}): Promise<DirectEditResult> {
  const plan = await planEdit({ jobId, instruction });

  if (!plan.ops?.length) return { jobId, tier: plan.tier, note: plan.note, applied: false };
  if (plan.tier === 'reshoot') {
    if (!plan.hasScreenplay)
      throw new Error('reshoot requested but screenplay.json not persisted for this job');
    const r = await reshootJob({
      jobId,
      screenplayOps: plan.ops as ScreenplayOp[],
      label: instruction,
    });
    return { ...r, tier: 'reshoot', note: plan.note };
  }
  const r = await reeditJob({ jobId, ops: plan.ops as EditOp[], label: instruction });
  return { ...r, tier: 'edit', note: plan.note };
}
