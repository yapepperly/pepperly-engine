// Renders modern, site-matching overlays (captions + highlight halos) as
// full-frame transparent PNGs via headless Chromium + CSS. This gives real
// design control — rounded corners, soft brand glow, proper typography, drop
// shadows — which ffmpeg's drawbox/drawtext primitives cannot. Each PNG is laid
// out on a full OUTW×OUTH transparent canvas, so the edit composites it at 0,0
// with a simple overlay + enable window.
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import path from 'path';
import fs from 'fs/promises';
import { logger } from '../logger.js';
import { installNameShim } from './nameShim.js';
import type { makeJobDir } from './paths.js';
import type {
  Take,
  CaptionFont,
  CaptionPos,
  EffectIntensity,
  HighlightLine,
  HighlightShape,
} from '../types.js';

const log = logger('overlays');
const BRAND = '#FF5B35'; // Pepperly accent orange
const esc = (s?: string): string =>
  (s || '').replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string,
  );

/** Working dir shape handed out by makeJobDir (paths.ts) — inferred, not re-declared. */
type JobPaths = Awaited<ReturnType<typeof makeJobDir>>;

/** A pixel box [x, y, w, h] in the OUTW×OUTH output frame (already scaled from boxFrac). */
type OutBox = [number, number, number, number];

/** Overlay spec for a caption PNG (renderOverlays intermediate — pre-render). */
interface CaptionSpec {
  kind: 'caption';
  layer: 'caption';
  text: string;
  pos: CaptionPos;
  posFrac?: [number, number];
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
  at: number;
  end: number;
}
/** Overlay spec for a highlight-ring PNG. */
interface HighlightSpec {
  kind: 'highlight';
  layer: 'highlight';
  box: OutBox;
  intensity: EffectIntensity;
  color?: string;
  lineStyle?: HighlightLine;
  shape?: HighlightShape;
  at: number;
  end: number;
}
/** Overlay spec for a dim-spotlight scrim PNG (composited under its highlight ring). */
interface ScrimSpec {
  kind: 'scrim';
  layer: 'highlight';
  box: OutBox;
  shape?: HighlightShape;
  at: number;
  end: number;
}
type OverlaySpec = CaptionSpec | HighlightSpec | ScrimSpec;

/** One rendered overlay PNG + its output-second window + compositing layer (edit.js consumes these). */
export interface OverlayItem {
  png: string;
  at: number;
  end: number;
  layer: 'caption' | 'highlight';
}

// A clean modern sans, matching the site's UI register. On macOS this resolves
// to SF Pro; in the Linux container it falls back to the installed sans.
const SANS = `'Inter','SF Pro Display',system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif`;

// Caption font choices (must resolve in headless Chromium too — web-safe families).
const FONTS: Record<CaptionFont, string> = {
  sans: SANS,
  serif: `Georgia,'Times New Roman',Times,serif`,
  mono: `ui-monospace,'SF Mono',Menlo,Consolas,monospace`,
  heavy: `'Arial Black','Helvetica Neue',Impact,sans-serif`,
};
const hexToRgba = (hex: string | undefined, a: number): string => {
  let h = String(hex || '#161210').replace('#', '');
  if (h.length === 3)
    h = h
      .split('')
      .map((c) => c + c)
      .join('');
  const n = parseInt(h, 16);
  if (Number.isNaN(n)) return `rgba(22,18,16,${a})`;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

function pageShell(OUTW: number, OUTH: number, body: string): string {
  return `<!doctype html><html><head><meta charset="utf8"><style>
    *{margin:0;padding:0;box-sizing:border-box}
    html,body{width:${OUTW}px;height:${OUTH}px;background:transparent;overflow:hidden}
  </style></head><body>${body}</body></html>`;
}

// A frosted dark "lower-third" pill with a brand accent dot — legible on any
// frame, soft-rounded to match the site's card language.
function captionHTML(sp: CaptionSpec, OUTW: number, OUTH: number): string {
  const fs = Math.round((OUTH / 26) * (sp.scale || 1));
  // free placement (posFrac = center point) overrides the top/bottom band
  const outer = Array.isArray(sp.posFrac)
    ? `position:absolute;left:${(sp.posFrac[0] * 100).toFixed(2)}%;top:${(sp.posFrac[1] * 100).toFixed(2)}%;transform:translate(-50%,-50%);display:flex;justify-content:center`
    : `position:absolute;left:0;right:0;${sp.pos === 'top' ? 'top:6%' : 'bottom:7.5%'};display:flex;justify-content:center`;
  // style (defaults reproduce the original look exactly when unset)
  const color = sp.color || '#fff';
  const font = (sp.font && FONTS[sp.font]) || SANS;
  const weight = sp.bold === false ? 400 : sp.bold === true ? 800 : 600;
  const alpha = sp.bgAlpha == null ? 0.82 : sp.bgAlpha;
  const hasBg = alpha > 0.02;
  const pill = hasBg
    ? `display:flex;align-items:center;gap:${Math.round(fs * 0.5)}px;
       background:${hexToRgba(sp.bg || '#161210', alpha)};border:1px solid rgba(255,255,255,0.10);
       border-radius:${Math.round(fs * 0.9)}px;padding:${Math.round(fs * 0.62)}px ${Math.round(fs * 1.15)}px;
       box-shadow:0 20px 55px rgba(0,0,0,0.32),0 2px 8px rgba(0,0,0,0.25)`
    : `display:flex;align-items:center`;
  const dot = hasBg
    ? `<span style="width:${Math.round(fs * 0.34)}px;height:${Math.round(fs * 0.34)}px;border-radius:50%;
        background:${BRAND};box-shadow:0 0 ${Math.round(fs * 0.5)}px ${BRAND};flex:0 0 auto"></span>`
    : '';
  const shadow = hasBg ? '' : 'text-shadow:0 1px 6px rgba(0,0,0,0.7),0 0 2px rgba(0,0,0,0.6);';
  const italic = sp.italic ? 'font-style:italic;' : '';
  const underline = sp.underline ? 'text-decoration:underline;' : '';
  // text outline/border — stroke painted behind the fill so the letters stay crisp.
  const sw = ((sp.strokeW || 0) * fs) / 13;
  const stroke =
    sw > 0
      ? `-webkit-text-stroke:${sw.toFixed(1)}px ${sp.strokeColor || '#000'};paint-order:stroke fill;`
      : '';
  return pageShell(
    OUTW,
    OUTH,
    `
    <div style="${outer}">
      <div style="${pill}">
        ${dot}
        <span style="font-family:${font};font-weight:${weight};font-size:${fs}px;color:${color};
          letter-spacing:-0.01em;white-space:nowrap;line-height:1.1;${italic}${underline}${stroke}${shadow}">${esc(sp.text)}</span>
      </div>
    </div>`,
  );
}

// A focus marker around the target. `lineStyle` picks the look:
//   • ring (default) — soft brand halo (crisp stroke + white edge + diffuse glow)
//   • solid/dashed/dotted — a drawn border in that style, with a faint glow
// `shape` sets the corner radius (rounded card / sharp rect / ellipse), and `color`
// tints it (defaults to the brand). Box is sized box-border so the stroke sits inside.
function highlightHTML(sp: HighlightSpec, OUTW: number, OUTH: number): string {
  const [x, y, w, h] = sp.box;
  const k = { subtle: 0.7, medium: 1.0, strong: 1.45 }[sp.intensity] || 1.0;
  const pad = Math.round(7 * k);
  const color = sp.color || BRAND;
  const shape = sp.shape || 'rounded';
  const lineStyle = sp.lineStyle || 'ring';
  const W = Math.round(w) + pad * 2,
    H = Math.round(h) + pad * 2;
  const left = Math.round(x) - pad,
    top = Math.round(y) - pad;
  const radius =
    shape === 'ellipse'
      ? '50%'
      : shape === 'rect'
        ? '4px'
        : `${Math.min(Math.round(h / 2) + pad, 22)}px`; // pill-ish for buttons, rounded for cards
  const stroke = Math.max(2, Math.round(3 * k));
  let look: string;
  if (lineStyle === 'ring') {
    const glow = Math.round(34 * k),
      spread = Math.round(5 * k);
    look = `box-shadow:0 0 0 ${stroke}px ${color},0 0 0 ${stroke + 2}px rgba(255,255,255,0.55),0 0 ${glow}px ${spread}px ${hexToRgba(color, 0.5)}`;
  } else {
    look = `border:${stroke}px ${lineStyle} ${color};box-shadow:0 0 ${Math.round(18 * k)}px ${hexToRgba(color, 0.35)}`;
  }
  return pageShell(
    OUTW,
    OUTH,
    `
    <div style="position:absolute;left:${left}px;top:${top}px;width:${W}px;height:${H}px;border-radius:${radius};${look}"></div>`,
  );
}

// A dim "spotlight" scrim: dark over the whole frame with a clear hole at the box (the
// classic box-shadow-spread trick), corner radius following the highlight's shape.
function scrimHTML(sp: ScrimSpec, OUTW: number, OUTH: number): string {
  const [x, y, w, h] = sp.box;
  const shape = sp.shape || 'rounded';
  const radius = shape === 'ellipse' ? '50%' : shape === 'rect' ? '4px' : '14px';
  const spread = Math.max(OUTW, OUTH);
  return pageShell(
    OUTW,
    OUTH,
    `
    <div style="position:absolute;left:${Math.round(x)}px;top:${Math.round(y)}px;
      width:${Math.round(w)}px;height:${Math.round(h)}px;border-radius:${radius};
      box-shadow:0 0 0 ${spread}px rgba(0,0,0,0.5)"></div>`,
  );
}

// Build overlay specs from the manifest scenes, render each to a PNG, and return
// {png, at, end, layer} items. Highlights are composited BEFORE the zoom (so a
// ring zooms with its element); captions AFTER (so they stay fixed). Returns []
// when there's nothing to render (the edit then skips the browser entirely).
// `mapT` re-times a MASTER-second anchor to its OUTPUT second through the EDL, so
// overlays follow the footage when post speeds/cuts/holds it. Caption holds stay
// additive in OUTPUT seconds (readability); a highlight with no hold tracks its
// element to the (re-timed) scene end.
export async function renderOverlays({
  scenes,
  jobPaths,
  OUTW,
  OUTH,
  mapT,
  dur,
}: {
  scenes: Take[];
  jobPaths: JobPaths;
  OUTW: number;
  OUTH: number;
  mapT: (t: number) => number;
  dur: number;
}): Promise<OverlayItem[]> {
  const specs: OverlaySpec[] = [];
  for (const s of scenes) {
    for (const e of s.effects || []) {
      if (e.fx === 'caption' && e.text) {
        const at = Math.max(0.2, mapT(s.startSec + (e.atSec ?? 0.4)));
        const end = Math.min(dur - 0.15, at + (e.holdSec || 3));
        if (end > at)
          specs.push({
            kind: 'caption',
            layer: 'caption',
            text: e.text,
            pos: e.pos || 'bottom',
            posFrac: e.posFrac,
            scale: e.scale,
            color: e.color,
            bg: e.bg,
            bgAlpha: e.bgAlpha,
            font: e.font,
            bold: e.bold,
            italic: e.italic,
            underline: e.underline,
            strokeW: e.strokeW,
            strokeColor: e.strokeColor,
            at,
            end,
          });
      }
      if (e.fx === 'highlight' && e.boxFrac) {
        const [fx, fy, fw, fh] = e.boxFrac;
        const at = Math.max(0.2, mapT(s.startSec + (e.atSec ?? 0.5)));
        const end = Math.min(dur - 0.15, e.holdSec ? at + e.holdSec : mapT(s.endSec) - 0.15);
        if (end > at && fw * OUTW >= 4 && fh * OUTH >= 4) {
          const box: OutBox = [fx * OUTW, fy * OUTH, fw * OUTW, fh * OUTH];
          // Dim spotlight: a dark scrim with a hole at the box, composited UNDER the ring.
          if (e.spotlight === 'dim')
            specs.push({ kind: 'scrim', layer: 'highlight', box, shape: e.shape, at, end });
          specs.push({
            kind: 'highlight',
            layer: 'highlight',
            box,
            intensity: e.intensity || 'medium',
            color: e.color,
            lineStyle: e.lineStyle,
            shape: e.shape,
            at,
            end,
          });
        }
      }
    }
  }
  if (!specs.length) return [];

  const dir = path.join(jobPaths.outDir || path.join(jobPaths.dir, 'out'), 'ovl');
  await fs.mkdir(dir, { recursive: true });
  const browser: Browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined, // system Chromium in-container; Playwright's own locally
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
  });
  try {
    const page: Page = await browser.newPage({
      viewport: { width: OUTW, height: OUTH },
      deviceScaleFactor: 1,
    });
    await installNameShim(page); // define __name in-page (tsx keepNames + page.evaluate)
    const items: OverlayItem[] = [];
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      const html =
        sp.kind === 'caption'
          ? captionHTML(sp, OUTW, OUTH)
          : sp.kind === 'scrim'
            ? scrimHTML(sp, OUTW, OUTH)
            : highlightHTML(sp, OUTW, OUTH);
      await page.setContent(html, { waitUntil: 'load' });
      const png = path.join(dir, `ovl${i}.png`);
      await page.screenshot({ path: png, omitBackground: true });
      items.push({ png, at: +sp.at.toFixed(2), end: +sp.end.toFixed(2), layer: sp.layer });
    }
    log.info('rendered overlays', {
      count: items.length,
      captions: items.filter((o) => o.layer === 'caption').length,
      highlights: items.filter((o) => o.layer === 'highlight').length,
    });
    return items;
  } finally {
    await browser.close().catch(() => {});
  }
}
