// IMPORT — ingest a user's own screen recording as the MASTER, bypassing
// scout/screenplay/shoot entirely. Everything downstream (edit + the studio
// editor) only needs a master.mp4 + a takes.json manifest, so an imported video
// becomes a first-class reel: we transcode it, ask a vision pass to segment it
// into captioned chapters, write the manifest, and render the first cut. The user
// then refines captions/zoom/highlight/blur/speed in the studio like any reel.
import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { makeJobDir, cleanupJobDir } from './paths.js';
import { editFilm } from './edit.js';
import { callTool, imageBlock } from './claude.js';
import type { PromptContentBlock } from './claude.js';
import { getStorage } from '../storage/index.js';
import { config } from '../config.js';
import { STAGES } from '../queue.js';
import { logger } from '../logger.js';
import type { JobProgress, Manifest, Take, Effect } from '../types.js';

const log = logger('import');
const pexec = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

// Mismatch note: src/pipeline/paths.ts is not yet typed (still implicit `any`
// params/return) — this is the shape makeJobDir()'s return is actually used as
// here (paths.ts:12-29).
interface JobPaths {
  dir: string;
  targetsPath: string;
  publicDir: string;
  outDir: string;
  reviewDir: string;
}

interface ProbeResult {
  w: number;
  h: number;
  dur: number;
}

/** Loose ffprobe -show_entries stream=width,height:format=duration -of json shape. */
interface FfprobeJson {
  streams?: Array<{ width?: number; height?: number }>;
  format?: { duration?: string };
}

interface SampledFrame {
  atSec: number;
  png: string;
}

interface Chapter {
  startSec: number;
  caption: string;
}

interface NarrateResult {
  title: string;
  scenes: Chapter[];
}

async function probe(file: string): Promise<ProbeResult> {
  const { stdout } = await pexec('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height:format=duration',
    '-of',
    'json',
    file,
  ]);
  const j = JSON.parse(stdout) as FfprobeJson;
  const st = j.streams?.[0] || {};
  return {
    w: +(st.width ?? 0) || 0,
    h: +(st.height ?? 0) || 0,
    dur: +(j.format?.duration ?? 0) || 0,
  };
}

// Sample N evenly-spaced frames as small JPEGs for the vision pass.
async function sampleFrames(
  master: string,
  dir: string,
  dur: number,
  n = 10,
): Promise<SampledFrame[]> {
  await fs.mkdir(dir, { recursive: true });
  const out: SampledFrame[] = [];
  for (let i = 0; i < n; i++) {
    const t = +((i + 0.5) * (dur / n)).toFixed(2);
    const p = path.join(dir, `f${String(i).padStart(2, '0')}.jpg`);
    try {
      await pexec(FFMPEG, [
        '-y',
        '-ss',
        String(t),
        '-i',
        master,
        '-frames:v',
        '1',
        '-vf',
        'scale=768:-2',
        '-q:v',
        '4',
        p,
      ]);
      out.push({ atSec: t, png: p });
    } catch {
      /* skip a bad sample */
    }
  }
  return out;
}

const NARRATE_TOOL = {
  name: 'emit_narration',
  description: 'Segment the recording into captioned chapters.',
  input_schema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'A short, punchy title for the walkthrough (<= 60 chars).',
      },
      scenes: {
        type: 'array',
        description: 'Ordered chapters covering the recording start→end.',
        items: {
          type: 'object',
          properties: {
            startSec: {
              type: 'number',
              description: 'When this chapter begins, in seconds from the start of the video.',
            },
            caption: {
              type: 'string',
              description: 'A concise on-screen caption for this chapter (<= 42 chars).',
            },
          },
          required: ['startSec', 'caption'],
        },
      },
    },
    required: ['title', 'scenes'],
  },
};

// Ask the model to read the sampled frames (each tagged with its timestamp) and
// return a title + chapter boundaries with captions. Falls back to a single
// untitled scene if the vision call fails — the import must always produce a reel.
async function narrate(frames: SampledFrame[], dur: number): Promise<NarrateResult> {
  if (!frames.length) return { title: '', scenes: [{ startSec: 0, caption: '' }] };
  const content: PromptContentBlock[] = [
    {
      type: 'text',
      text: `These are ${frames.length} frames sampled from a ${dur.toFixed(1)}s screen recording of a product/app, in order. Each frame is labelled with its timestamp (seconds from the start).

Segment the recording into 3–6 CHAPTERS that tell the walkthrough's story (e.g. "open the dashboard", "create a project", "see the result"). For each chapter give:
  • startSec — when it begins (a real timestamp from the video; the first chapter starts at 0)
  • caption — a concise, benefit-led on-screen caption (<= 42 chars, no trailing period)

Also give a short punchy title. Base everything ONLY on what's visible in the frames; don't invent features. Return chapters in time order.`,
    },
  ];
  for (const f of frames) {
    content.push({ type: 'text', text: `Frame at ${f.atSec}s:` });
    content.push(await imageBlock(f.png));
  }
  try {
    // claude.js's callTool() is not yet typed — cast its result to the shape
    // NARRATE_TOOL's input_schema actually requires (claude.ts:61).
    const r = (await callTool({
      model: config.authorModel,
      system: 'You are a product-demo editor writing chapter captions for a screen recording.',
      content,
      tool: NARRATE_TOOL,
    })) as { title?: string; scenes?: Chapter[] };
    const scenes = Array.isArray(r?.scenes)
      ? r.scenes.filter((s) => Number.isFinite(s.startSec))
      : [];
    return {
      title: r?.title || '',
      scenes: scenes.length ? scenes : [{ startSec: 0, caption: '' }],
    };
  } catch (e) {
    log.warn('narration failed — single scene', {
      err: e instanceof Error ? e.message.split('\n')[0] : String(e),
    });
    return { title: '', scenes: [{ startSec: 0, caption: '' }] };
  }
}

// Turn the vision chapters into a manifest: one scene per chapter, contiguous over
// [0, dur], each carrying a caption effect timed to its start.
function buildScenes(chapters: Chapter[], dur: number): Take[] {
  const sorted = [...chapters].sort((a, b) => a.startSec - b.startSec);
  sorted[0].startSec = 0; // always cover the head
  return sorted.map((c, i) => {
    const startSec = Math.max(0, Math.min(c.startSec, dur));
    const endSec =
      i < sorted.length - 1 ? Math.max(startSec + 0.5, Math.min(sorted[i + 1].startSec, dur)) : dur;
    const len = endSec - startSec;
    const effects: Effect[] = c.caption
      ? [
          {
            fx: 'caption',
            text: c.caption.slice(0, 60),
            pos: 'bottom',
            atSec: 0.3,
            holdSec: +Math.min(3, Math.max(1.2, len - 0.5)).toFixed(2),
          },
        ]
      : [];
    return {
      scene: i + 1,
      act: i === 0 ? 'hook' : i === sorted.length - 1 ? 'cta' : 'show',
      startSec: +startSec.toFixed(2),
      endSec: +endSec.toFixed(2),
      intent: c.caption || 'recording',
      effects,
    };
  });
}

interface ImportJobParams {
  /** BullMQ job.id — string | undefined per bullmq's Job type (worker/index.ts). */
  jobId: string | undefined;
  uploadKey: string;
  title?: string;
  /**
   * Auto-caption the recording with a vision pass. Defaults to true (the nice
   * head-start). Set false for the pure "record + write my own captions" path,
   * which then makes NO model call — the guarantee behind unlimited
   * self-recording costing $0 of AI.
   */
  aiCaptions?: boolean;
}

interface ImportResult {
  videoUrl: string;
  durationSec: number;
  scenes: number;
  source: 'import';
  effects: { captions: number; highlights: number; zooms: number };
}

/** edit.js is not yet typed — this is the shape editFilm() actually returns (edit.ts:253). */
interface EditFilmResult {
  out: string;
  durationSec: number;
  scenes: number;
  captions: number;
  highlights: number;
  zooms: number;
}

// jobId is the BullMQ id; uploadKey points at the raw upload in storage.
export async function importJob(
  { jobId, uploadKey, title, aiCaptions = true }: ImportJobParams,
  onProgress: (p: JobProgress) => void = () => {},
): Promise<ImportResult> {
  const storage = getStorage();
  const jobPaths: JobPaths = await makeJobDir(`${jobId}`);
  try {
    // 1. TRANSCODE the raw upload (webm/mov/…) to a clean H.264 master — silent
    //    (audio dropped per the current pipeline), even dims, faststart, CFR 30.
    onProgress({ stage: STAGES.TRANSCODING, pct: 15 });
    const raw = path.join(jobPaths.dir, 'upload');
    await storage.fetch(uploadKey, raw);
    const master = path.join(jobPaths.dir, 'master.mp4');
    await pexec(
      FFMPEG,
      [
        '-y',
        '-i',
        raw,
        '-an',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-r',
        '30',
        '-vsync',
        'cfr',
        '-vf',
        'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-movflags',
        '+faststart',
        master,
      ],
      { maxBuffer: 1 << 27 },
    );
    const { w, h, dur } = await probe(master);
    if (!(dur > 0) || !w || !h) throw new Error('imported video has no usable video stream');
    log.info('transcoded import', { jobId, w, h, dur: +dur.toFixed(2) });

    // 2. NARRATE — sample frames, ask a vision pass for chapters + captions.
    //    Skipped entirely on the pure self-recording path (aiCaptions=false):
    //    no frame sampling, no model call — a single blank chapter the user
    //    captions by hand in the studio. This is what keeps unlimited
    //    self-recording at $0 of AI.
    onProgress({ stage: STAGES.ANALYZING, pct: 45 });
    let aiTitle = '';
    let chapters: Chapter[];
    if (aiCaptions) {
      const frames = await sampleFrames(master, path.join(jobPaths.dir, 'frames'), dur, 10);
      const narrated = await narrate(frames, dur);
      aiTitle = narrated.title;
      chapters = narrated.scenes;
    } else {
      log.info('import: AI captions skipped (pure self-recording)', { jobId });
      chapters = [{ startSec: 0, caption: '' }];
    }

    // 3. MANIFEST — a tab capture IS the content frame, so no chrome crop and no
    //    scrollbar trim (scrollbarW:0). dsf=1 since screenLogical == video dims.
    const manifest: Manifest = {
      startUrl: '(imported recording)',
      title: title || aiTitle || 'Imported recording',
      viewport: { w, h },
      fps: 30,
      stage: {
        contentBox: { left: 0, top: 0, innerW: w, innerH: h },
        screenLogical: { w, h },
        scrollbarW: 0,
      },
      master: 'master.mp4',
      masterDurationSec: +dur.toFixed(2),
      leadInSec: 0,
      tailSec: 0,
      scenes: buildScenes(chapters, dur),
      source: 'import',
    };
    await fs.writeFile(path.join(jobPaths.dir, 'takes.json'), JSON.stringify(manifest, null, 2));

    // 4. RENDER the first cut + PERSIST artifacts (same shape as a shot reel, so the
    //    dashboard + editor + reedit all treat it identically).
    onProgress({ stage: STAGES.EDITING, pct: 70 });
    const edit = (await editFilm({ manifest, jobPaths })) as EditFilmResult;

    onProgress({ stage: STAGES.UPLOADING, pct: 92 });
    const videoUrl = await storage.put(`${jobId}/walkthrough.mp4`, edit.out);
    await storage.put(`${jobId}/master.mp4`, master);
    await storage.put(`${jobId}/takes.json`, path.join(jobPaths.dir, 'takes.json'));
    await storage.delete?.(uploadKey).catch?.(() => {}); // best-effort temp cleanup

    onProgress({ stage: STAGES.DONE, pct: 100 });
    return {
      videoUrl,
      durationSec: edit.durationSec,
      scenes: manifest.scenes.length,
      source: 'import',
      effects: { captions: edit.captions, highlights: edit.highlights, zooms: edit.zooms },
    };
  } finally {
    if (process.env.KEEP_JOB_DIRS !== '1') await cleanupJobDir(`${jobId}`);
  }
}
