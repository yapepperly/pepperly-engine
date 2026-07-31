// STUDIO SHOOT — final-render verification. The one systemic gap the scripted
// pipeline had: nothing ever LOOKED at the rendered MP4, so defects that are
// obvious in a single glance shipped — pixelation rectangles floating over
// unrelated pages, captions in the wrong language, an error banner parked over
// the whole take, a blank white frame held for seconds.
//
// This pass samples a handful of frames from the FINAL video and asks the
// review model for clear defects only. It returns warnings for the job result;
// it never fails the job (any error → empty list). One vision call per job.
import path from 'path';
import fs from 'fs/promises';
import { execFile } from 'child_process';
import { callTool, imageBlock } from '../claude.js';
import type { PromptContentBlock } from '../claude.js';
import { config } from '../../config.js';
import { logger } from '../../logger.js';

const log = logger('verify-studio');
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

const probeDuration = (file: string): Promise<number> =>
  new Promise((r) =>
    execFile(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      (e, o) => r(e ? 0 : parseFloat(o) || 0),
    ),
  );

const extractFrame = (file: string, t: number, outPath: string): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(
      FFMPEG,
      [
        '-ss',
        t.toFixed(2),
        '-i',
        file,
        '-frames:v',
        '1',
        '-vf',
        'scale=640:-2',
        '-q:v',
        '5',
        '-y',
        outPath,
      ],
      (err) => (err ? reject(new Error(`frame @${t.toFixed(1)}s failed`)) : resolve()),
    );
  });

const VERIFY_SYSTEM = `You are checking frames sampled from a RENDERED product-walkthrough video for
render defects. Report only CLEAR, viewer-visible problems — an empty list is the
normal outcome. Look for exactly these defect classes:
- a pixelated/blurred rectangle floating over content that is NOT a sensitive form
  field (e.g. a blur bar sitting over a list or menu on a page after login)
- caption text in a different language than the BRIEF's language
- an error banner / toast / modal parked over the page that the flow never dismissed
- a blank or half-loaded page held as a long beat (spinner-only frames are fine
  if brief)
Each issue: one sentence naming the frame timestamp and the defect. Do NOT comment
on design, content choices, or the product itself.`;

const VERIFY_TOOL = {
  name: 'report_render_check',
  description: 'Report render defects visible in the sampled frames.',
  input_schema: {
    type: 'object',
    properties: {
      issues: {
        type: 'array',
        items: { type: 'string' },
        description: 'one short sentence per defect ("@12s: …"); empty when clean',
      },
    },
    required: ['issues'],
  },
};

export interface StudioVerifyArgs {
  videoPath: string;
  brief: string;
  /** Where to drop the sampled frames (kept as a job artifact for debugging). */
  workDir: string;
}

// Sample up to 6 frames spread over the final render → one vision call → warnings.
export async function verifyStudio({
  videoPath,
  brief,
  workDir,
}: StudioVerifyArgs): Promise<string[]> {
  try {
    const dur = await probeDuration(videoPath);
    if (!dur || dur < 2) return [];
    const n = Math.min(6, Math.max(3, Math.round(dur / 15)));
    // first beat (login/landing — where stray blur shows), evenly through, last beat
    const times = [
      0.8,
      ...Array.from({ length: n - 2 }, (_, i) => ((i + 1) * dur) / (n - 1)),
      dur - 0.8,
    ].map((t) => Math.min(Math.max(0.2, t), dur - 0.2));
    const frameDir = path.join(workDir, 'verify-frames');
    await fs.mkdir(frameDir, { recursive: true });
    const content: PromptContentBlock[] = [
      {
        type: 'text',
        text: `BRIEF (the request this video fulfils — note its language):\n${brief || '(none)'}\n\n${times.length} frames follow, labeled with their timestamps.`,
      },
    ];
    for (const t of times) {
      const f = path.join(frameDir, `f${t.toFixed(1)}.jpg`);
      try {
        await extractFrame(videoPath, t, f);
        content.push({ type: 'text', text: `frame @${t.toFixed(1)}s:` }, await imageBlock(f));
      } catch {
        /* skip this frame */
      }
    }
    if (content.length < 3) return []; // no frames extracted — nothing to judge
    const r = await callTool<{ issues?: unknown }>({
      model: config.reviewModel,
      system: VERIFY_SYSTEM,
      content,
      tool: VERIFY_TOOL,
      maxTurns: 4,
    });
    const issues = (Array.isArray(r?.issues) ? r.issues : [])
      .filter((s): s is string => typeof s === 'string' && !!s.trim())
      .map((s) => s.trim().slice(0, 300))
      .slice(0, 10);
    log.info('verify complete', { frames: times.length, issues: issues.length });
    return issues;
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    log.warn('verify skipped', { err: err.message?.split('\n')[0] });
    return [];
  }
}
