// The full job pipeline, run by the worker — the FILM pipeline:
//   scout → screenplay → shoot → edit → upload
// Each stage is grounded in the previous one's output (the site bible is the
// single source of truth; the screenplay references only scouted elements; the
// shoot films a real browser; the edit lays captions/highlights/zoom). Skeptic
// loops live INSIDE scout and screenplay, so there's no separate review round
// here. Reports stage progress so the API/UI can show what's happening.
//
// The shoot stage picks its backend by process.platform: on a Linux worker
// (production, in the container) it films a virtual display via Xvfb; on macOS
// (local dev) it films the real screen. Same code, no docker-run-per-job.
import path from 'path';
import fs from 'fs/promises';
import { execFile } from 'child_process';
import { makeJobDir, cleanupJobDir } from './paths.js';
import { scoutSite } from './scout.js';
import { getSessionBible } from './planSession.js';
import { writeScreenplay } from './screenplay.js';
import { planBrief } from './brief.js';
import { shootFilm } from './shoot.js';
import { shootAgenticFilm } from './shootAgentic.js';
import { planFlow } from './studio/planner.js';
import { recordScripted } from './studio/recorder.js';
import { editStudio } from './studio/edit.js';
import { scrubSteps } from './studio/sensitive.js';
import { verifyStudio } from './studio/verify.js';
import { runWtsJob } from './wtsBridge.js';
import { editFilm } from './edit.js';
import type { EditResult } from './edit.js';
import { reviewFilm, assessGoal } from './reviewer.js';
import { getStorage } from '../storage/index.js';
import { config } from '../config.js';
import { STAGES } from '../queue.js';
import { logger, attachLogSink } from '../logger.js';
import { appendJobLog } from './joblog.js';
import { resetTokens, getTokens, tokensSince } from './stats.js';
import type {
  Effect,
  JobProgress,
  Manifest,
  ScoutBlocker,
  Screenplay,
  UnfilledMiss,
  WalkthroughJobData,
} from '../types.js';

const log = logger('pipeline');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const SAMPLE_CAP_SEC = Number(process.env.SAMPLE_CAP_SEC) || 15;
// A short font list; first that exists is used for the signature. If none are
// present (unusual server), we still ship the trimmed clip, just unmarked.
const SAMPLE_FONTS = [
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
];

/** Trim a rendered reel to a short, watermarked sample. Returns null on failure
 *  (caller keeps the full render — a sample is best-effort, never fatal). */
async function makeSampleClip(
  src: string,
  dir: string,
): Promise<{ path: string; durationSec: number } | null> {
  const out = path.join(dir, 'sample.mp4');
  let font = '';
  for (const f of SAMPLE_FONTS) {
    try {
      await fs.access(f);
      font = f;
      break;
    } catch {
      /* next */
    }
  }
  const vf = font
    ? `drawtext=fontfile=${font}:text='pepperly':fontcolor=white@0.9:fontsize=16:box=1:boxcolor=black@0.28:boxborderw=7:x=w-tw-22:y=h-th-22`
    : null;
  const args = [
    '-y',
    '-v',
    'error',
    '-t',
    String(SAMPLE_CAP_SEC),
    '-i',
    src,
    ...(vf ? ['-vf', vf] : []),
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    out,
  ];
  try {
    await new Promise<void>((res, rej) => execFile(FFMPEG, args, (e) => (e ? rej(e) : res())));
    const probed = await new Promise<number>((r) =>
      execFile(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out],
        (e, o) => r(e ? SAMPLE_CAP_SEC : +String(o).trim() || SAMPLE_CAP_SEC),
      ),
    );
    log.info('sample clip made', { out, durationSec: +probed.toFixed(2), font: font || 'none' });
    return { path: out, durationSec: +probed.toFixed(2) };
  } catch (e) {
    log.warn('sample clip failed — keeping full render', {
      err: e instanceof Error ? e.message.split('\n')[0] : String(e),
    });
    return null;
  }
}

// An Error carrying a structured blocker so the worker can mark the job
// unrecoverable and surface a user-fixable reason instead of retrying.
type BlockerError = Error & { blocker?: ScoutBlocker | Record<string, unknown> };

// A per-phase record: wall-clock seconds + token delta, plus the flags the
// bypass branches stamp (provided step-script / reused planning scout).
type PhaseRecord = {
  sec: number;
  tokens: { in: number; out: number; calls: number } & Record<string, number>;
  provided?: boolean;
  reused?: boolean;
};

export async function runJob(
  {
    jobId,
    url,
    description,
    beats,
    steps,
    planSessionId,
    colorScheme,
    agentic = config.agenticShoot,
    mode = null,
    cursorStyle = 'arrow',
    captions = true,
    sample = false,
  }: WalkthroughJobData & { jobId: string },
  onProgress: (p: JobProgress) => void = () => {},
) {
  // Which shoot pipeline: explicit per-job mode > SHOOT_MODE env > agentic flag > classic.
  // An explicit step-script always routes to studio — the recorder replays it verbatim.
  const hasSteps = Array.isArray(steps) && steps.length > 0;
  const shootMode = hasSteps
    ? 'studio'
    : mode || config.shootMode || (agentic ? 'agentic' : 'classic');
  const jobPaths = await makeJobDir(jobId);
  // Capture EVERY log line this job emits (all scopes: scout/shoot/edit/reviewer/…)
  // so it can be persisted as a job.log artifact. Job 239's post-mortem had to be
  // reconstructed from output artifacts because the console log was gone — the log
  // is the forensic record of WHY a film came out the way it did (focus checks,
  // type attempts, verify recoveries, derail decisions). Buffered in memory, not
  // streamed to disk: the review phase's reshoot/reedit WIPE and recreate this job
  // dir mid-run, which would sever a file stream.
  const logLines: string[] = [];
  const detachLog = attachLogSink((line) => logLines.push(line));
  const artifacts: Record<string, string> = {}; // name → public URL; shared with `finally` so job.log joins the map
  // Per-phase timing + token accounting. Each phase records wall-clock seconds and
  // the Claude tokens it consumed (delta from the previous snapshot).
  resetTokens();
  const phases: Record<string, PhaseRecord> = {};
  const t0 = Date.now();
  const runPhase = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const s = Date.now();
    const tk = getTokens();
    const r = await fn();
    phases[name] = { sec: +((Date.now() - s) / 1000).toFixed(1), tokens: tokensSince(tk) };
    const t = phases[name].tokens;
    log.info('phase done', {
      jobId,
      phase: name,
      sec: phases[name].sec,
      in: t.in,
      out: t.out,
      calls: t.calls,
    });
    return r;
  };
  try {
    // WALKTHROUGH-STUDIO (SHOOT_MODE=wts) — delegate the WHOLE generation to the
    // walkthrough-studio service (the productized skill rig at ~/work/walkthrough-studio):
    // scout → agent plan/record/verify → edit-plan → render all happen there; the engine
    // keeps its API/queue/storage contracts and just persists the returned MP4 +
    // edit-plan artifacts. Self-contained branch: returns BEFORE the pipelines below.
    if (shootMode === 'wts') {
      const wts = await runPhase('wts', () =>
        runWtsJob({
          url,
          description,
          jobPaths,
          cursorStyle,
          colorScheme,
          onProgress,
          quality: sample ? 'sample' : undefined,
        }),
      );
      log.info('wts generated', {
        jobId,
        wtsId: wts.wtsId,
        durationSec: wts.durationSec,
        captions: wts.captions?.length || 0,
        warnings: wts.warnings?.length || 0,
      });

      // Synthesize the engine's editable artifacts. takes.json must be a real
      // Manifest (scenes[] over the master) — the Studio editor loads it via
      // /jobs/:id/manifest and shows "Loading reel…" forever without scenes.
      // Scenes = consecutive mark windows; the mark name becomes the act label.
      // The bridge downloads CAPTIONLESS master footage; the service's captions
      // are mapped to caption EFFECTS here so the Studio user can edit/remove/add
      // them, and the engine's own compositor renders the walkthrough.
      const probed = await new Promise<{ w: number; h: number; fps: number } | null>((r) =>
        execFile(
          'ffprobe',
          [
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=width,height,r_frame_rate',
            '-of',
            'csv=p=0',
            wts.masterPath,
          ],
          (e, o) => {
            const [w, h, rate] = String(o || '')
              .trim()
              .split(',');
            const [num, den] = String(rate || '')
              .split('/')
              .map(Number);
            const fps = num && den ? Math.round(num / den) : 30;
            r(e || !Number(w) ? null : { w: Number(w), h: Number(h), fps });
          },
        ),
      );
      const dims = probed ? { w: probed.w, h: probed.h } : null;
      // Render the composite at the master's OWN fps: WTS motion-interpolates scroll
      // footage to 60fps, and rendering at a fixed 30 would frame-drop that smoothness.
      const masterFps = probed?.fps || 30;
      const marks = (wts.marks || [])
        .filter((m) => Number.isFinite(m?.t))
        .sort((a, b) => a.t - b.t);
      const pretty = (s: unknown) =>
        String(s || '')
          .replace(/[_-]+/g, ' ')
          .trim();
      const dur = +wts.durationSec.toFixed(2);
      let sceneList = marks.length
        ? marks
            .map((m, i) => ({
              scene: i + 1,
              act: pretty(m.name),
              startSec: +m.t.toFixed(2),
              endSec: +((i + 1 < marks.length ? marks[i + 1].t : dur) || dur).toFixed(2),
              effects: [] as Effect[],
            }))
            .filter((s) => s.endSec > s.startSec)
        : [{ scene: 1, act: 'walkthrough', startSec: 0, endSec: dur, effects: [] as Effect[] }];
      // Cover the full footage: the default edit trims to the scene span, and the
      // user saw the whole take in the service preview — don't lose the lead-in/tail.
      if (sceneList.length) {
        sceneList[0].startSec = 0;
        sceneList[sceneList.length - 1].endSec = dur;
        sceneList = sceneList.map((s, i) => ({ ...s, scene: i + 1 }));
      }
      // Service captions ({text, from, to} on the master timeline) → caption effects
      // on the scene containing `from` (atSec is scene-relative). Skipped entirely
      // when the reel was created with captions off (the user can still add their own).
      for (const c of captions ? wts.captions || [] : []) {
        if (!c?.text || !Number.isFinite(c.from)) continue;
        const sc =
          sceneList.find((s) => c.from >= s.startSec && c.from < s.endSec) ||
          sceneList[sceneList.length - 1];
        if (!sc) continue;
        sc.effects.push({
          fx: 'caption',
          text: c.text,
          pos: 'bottom',
          atSec: +(c.from - sc.startSec).toFixed(2),
          holdSec: +Math.max(1, (c.to ?? c.from + 3) - c.from).toFixed(2),
        });
      }
      // Service redactions (password-field pixelation, absolute px on the master
      // timeline) → removable BLUR effects on the containing scene: the walkthrough
      // still hides the field by default, but the Studio user can select the blur
      // box and delete it if they want the field visible.
      for (const r of wts.redactions || []) {
        if (!dims || !Number.isFinite(r?.from) || !(r.w > 0 && r.h > 0)) continue;
        const sc =
          sceneList.find((s) => r.from >= s.startSec && r.from < s.endSec) ||
          sceneList[sceneList.length - 1];
        if (!sc) continue;
        sc.effects.push({
          fx: 'blur',
          target: 'sensitive field',
          intensity: 'strong',
          atSec: +(r.from - sc.startSec).toFixed(2),
          holdSec: +Math.max(0.5, (r.to ?? dur) - r.from).toFixed(2),
          boxFrac: [
            +(r.x / dims.w).toFixed(4),
            +(r.y / dims.h).toFixed(4),
            +(r.w / dims.w).toFixed(4),
            +(r.h / dims.h).toFixed(4),
          ],
        });
      }
      const takes = {
        title: (description || url).slice(0, 60),
        brief: description,
        startUrl: url,
        viewport: dims || undefined,
        fps: masterFps,
        // Clean chrome-less full-frame footage: identity stage, no scrollbar trim
        // (same shape the import pipeline writes for user uploads).
        stage: dims
          ? {
              contentBox: { left: 0, top: 0, innerW: dims.w, innerH: dims.h },
              screenLogical: { w: dims.w, h: dims.h },
              scrollbarW: 0,
            }
          : undefined,
        master: path.relative(jobPaths.dir, wts.masterPath),
        masterDurationSec: dur,
        scenes: sceneList,
        // Generation stats surfaced in the Studio UI (genSeconds finalized below).
        stats: {
          genSeconds: null as number | null,
          agentSeconds: wts.agentStats?.agentSeconds ?? null,
          tokensIn: wts.agentStats?.tokensIn ?? null,
          tokensOut: wts.agentStats?.tokensOut ?? null,
          costUsd: wts.agentStats?.costUsd ?? null,
          turns: wts.agentStats?.turns ?? null,
          phaseSeconds: wts.agentStats?.phaseSeconds ?? null,
          recordRuns: wts.agentStats?.recordRuns ?? null,
        },
        // round-trip breadcrumbs for a future reedit path through the service
        source: 'walkthrough-studio',
        wtsId: wts.wtsId,
        marks: wts.marks,
        editPlan: wts.editPlan,
        warnings: wts.warnings,
      };
      await fs.writeFile(path.join(jobPaths.dir, 'takes.json'), JSON.stringify(takes, null, 2));

      // Composite captions (and any future effects) over the clean master with the
      // ENGINE's renderer — the same path Studio reedits use, so what the user sees
      // is exactly what caption edits will re-render.
      onProgress({ stage: STAGES.EDITING, pct: 88 });
      const ed = await runPhase('edit', () => editFilm({ manifest: takes, jobPaths }));
      log.info('wts composited', { jobId, durationSec: ed.durationSec, captions: ed.captions });
      wts.videoPath = ed.out;
      wts.renderDurationSec = ed.durationSec;
      // Free no-card sample: trim to a short teaser + drop a quiet "pepperly"
      // signature. The video stays complete and watchable — no wall, no end-card
      // (the upgrade nudge lives in the UI beside the player).
      if (sample) {
        const sampled = await makeSampleClip(ed.out, jobPaths.dir);
        if (sampled) {
          wts.videoPath = sampled.path;
          wts.renderDurationSec = sampled.durationSec;
        }
      }
      const bible = { brief: description, url, screens: [], wts: true };
      const screenplay = {
        scenes: (wts.marks || []).map((m, i) => ({ scene: i + 1, intent: m.name, atSec: m.t })),
        wts: true,
      };
      await fs.writeFile(
        path.join(jobPaths.dir, 'site-bible.json'),
        JSON.stringify(bible, null, 2),
      );
      await fs.writeFile(
        path.join(jobPaths.dir, 'screenplay.json'),
        JSON.stringify(screenplay, null, 2),
      );

      onProgress({ stage: STAGES.UPLOADING, pct: 92 });
      const storage = getStorage();
      const persist = async (name: string, srcPath: string) => {
        artifacts[name] = await storage.put(`${jobId}/${name}`, srcPath);
      };
      const videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, wts.videoPath);
      // Finalize the manifest's genSeconds (whole engine job wall-clock) now that we're done.
      takes.stats.genSeconds = +((Date.now() - t0) / 1000).toFixed(1);
      await fs.writeFile(path.join(jobPaths.dir, 'takes.json'), JSON.stringify(takes, null, 2));
      await persist('master.mp4', wts.masterPath); // CLEAN captionless footage — reedits composite over this
      await persist('takes.json', path.join(jobPaths.dir, 'takes.json'));
      await persist('screenplay.json', path.join(jobPaths.dir, 'screenplay.json'));
      await persist('site-bible.json', path.join(jobPaths.dir, 'site-bible.json'));

      const totalTokens = getTokens();
      const stats = {
        jobId,
        totalSec: +((Date.now() - t0) / 1000).toFixed(1),
        phases,
        tokens: totalTokens,
        videoDurationSec: wts.renderDurationSec || wts.durationSec,
        wts: true,
        wtsId: wts.wtsId,
      };
      const statsPath = path.join(jobPaths.dir, 'stats.json');
      await fs.writeFile(statsPath, JSON.stringify(stats, null, 2));
      artifacts['stats.json'] = await storage.put(`${jobId}/stats.json`, statsPath);

      onProgress({ stage: STAGES.DONE, pct: 100 });
      return {
        videoUrl,
        durationSec: wts.renderDurationSec || wts.durationSec,
        scenes: wts.marks?.length || 0,
        screensVisited: 0,
        effects: { captions: wts.captions?.length || 0, highlights: 0, zooms: 0 },
        stats,
        artifacts,
      };
    }

    // STUDIO SHOOT (SHOOT_MODE=studio). Plan the flow ONCE headlessly (agentic-style
    // observe→act→verify, no camera), then film the emitted deterministic step script
    // fast via Playwright recordVideo + in-page cursor overlay, then a declarative edit
    // (captions from step intents, pixelated secrets). Ported from the walkthrough-video
    // skill. Self-contained branch: returns BEFORE the frozen pipelines below.
    if (shootMode === 'studio') {
      const viewport = { width: 1512, height: 957 };
      onProgress({ stage: STAGES.SCOUTING, pct: 10 });
      // PROVIDED-STEPS BYPASS: when the caller supplies an explicit step-script, replay it
      // verbatim and SKIP planFlow entirely — no per-step LLM at generation time. This is
      // the fast, deterministic, reliable path for a KNOWN flow (exact selectors, incl.
      // icon-only controls the planner can't discover). The recorder still auto-types
      // credentials and pixelates password fields. Otherwise, discover the flow.
      let plan;
      if (hasSteps) {
        plan = { startUrl: url, viewport, steps, stopReason: 'provided' };
        phases['plan-studio'] = { sec: 0, tokens: { in: 0, out: 0, calls: 0 }, provided: true };
        log.info('studio using provided step script (planner skipped)', {
          jobId,
          steps: steps.length,
        });
      } else {
        plan = await runPhase('plan-studio', () =>
          planFlow({ brief: description ?? '', startUrl: url, viewport }),
        );
        log.info('studio planned', {
          jobId,
          steps: plan.steps.length,
          stopReason: plan.stopReason,
        });
      }
      if (!plan.steps.length) {
        const err: BlockerError = new Error(
          `The walkthrough could not be planned (${plan.stopReason}). Re-check the flow and any credentials it depends on, then rerun.`,
        );
        err.blocker = { type: 'action_failed', reason: plan.stopReason, message: err.message };
        throw err;
      }
      // Persist the plan with credential values SCRUBBED: plan.json is uploaded to
      // object storage, so a plaintext password here would outlive the job. The
      // in-memory `plan` keeps real values — the recorder needs them to type.
      await fs.writeFile(
        path.join(jobPaths.dir, 'plan.json'),
        JSON.stringify({ ...plan, steps: scrubSteps(plan.steps) }, null, 2),
      );

      onProgress({ stage: STAGES.SHOOTING, pct: 45 });
      const takeDir = path.join(jobPaths.dir, 'out', 'takes');
      const rec = await runPhase('shoot-studio', () =>
        recordScripted({ steps: plan.steps, startUrl: url, outDir: takeDir, viewport }),
      );
      log.info('studio recorded', {
        jobId,
        video: rec.videoPath,
        marks: rec.marks.length,
        redactions: rec.redactions.length,
      });
      if (!rec.videoPath) {
        const err: BlockerError = new Error(
          'The walkthrough take did not produce a video. Rerun the job.',
        );
        err.blocker = { type: 'action_failed', reason: 'no video', message: err.message };
        throw err;
      }
      const recVideoPath = rec.videoPath; // narrowed non-null for the closures below

      onProgress({ stage: STAGES.EDITING, pct: 75 });
      const outMp4 = path.join(jobPaths.dir, 'out', 'walkthrough.mp4');
      const ed = await runPhase('edit', () =>
        editStudio({
          videoPath: recVideoPath,
          scenes: rec.scenes,
          redactions: rec.redactions,
          outPath: outMp4,
        }),
      );

      // master.mp4 = the untouched CLEAN take (transcoded, no baked pixelation), so
      // reedits can re-derive. Secret-field redactions become removable BLUR effects
      // on the manifest instead: the delivered walkthrough still hides the field, but
      // the Studio user can select the blur box and delete it if they want it visible.
      const masterMp4 = path.join(takeDir, 'master.mp4');
      await runPhase('master', async () =>
        editStudio({ videoPath: recVideoPath, scenes: [], redactions: [], outPath: masterMp4 }),
      );
      const { w: vw, h: vh } = rec.viewport;
      const sceneList = rec.scenes.map((s) => ({ ...s, effects: [] as Effect[] }));
      for (const r of rec.redactions || []) {
        if (!Number.isFinite(r?.from) || !(r.w > 0 && r.h > 0)) continue;
        const sc =
          sceneList.find((s) => r.from >= s.startSec && r.from < s.endSec) ||
          sceneList[sceneList.length - 1];
        if (!sc) continue;
        sc.effects.push({
          fx: 'blur',
          target: 'sensitive field',
          intensity: 'strong',
          atSec: +(r.from - sc.startSec).toFixed(2),
          holdSec: +Math.max(0.5, (r.to ?? sc.endSec) - r.from).toFixed(2),
          boxFrac: [
            +(r.x / vw).toFixed(4),
            +(r.y / vh).toFixed(4),
            +(r.w / vw).toFixed(4),
            +(r.h / vh).toFixed(4),
          ],
        });
      }
      const takes = {
        startUrl: url,
        viewport: rec.viewport,
        scenes: sceneList,
        marks: rec.marks,
        redactions: rec.redactions,
        master: path.relative(jobPaths.dir, masterMp4),
        studio: true,
      };
      await fs.writeFile(path.join(jobPaths.dir, 'takes.json'), JSON.stringify(takes, null, 2));
      const bible = { brief: description, url, screens: [], studio: true };
      // Same scrub as plan.json: screenplay.json embeds the step script and is persisted.
      const screenplay = {
        scenes: rec.scenes,
        colorScheme: colorScheme || null,
        studio: true,
        steps: scrubSteps(plan.steps),
      };
      await fs.writeFile(
        path.join(jobPaths.dir, 'site-bible.json'),
        JSON.stringify(bible, null, 2),
      );
      await fs.writeFile(
        path.join(jobPaths.dir, 'screenplay.json'),
        JSON.stringify(screenplay, null, 2),
      );

      // Look at the rendered result before shipping it: samples frames from the
      // final MP4 and reports clear defects (stray blur, wrong-language captions,
      // parked error banners) as job warnings. Non-fatal; STUDIO_VERIFY=0 disables.
      let renderWarnings: string[] = [];
      if (process.env.STUDIO_VERIFY !== '0') {
        renderWarnings = await runPhase('verify', () =>
          verifyStudio({ videoPath: ed.out, brief: description ?? '', workDir: jobPaths.dir }),
        );
        if (renderWarnings.length)
          log.warn('render verification found issues', { jobId, issues: renderWarnings });
      }

      onProgress({ stage: STAGES.UPLOADING, pct: 90 });
      const storage = getStorage();
      const persist = async (name: string, srcPath: string) => {
        artifacts[name] = await storage.put(`${jobId}/${name}`, srcPath);
      };
      const videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, ed.out);
      await persist('master.mp4', masterMp4);
      await persist('takes.json', path.join(jobPaths.dir, 'takes.json'));
      await persist('screenplay.json', path.join(jobPaths.dir, 'screenplay.json'));
      await persist('site-bible.json', path.join(jobPaths.dir, 'site-bible.json'));
      await persist('plan.json', path.join(jobPaths.dir, 'plan.json'));

      const totalTokens = getTokens();
      const stats = {
        jobId,
        totalSec: +((Date.now() - t0) / 1000).toFixed(1),
        phases,
        tokens: totalTokens,
        videoDurationSec: ed.durationSec,
        studio: true,
        warnings: renderWarnings,
      };
      const statsPath = path.join(jobPaths.dir, 'stats.json');
      await fs.writeFile(statsPath, JSON.stringify(stats, null, 2));
      artifacts['stats.json'] = await storage.put(`${jobId}/stats.json`, statsPath);
      log.info('studio job stats', {
        jobId,
        totalSec: stats.totalSec,
        out: totalTokens.out,
        calls: totalTokens.calls,
      });

      onProgress({ stage: STAGES.DONE, pct: 100 });
      return {
        videoUrl,
        durationSec: ed.durationSec,
        scenes: rec.scenes?.length || 0,
        screensVisited: 0,
        effects: { captions: ed.captions, highlights: 0, zooms: 0 },
        warnings: renderWarnings,
        stats,
        artifacts,
      };
    }

    // AGENTIC SHOOT (opt-in overlay, AGENTIC_SHOOT=1 or per-job flag). ONE live
    // observe→act→verify session self-plans the whole flow and films it — no
    // scout/screenplay/goal-loop. Kept as a self-contained branch that returns
    // BEFORE the frozen master pipeline below, so that pipeline is untouched. It
    // still runs inside this try, so the shared `finally` persists the job.log.
    if (shootMode === 'agentic') {
      onProgress({ stage: STAGES.SHOOTING, pct: 20 });
      const mf = await runPhase('shoot-agentic', () =>
        shootAgenticFilm({ brief: description ?? '', startUrl: url, jobPaths, colorScheme }),
      );
      log.info('agentic shot', {
        jobId,
        master: mf.master,
        durationSec: mf.masterDurationSec,
        scenes: mf.scenes?.length,
        stopReason: mf.stopReason,
      });
      if ((mf.masterDurationSec || 0) < 1.5) {
        const err: BlockerError = new Error(
          `The walkthrough could not be filmed — the agentic shoot produced only ${mf.masterDurationSec || 0}s (${mf.stopReason || 'stopped early'}). Re-check the flow and any credentials it depends on, then rerun.`,
        );
        err.blocker = {
          type: 'action_failed',
          reason: mf.stopReason || 'no watchable video',
          message: err.message,
        };
        throw err;
      }
      onProgress({ stage: STAGES.EDITING, pct: 70 });
      // AgenticManifest carries extra fields (stopReason, nullable screenLogical) but is
      // structurally a Manifest for the editor's purposes.
      const ed = await runPhase('edit', () => editFilm({ manifest: mf as Manifest, jobPaths }));
      log.info('agentic edited', {
        jobId,
        durationSec: ed.durationSec,
        captions: ed.captions,
        highlights: ed.highlights,
      });

      // Synthesize the two scout-era artifacts the editor's re-derive path expects by
      // name (takes.json is real footage; there's no scout bible / screenplay here).
      const bible = { brief: description, url, screens: [], agentic: true };
      const screenplay = {
        scenes: mf.scenes || [],
        colorScheme: colorScheme || null,
        agentic: true,
      };
      await fs.writeFile(
        path.join(jobPaths.dir, 'site-bible.json'),
        JSON.stringify(bible, null, 2),
      );
      await fs.writeFile(
        path.join(jobPaths.dir, 'screenplay.json'),
        JSON.stringify(screenplay, null, 2),
      );

      onProgress({ stage: STAGES.UPLOADING, pct: 86 });
      const storage = getStorage();
      const persist = async (name: string, srcPath: string) => {
        artifacts[name] = await storage.put(`${jobId}/${name}`, srcPath);
      };
      const videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, ed.out);
      await persist('master.mp4', path.join(jobPaths.dir, mf.master ?? 'master.mp4'));
      await persist('takes.json', path.join(jobPaths.dir, 'takes.json'));
      await persist('screenplay.json', path.join(jobPaths.dir, 'screenplay.json'));
      await persist('site-bible.json', path.join(jobPaths.dir, 'site-bible.json'));

      const totalTokens = getTokens();
      const stats = {
        jobId,
        totalSec: +((Date.now() - t0) / 1000).toFixed(1),
        phases,
        tokens: totalTokens,
        videoDurationSec: ed.durationSec,
        agentic: true,
      };
      const statsPath = path.join(jobPaths.dir, 'stats.json');
      await fs.writeFile(statsPath, JSON.stringify(stats, null, 2));
      artifacts['stats.json'] = await storage.put(`${jobId}/stats.json`, statsPath);
      log.info('agentic job stats', {
        jobId,
        totalSec: stats.totalSec,
        out: totalTokens.out,
        calls: totalTokens.calls,
      });

      onProgress({ stage: STAGES.DONE, pct: 100 });
      return {
        videoUrl,
        durationSec: ed.durationSec,
        scenes: mf.scenes?.length || 0,
        screensVisited: 0,
        effects: { captions: ed.captions, highlights: ed.highlights, zooms: ed.zooms },
        stats,
        artifacts,
      };
    }

    // 0. BRIEF — decide if this is an EXPLICIT shot-list brief. When it is, the
    // scout builds its route literally (no spurious clicks) and the screenplay
    // follows the beats verbatim (no injected hook/CTA). Vague/goal-only briefs
    // return { explicit:false } and the existing behavior runs unchanged.
    // If the planning co-pilot already produced a confirmed, ordered shot-list, use it
    // verbatim (literal mode) and skip the one-shot brief guesser entirely.
    const briefPlan =
      Array.isArray(beats) && beats.length
        ? { explicit: true, beats }
        : await planBrief({ brief: description }).catch(() => ({ explicit: false, beats: [] }));
    log.info('brief plan', {
      jobId,
      explicit: briefPlan.explicit,
      beats: briefPlan.beats.length,
      source: beats?.length ? 'copilot' : 'brief',
    });

    // 1. SCOUT — explore the live site, emit the grounded site bible. If this job came
    // from a planning co-pilot session that ALREADY scouted the page, REUSE that bible
    // (write it into this job dir) instead of scouting again — the planning scout is
    // identical work and re-running it costs minutes. Falls back to a fresh scout.
    onProgress({ stage: STAGES.SCOUTING, pct: 5 });
    let bible = null;
    if (planSessionId) {
      const pre = await getSessionBible(planSessionId).catch(() => null);
      if (pre?.screens?.length) {
        await fs.writeFile(
          path.join(jobPaths.dir, 'site-bible.json'),
          JSON.stringify(pre, null, 2),
        );
        bible = pre;
        phases.scout = { sec: 0, tokens: { in: 0, out: 0, calls: 0 }, reused: true };
        log.info('reused planning scout (skipped re-scout)', {
          jobId,
          planSessionId,
          screens: pre.screens.length,
        });
      }
    }
    if (!bible)
      bible = await runPhase('scout', () => scoutSite({ url, description, jobPaths, briefPlan }));
    log.info('scouted', {
      jobId,
      screens: bible.screens?.length,
      revised: bible.revised,
      reused: !!phases.scout?.reused,
    });

    // A theme the user chose in the co-pilot chat overrides whatever the scout
    // defaulted to (the scout ran on the ORIGINAL brief, which may not have named a
    // theme). Delivered by emulateMedia in the shoot via screenplay.colorScheme; we
    // also rewrite the on-disk bible so the persisted artifact stays truthful.
    if (colorScheme === 'dark' || colorScheme === 'light') {
      bible.colorScheme = colorScheme;
      await fs
        .writeFile(path.join(jobPaths.dir, 'site-bible.json'), JSON.stringify(bible, null, 2))
        .catch(() => {});
      log.info('color scheme from co-pilot', { jobId, colorScheme });
    }

    // GATE — if the scout hit a blocker (e.g. it looped because a brief step
    // points to something that isn't there), stop NOW and tell the user, instead
    // of spending minutes shooting a video off a confused route.
    if (bible.blockers?.length) {
      const b = bible.blockers[0];
      log.warn('pre-shoot gate: blocked', { jobId, type: b.type, step: b.step });
      const err: BlockerError = new Error(b.message);
      err.blocker = b;
      throw err;
    }

    // 2-4. SCREENPLAY → SHOOT → EDIT, wrapped in a bounded GOAL LOOP. After the cut,
    // a goal-level judge watches the WHOLE video against the brief; if it did NOT
    // accomplish the goal, it returns a CORRECTED shot-list and we replan + reshoot
    // ONCE. This is the closed loop: hold the goal, look at the result, redo if wrong.
    // TWO corrective rounds, not one: each derail yields NEW ground truth (job 244:
    // round 0 exposed a wrong target name, round 1 exposed a wrong submit method —
    // two independent plan errors can't converge in a single replan). Bounded and
    // cheap relative to shipping a failure: a round only reruns screenplay+shoot+edit.
    const MAX_GOAL_ROUNDS = config.goalReview === false ? 0 : (config.goalRounds ?? 2);
    // A required (verify) action the shoot could not perform even after its recovery
    // ladder is brief-defeating GROUND TRUTH (not a model opinion): the shoot stopped
    // filming at that point. It is enforced on EVERY round — the judge gets one chance
    // to replan around it; if the corrective round still can't perform it, fail with
    // the truth instead of shipping a film missing its pivotal beat.
    // Accepts real shoot misses (UnfilledMiss) or a synthetic {scene:'?'} render-failure fallback.
    type Miss = Omit<UnfilledMiss, 'scene'> & { scene: number | string };
    const missBlocker = (unfilled: Miss[]) => {
      const u = unfilled[0];
      const what = unfilled
        .map((m) => `scene ${m.scene}: ${m.op}${m.target ? ` "${m.target}"` : ''} — ${m.reason}`)
        .join('; ');
      const err: BlockerError = new Error(
        `The walkthrough could not complete a required step (${what}). Filming stopped there so a broken video would not be produced. Re-check the step (and any credentials it depends on), then rerun.`,
      );
      err.blocker = {
        type: 'action_failed',
        step: u.scene,
        target: u.target,
        reason: u.reason,
        message: err.message,
      };
      return err;
    };
    // BEST-RENDER PRESERVATION. Rounds share the same on-disk paths and overwrite each
    // other, so a COMPLETE round's artifacts are snapshotted the moment it lands; if a
    // later corrective round derails (and can leave a corrupt/zero-length master that
    // crashes the edit — job 90), we restore the snapshot and ship it instead of failing
    // the whole job. The goal loop is thus MONOTONIC: it only ever improves on or keeps
    // the best watchable film, never regresses to a hard error when one already exists.
    const bestDir = path.join(jobPaths.dir, 'best');
    const snapshotBest = async (mf: Manifest, ed: EditResult) => {
      await fs.mkdir(bestDir, { recursive: true });
      const copies = [
        [ed.out, path.join(bestDir, 'walkthrough.mp4')],
        [path.join(jobPaths.dir, mf.master ?? 'master.mp4'), path.join(bestDir, 'master.mp4')],
        [path.join(jobPaths.dir, 'takes.json'), path.join(bestDir, 'takes.json')],
        [path.join(jobPaths.dir, 'screenplay.json'), path.join(bestDir, 'screenplay.json')],
      ];
      for (const [src, dst] of copies) await fs.copyFile(src, dst).catch(() => {});
    };
    // A completed round's artifacts: a Screenplay, its Manifest, the EditResult, and the round index.
    type Best = { screenplay: Screenplay; manifest: Manifest; edit: EditResult; round: number };
    const restoreBest = async (b: Best) => {
      // put the snapshot back into the canonical paths persist reads
      await fs.copyFile(path.join(bestDir, 'walkthrough.mp4'), b.edit.out).catch(() => {});
      await fs
        .copyFile(
          path.join(bestDir, 'master.mp4'),
          path.join(jobPaths.dir, b.manifest.master ?? 'master.mp4'),
        )
        .catch(() => {});
      await fs
        .copyFile(path.join(bestDir, 'takes.json'), path.join(jobPaths.dir, 'takes.json'))
        .catch(() => {});
      await fs
        .copyFile(path.join(bestDir, 'screenplay.json'), path.join(jobPaths.dir, 'screenplay.json'))
        .catch(() => {});
    };

    // The ORIGINAL brief's explicitness — corrected plans are also marked
    // explicit:true, but only user-explicit briefs opt out of improve rounds.
    const userExplicit = !!briefPlan?.explicit;
    let currentPlan = briefPlan;
    let screenplay: Screenplay | undefined,
      manifest: Manifest | undefined,
      edit: EditResult | null = null;
    let best: Best | null = null; // best COMPLETE render so far
    for (let gr = 0; ; gr++) {
      const tag = gr ? `#${gr + 1}` : '';
      // 2. SCREENPLAY — turn the bible + (corrected) beats into an executable shot list.
      onProgress({ stage: STAGES.SCREENWRITING, pct: 30 });
      const sp = await runPhase(`screenplay${tag}`, () =>
        writeScreenplay({ bible, jobPaths, briefPlan: currentPlan }),
      );
      log.info('wrote screenplay', { jobId, scenes: sp.scenes?.length, round: gr });

      // 3. SHOOT — film the real browser as one continuous take (backend by platform).
      onProgress({ stage: STAGES.SHOOTING, pct: 50 });
      const mf = await runPhase(`shoot${tag}`, () =>
        shootFilm({ screenplay: sp, bible, jobPaths }),
      );
      const unfilled = mf.unfilled || [];
      log.info('shot film', {
        jobId,
        master: mf.master,
        durationSec: mf.masterDurationSec,
        round: gr,
        unfilled: unfilled.length,
      });
      if (unfilled.length)
        log.warn('shoot derailed — required actions not performed', { jobId, round: gr, unfilled });

      // 4. EDIT — crop/trim + CSS overlays. A derailed round can leave a too-short or
      // corrupt master ("moov atom not found") that crashes the edit; only edit a master
      // long enough to be a real film, and never let an edit failure kill the job.
      let ed = null;
      if ((mf.masterDurationSec || 0) >= 1.5) {
        onProgress({ stage: STAGES.EDITING, pct: 80 });
        try {
          ed = await runPhase(`edit${tag}`, () => editFilm({ manifest: mf, jobPaths }));
          log.info('edited film', {
            jobId,
            durationSec: ed.durationSec,
            captions: ed.captions,
            highlights: ed.highlights,
            zooms: ed.zooms,
            round: gr,
          });
        } catch (e) {
          log.warn('edit failed this round — keeping best prior render', {
            jobId,
            round: gr,
            err: (e instanceof Error ? e.message : String(e)).split('\n')[0],
          });
        }
      } else {
        log.warn('master too short to edit (derailed early) — skipping edit this round', {
          jobId,
          round: gr,
          dur: mf.masterDurationSec,
        });
      }

      const complete = unfilled.length === 0 && ed && ed.durationSec > 1;
      if (complete && ed) {
        best = { screenplay: sp, manifest: mf, edit: ed, round: gr };
        await snapshotBest(mf, ed);
      }
      // Working set points at the best-so-far (for the persist/review that follow the loop);
      // if nothing complete has landed yet, hold whatever partial render this round produced.
      if (best) {
        screenplay = best.screenplay;
        manifest = best.manifest;
        edit = best.edit;
      } else {
        screenplay = sp;
        manifest = mf;
        edit = ed;
      }

      if (gr >= MAX_GOAL_ROUNDS) {
        if (!best && !edit)
          throw missBlocker(
            unfilled.length
              ? unfilled
              : [{ scene: '?', op: 'render', reason: 'no watchable video was produced' }],
          );
        break; // ship the best complete render (or the only partial we have)
      }
      if (!complete) {
        // This round regressed (derail / no render). If an earlier round already produced
        // a complete film, don't burn more rounds risking further breakage — ship it.
        if (best) {
          log.warn('corrective round regressed — shipping best prior render', {
            jobId,
            round: gr,
            bestRound: best.round,
          });
          break;
        }
        // No good render yet — ask the judge for a corrective plan around the failure.
        onProgress({ stage: STAGES.REVIEWING, pct: 84 });
        const assess = await runPhase(`goalcheck${tag}`, () =>
          assessGoal({
            jobId,
            goal: bible.brief || description || '',
            jobPaths,
            manifest: mf,
            screenplay: sp,
            videoPath: ed?.out,
            misses: unfilled,
            explicit: userExplicit,
          }),
        );
        if (!assess.correctedBeats?.length)
          throw missBlocker(
            unfilled.length
              ? unfilled
              : [
                  {
                    scene: '?',
                    op: 'render',
                    reason: 'no watchable video and no corrective plan offered',
                  },
                ],
          );
        currentPlan = { explicit: true, beats: assess.correctedBeats };
        log.warn('round incomplete — replanning', {
          jobId,
          unfilled: unfilled.length,
          correctedBeats: assess.correctedBeats.length,
        });
      } else {
        // A COMPLETE film from an EXPLICIT brief — the user dictated the steps and
        // the shoot's deterministic verifier confirmed every one was performed.
        // Ship it: an improve round here means the judge inventing goals the user
        // never asked for (job 7: brief said "scroll down, scroll up" and the judge
        // spent two rounds typing into the page's own demo form because the hero
        // animation made it look unfinished).
        if (userExplicit) {
          log.info('explicit brief complete — shipping without improve rounds', {
            jobId,
            round: gr,
          });
          break;
        }
        // A COMPLETE film — judge whether it actually accomplishes the goal; iterate only to improve it.
        onProgress({ stage: STAGES.REVIEWING, pct: 84 });
        const assess = await runPhase(`goalcheck${tag}`, () =>
          assessGoal({
            jobId,
            goal: bible.brief || description || '',
            jobPaths,
            manifest: mf,
            screenplay: sp,
            videoPath: ed?.out,
            misses: [],
          }),
        );
        if (assess.met || !assess.correctedBeats?.length) break; // met, or no better plan → ship this
        currentPlan = { explicit: true, beats: assess.correctedBeats };
        log.warn('goal not met — replanning to improve', {
          jobId,
          reason: (assess.reason || '').slice(0, 140),
          correctedBeats: assess.correctedBeats.length,
        });
      }
    }
    // Restore the best complete render into the canonical paths, in case a later round
    // overwrote them, so persist + review operate on the film we're actually shipping.
    if (best && best.round !== undefined) await restoreBest(best);
    // The loop only breaks after guaranteeing a watchable render exists (the
    // MAX_GOAL_ROUNDS guard throws when neither a best nor a current edit exists).
    // Assert it so the type checker can treat these as present through persist/review.
    if (!edit || !manifest || !screenplay)
      throw missBlocker([{ scene: '?', op: 'render', reason: 'no watchable video was produced' }]);

    // 5. PERSIST — ship the finished video AND the editable artifacts, so the
    // video can be re-derived/edited later WITHOUT re-running earlier stages:
    //   • master.mp4 + takes.json = the raw footage + edit-decision list →
    //     instant edit-stage re-renders (captions/effects/trim/music).
    //   • screenplay.json + site-bible.json = enough to re-shoot (shot-list edits).
    // (See the video-editing design.) These outlive the job dir we clean below.
    // This MUST happen before the review round: reshoot/reedit read these artifacts
    // back from storage by jobId.
    onProgress({ stage: STAGES.UPLOADING, pct: 86 });
    const storage = getStorage();
    const persist = async (name: string, srcPath: string) => {
      artifacts[name] = await storage.put(`${jobId}/${name}`, srcPath);
    };
    let videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, edit.out);
    await persist('master.mp4', path.join(jobPaths.dir, manifest.master ?? 'master.mp4'));
    await persist('takes.json', path.join(jobPaths.dir, 'takes.json'));
    await persist('screenplay.json', path.join(jobPaths.dir, 'screenplay.json'));
    await persist('site-bible.json', path.join(jobPaths.dir, 'site-bible.json'));

    // 5b. REVIEW — ONE post-edit round: sample a frame per scene, judge against
    // intent + brief, and apply at most one round of caption/reframe fixes via the
    // existing reshoot/reedit machinery. Those calls re-render and version the
    // artifacts in storage themselves (versions.json keeps the original as v1 and
    // the review render as the newer current copy), so we just re-point videoUrl at
    // the latest current render afterward. Non-fatal: the video already rendered, so
    // review never fails the job.
    if (config.reviewVideo !== false) {
      onProgress({ stage: STAGES.REVIEWING, pct: 90 });
      const review = await runPhase('review', () =>
        reviewFilm({ jobId, jobPaths, bible, screenplay, manifest }),
      ).catch((e) => {
        log.warn('review phase failed (non-fatal)', { err: e.message?.split('\n')[0] });
        return null;
      });
      if (review?.videoUrl) {
        // reshoot/reedit re-rendered + versioned the artifacts and returned the new
        // current render's public URL; surface it as the job's video.
        videoUrl = review.videoUrl;
        log.info('review applied fixes', {
          jobId,
          reframe: review.applied?.reframeOps?.length || 0,
          captions: review.applied?.reeditOps?.length || 0,
        });
      }
    }
    onProgress({ stage: STAGES.UPLOADING, pct: 92 });

    // Re-sync the editable artifacts into the LOCAL job dir for debugging. The review
    // round runs reshoot/reedit, which call makeJobDir(jobId) — that WIPES and recreates
    // this same dir, leaving only takes.json behind. Without this, site-bible.json and
    // screenplay.json vanish locally (they're always safe in storage). Only when we keep
    // dirs around; otherwise the dir is deleted in `finally` anyway.
    if (process.env.KEEP_JOB_DIRS === '1') {
      for (const name of ['site-bible.json', 'screenplay.json', 'takes.json']) {
        try {
          if (await storage.exists(`${jobId}/${name}`)) {
            await fs.writeFile(
              path.join(jobPaths.dir, name),
              await storage.getText(`${jobId}/${name}`),
            );
          }
        } catch {
          /* best effort — local debug copy only */
        }
      }
    }

    // STATS — per-phase wall-clock + Claude token usage, and the totals.
    const totalTokens = getTokens();
    const stats = {
      jobId,
      totalSec: +((Date.now() - t0) / 1000).toFixed(1),
      phases, // { scout|screenplay|shoot|edit: { sec, tokens:{input,output,cacheRead,cacheCreate,calls,total} } }
      tokens: totalTokens, // { input, output, cacheRead, cacheCreate, calls, total }
      videoDurationSec: edit.durationSec,
    };
    const statsPath = path.join(jobPaths.dir, 'stats.json');
    await fs.writeFile(statsPath, JSON.stringify(stats, null, 2));
    artifacts['stats.json'] = await storage.put(`${jobId}/stats.json`, statsPath);
    log.info('job stats', {
      jobId,
      totalSec: stats.totalSec,
      in: totalTokens.in,
      out: totalTokens.out,
      calls: totalTokens.calls,
      phases: Object.fromEntries(
        Object.entries(phases).map(([k, v]) => [
          k,
          `${v.sec}s in:${v.tokens.in} out:${v.tokens.out}`,
        ]),
      ),
    });

    onProgress({ stage: STAGES.DONE, pct: 100 });
    return {
      videoUrl,
      durationSec: edit.durationSec,
      scenes: screenplay.scenes?.length || 0,
      screensVisited: bible.screens?.length || 0,
      effects: { captions: edit.captions, highlights: edit.highlights, zooms: edit.zooms },
      stats,
      artifacts, // { 'master.mp4', 'takes.json', 'screenplay.json', 'site-bible.json', 'stats.json' } → URLs
    };
  } finally {
    // Persist the job log on EVERY exit path — success, blocker, or crash. A failed
    // job's log is the most valuable one (it says exactly which gate fired and why).
    // Appended as a dated "walkthrough" section (a BullMQ retry keeps the earlier
    // attempt's section; later edit/reshoot/direct ops append their own sections).
    detachLog();
    const logUrl = await appendJobLog(jobId, 'walkthrough', logLines);
    // Same `artifacts` reference the success return carries — the URL is visible
    // to the caller even though this runs in `finally`.
    if (logUrl) artifacts['job.log'] = logUrl;
    if (process.env.KEEP_JOB_DIRS === '1') {
      // local debug copy alongside the other artifacts
      try {
        await fs.mkdir(jobPaths.dir, { recursive: true }); // review's reshoot may have wiped it
        await fs.writeFile(path.join(jobPaths.dir, 'job.log'), logLines.join('\n') + '\n');
      } catch {
        /* best effort */
      }
    }
    // Keep nothing heavy around. (Set KEEP_JOB_DIRS=1 to keep dirs while debugging.)
    if (process.env.KEEP_JOB_DIRS !== '1') await cleanupJobDir(jobId);
  }
}
