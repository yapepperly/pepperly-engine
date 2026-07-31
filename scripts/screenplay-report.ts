// Render screenplay.json into a storyboard (contact-sheet film identity): a
// proportional reel timeline + one board per scene, each framing the real
// screen region the scene acts on with its targets marked up.
// Usage: node scripts/screenplay-report.js [jobDir] [outHtml]
import fs from 'fs/promises';
import os from 'node:os';
import path from 'path';
import { execFileSync } from 'child_process';
import type {
  Bible,
  Screenplay,
  ScoutScreen,
  SceneAct,
  ActionOp,
  SceneAction,
  ScreenplayEffect,
  CritiqueIssue,
} from '../src/types.js';

const jobDir = process.argv[2] || '.jobs/scout-test';
const outHtml =
  process.argv[3] ||
  path.join(os.tmpdir(), 'screenplay-report.html');
const TMP = path.dirname(outHtml);
const fsSync = await import('fs');

const sp: Screenplay = JSON.parse(await fs.readFile(path.join(jobDir, 'screenplay.json'), 'utf8'));
const bible: Bible = JSON.parse(await fs.readFile(path.join(jobDir, 'site-bible.json'), 'utf8'));
const DOCW = bible.viewport?.w || 1512;
const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"]/g,
    (c) =>
      (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }) as Record<string, string>)[c],
  );
const screenById = (id: string): ScoutScreen | undefined => bible.screens.find((s) => s.id === id);

function embed(file: string) {
  const src = path.join(jobDir, 'public', file);
  const jpg = path.join(TMP, 'sb_' + path.basename(file).replace(/\.png$/, '') + '.jpg');
  execFileSync(
    'sips',
    [
      '--resampleWidth',
      '1100',
      '-s',
      'format',
      'jpeg',
      '-s',
      'formatOptions',
      '60',
      src,
      '--out',
      jpg,
    ],
    { stdio: 'ignore' },
  );
  return 'data:image/jpeg;base64,' + fsSync.readFileSync(jpg).toString('base64');
}

// Embed each used screen image exactly once (keep the HTML light).
const usedScreens = [...new Set(sp.scenes.map((s) => s.screen))];
const IMG: Record<string, string> = {};
for (const id of usedScreens) {
  const s = screenById(id);
  if (s) IMG[id] = embed(s.screenshot);
}

const ACT: Record<SceneAct, { c: string; label: string }> = {
  hook: { c: '#e23b2e', label: 'HOOK' },
  show: { c: '#d8a23a', label: 'SHOW' },
  reveal: { c: '#caa86a', label: 'REVEAL' },
  cta: { c: '#e23b2e', label: 'CTA' },
};
const OP: Partial<Record<ActionOp, string>> = {
  drift: '⤳',
  moveTo: '→',
  click: '✦',
  type: '⌨',
  hover: '◉',
  scroll: '↧',
  wait: '·',
};

// ── reel timeline (scenes proportional to duration) ──
const total =
  sp.totalDurationSec || sp.scenes.reduce((t: number, s) => t + (s.durationSec || 0), 0);
const reel = sp.scenes
  .map((s, i) => {
    const a = ACT[s.act] || { c: 'var(--dim)', label: s.act };
    return `<div class="seg" style="flex:${s.durationSec || 1};--ac:${a.c}">
    <span class="sn">${i + 1}</span><span class="sa">${a.label}</span><span class="sd">${s.durationSec}s</span></div>`;
  })
  .join('');

// ── boards ──
type PlateBox =
  | { box: [number, number, number, number]; kind: 'act'; n: number; op: ActionOp }
  | { box: [number, number, number, number]; kind: 'fx'; fx: string };

const boards = sp.scenes
  .map((s, i) => {
    const a = ACT[s.act] || { c: 'var(--dim)', label: s.act };
    const scr = screenById(s.screen);
    const dh = scr?.docHeight || 1000;

    // Frame the vertical band this scene acts on (union of target boxes + pad).
    const boxes: PlateBox[] = [];
    (s.actions || []).forEach((ac: SceneAction, idx: number) => {
      if (ac.box) boxes.push({ box: ac.box, kind: 'act', n: idx + 1, op: ac.op });
    });
    (s.effects || []).forEach((e: ScreenplayEffect) => {
      if (e.box) boxes.push({ box: e.box, kind: 'fx', fx: e.fx });
    });
    let y0 = 0,
      y1 = Math.min(dh, 760);
    if (boxes.length) {
      const ys = boxes.flatMap((b) => [b.box[1], b.box[1] + b.box[3]]);
      y0 = Math.max(0, Math.min(...ys) - 90);
      y1 = Math.min(dh, Math.max(...ys) + 90);
    }
    const bandH = Math.max(180, y1 - y0);
    // scale handled in CSS via percentages relative to the band.
    const pct = (v: number, span: number) => ((v / span) * 100).toFixed(3) + '%';
    const marks = boxes
      .map((b) => {
        const [x, y, w, h] = b.box;
        const top = pct(y - y0, bandH),
          left = pct(x, DOCW),
          ww = pct(w, DOCW),
          hh = pct(h, bandH);
        if (b.kind === 'fx')
          return `<div class="mk fx" style="left:${left};top:${top};width:${ww};height:${hh}"><span>${b.fx}</span></div>`;
        return `<div class="mk act" style="left:${left};top:${top};width:${ww};height:${hh}"><span>${OP[b.op] || ''}${b.n}</span></div>`;
      })
      .join('');

    const acts = (s.actions || [])
      .map(
        (ac: SceneAction) => `<li>
    <span class="op">${OP[ac.op] || ''} ${esc(ac.op)}</span>
    ${ac.target ? `<span class="tg">${esc(ac.target)}</span>` : '<span class="tg dim">—</span>'}
    ${ac.value ? `<span class="val">⌨ "${esc(ac.value)}"</span>` : ''}
    ${ac.durationSec ? `<span class="d">${ac.durationSec}s</span>` : ''}
    ${ac.target && ['click', 'moveTo', 'hover', 'scroll', 'type'].includes(ac.op) && !ac.box ? '<span class="bad">UNRESOLVED</span>' : ''}
  </li>`,
      )
      .join('');
    const fxs = (s.effects || [])
      .map(
        (e: ScreenplayEffect) => `<li class="fx-${e.fx}">
    <span class="fxk">◇ ${esc(e.fx)}</span>
    ${e.text ? `<span class="tg">"${esc(e.text)}"</span>` : ''}
    ${e.target ? `<span class="tg dim">→ ${esc(e.target)}</span>` : ''}
  </li>`,
      )
      .join('');

    return `<section class="board">
    <div class="frame" style="--bandratio:${((bandH / DOCW) * 100).toFixed(3)}%">
      <div class="film" data-screen="${esc(s.screen)}" style="--y0:-${((y0 / DOCW) * 100).toFixed(3)}%"></div>
      <div class="ov">${marks}</div>
      <span class="slate-n" style="background:${a.c}">${String(i + 1).padStart(2, '0')}</span>
    </div>
    <div class="meta">
      <h3><span class="act-tag" style="color:${a.c}">${a.label}</span> Scene ${i + 1} <span class="dur">${s.durationSec}s</span></h3>
      <p class="scr">@ ${esc(s.screen)} · ${esc(scr?.url || '')}</p>
      <p class="intent">${esc(s.intent)}</p>
      <h4>Camera + cursor</h4>
      <ul class="acts">${acts}</ul>
      ${fxs ? `<h4>Effects · post</h4><ul class="fxs">${fxs}</ul>` : ''}
    </div>
  </section>`;
  })
  .join('');

const c: Partial<NonNullable<Screenplay['critique']>> = sp.critique || {};
const SEV: Record<CritiqueIssue['severity'], string> = {
  blocker: 'var(--accent)',
  warn: 'var(--accent2)',
  nit: 'var(--dim)',
};
const critiqueHtml = `<div class="crit">
  <p class="verdict"><span class="badge ${c.ok ? 'pass' : 'fail'}">${c.ok ? 'SHOOTABLE' : 'NEEDS FIX'}</span> ${esc(c.verdict || '')}</p>
  ${(c.issues || []).length ? `<ul class="issues">${(c.issues || []).map((i: CritiqueIssue) => `<li><span class="sev" style="color:${SEV[i.severity] || 'var(--dim)'}">${esc(i.severity)}</span>${esc(i.note)}</li>`).join('')}</ul>` : ''}
</div>`;

const html = `<title>Storyboard — ${esc(sp.title || sp.startUrl)}</title>
<style>
  :root{--ground:#1b1815;--panel:#231f1b;--line:#39322b;--text:#ece6d8;--dim:#9a9081;
    --accent:#e23b2e;--accent2:#d8a23a;--mono:ui-monospace,"SF Mono",Menlo,monospace;--sans:system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;}
  *{box-sizing:border-box}
  body{margin:0;background:var(--ground);color:var(--text);font-family:var(--sans);line-height:1.5;
    background-image:repeating-linear-gradient(0deg,transparent 0 38px,rgba(0,0,0,.13) 38px 40px)}
  .wrap{max-width:1100px;margin:0 auto;padding:40px 26px 90px}

  .slate{border:1px solid var(--line);background:var(--panel);padding:24px 26px;position:relative;overflow:hidden}
  .slate::before{content:"";position:absolute;inset:0 0 auto;height:8px;background:repeating-linear-gradient(135deg,var(--accent) 0 22px,#1b1815 22px 44px);opacity:.85}
  .eyebrow{font-family:var(--mono);font-size:11px;letter-spacing:.32em;color:var(--accent);text-transform:uppercase;margin:8px 0 4px}
  .slate h1{font-size:clamp(26px,4.4vw,44px);line-height:1.02;letter-spacing:-.02em;font-weight:800;margin:.1em 0 .35em}
  .meta-row{display:flex;flex-wrap:wrap;gap:24px;font-family:var(--mono);font-size:12.5px;color:var(--dim);border-top:1px solid var(--line);padding-top:14px}
  .meta-row b{color:var(--text)}
  .revbadge{color:var(--accent2);border:1px solid var(--accent2);padding:2px 8px;border-radius:2px}

  h2.sec{font-family:var(--mono);font-size:12px;letter-spacing:.3em;text-transform:uppercase;color:var(--dim);margin:48px 0 16px;display:flex;align-items:center;gap:14px}
  h2.sec::after{content:"";flex:1;height:1px;background:var(--line)}

  .reel{display:flex;gap:2px;border:1px solid var(--line);background:#0e0c0a;padding:3px}
  .reel .seg{position:relative;min-width:64px;background:var(--panel);padding:12px 8px 10px;border-top:3px solid var(--ac);display:flex;flex-direction:column;align-items:center;gap:2px}
  .reel .sn{font-family:var(--mono);font-weight:700;color:var(--ac);font-size:16px}
  .reel .sa{font-family:var(--mono);font-size:9.5px;letter-spacing:.14em;color:var(--dim)}
  .reel .sd{font-family:var(--mono);font-size:11px;color:var(--text)}

  .board{display:grid;grid-template-columns:340px 1fr;gap:0;border:1px solid var(--line);background:var(--panel);margin-top:22px}
  @media(max-width:780px){.board{grid-template-columns:1fr}}
  .frame{position:relative;background:#0e0c0a;border-right:1px solid var(--line);overflow:hidden;padding:16px}
  .frame .film{width:100%;padding-top:var(--bandratio);background-image:var(--src);background-size:100% auto;background-position:0 var(--y0);background-repeat:no-repeat;border:1px solid #000}
  .ov{position:absolute;inset:16px;pointer-events:none}
  .mk{position:absolute;border:1.5px solid var(--accent);box-shadow:0 0 0 1px rgba(0,0,0,.5) inset}
  .mk span{position:absolute;top:-1px;left:-1px;font-family:var(--mono);font-size:10px;font-weight:700;background:var(--accent);color:#fff;padding:0 4px;line-height:15px;white-space:nowrap}
  .mk.fx{border:1.5px dashed var(--accent2);background:rgba(216,162,58,.08)}
  .mk.fx span{background:var(--accent2);color:#1b1815}
  .slate-n{position:absolute;top:16px;left:16px;font-family:var(--mono);font-weight:700;color:#fff;padding:2px 8px;font-size:13px}

  .meta{padding:18px 22px}
  .meta h3{margin:0 0 2px;font-size:18px;display:flex;align-items:center;gap:10px}
  .meta h3 .act-tag{font-family:var(--mono);font-size:12px;letter-spacing:.16em;font-weight:700}
  .meta h3 .dur{margin-left:auto;font-family:var(--mono);font-size:13px;color:var(--accent2)}
  .meta .scr{margin:0;font-family:var(--mono);font-size:11.5px;color:var(--dim);word-break:break-all}
  .meta .intent{margin:6px 0 12px;font-size:14.5px;color:var(--text)}
  .meta h4{font-family:var(--mono);font-size:10.5px;letter-spacing:.16em;text-transform:uppercase;color:var(--dim);margin:14px 0 6px}
  ul.acts,ul.fxs{list-style:none;margin:0;padding:0;font-family:var(--mono);font-size:12.5px}
  ul.acts li{display:flex;flex-wrap:wrap;gap:10px;align-items:baseline;padding:5px 0;border-bottom:1px solid rgba(57,50,43,.5)}
  ul.acts .op{color:var(--accent);min-width:78px}
  ul.acts .tg{color:var(--text)}
  ul.acts .tg.dim{color:var(--dim)}
  ul.acts .val{color:var(--accent2)}
  ul.acts .d{margin-left:auto;color:var(--dim)}
  ul.acts .bad{color:#fff;background:var(--accent);padding:0 6px;border-radius:2px;font-size:11px}
  ul.fxs li{display:flex;flex-wrap:wrap;gap:10px;padding:4px 0;color:var(--dim)}
  ul.fxs .fxk{color:var(--accent2);min-width:90px}
  ul.fxs .tg{color:var(--text)}

  .crit{border:1px solid var(--line);background:var(--panel);padding:20px 24px}
  .crit .verdict{margin:0 0 14px;display:flex;gap:12px;align-items:baseline;flex-wrap:wrap;font-size:14.5px}
  .badge{font-family:var(--mono);font-size:11px;letter-spacing:.1em;padding:3px 9px;border-radius:2px}
  .badge.pass{background:#23351f;color:#8fce8f;border:1px solid #3a5a33}
  .badge.fail{background:#3a201d;color:var(--accent2);border:1px solid var(--accent)}
  ul.issues{list-style:none;margin:0;padding:0}
  ul.issues li{display:grid;grid-template-columns:74px 1fr;gap:12px;padding:9px 0;border-top:1px solid var(--line);font-size:14px}
  ul.issues .sev{font-family:var(--mono);font-size:11px;text-transform:uppercase;letter-spacing:.1em;font-weight:700}
  footer{margin-top:60px;font-family:var(--mono);font-size:11px;color:var(--dim);border-top:1px solid var(--line);padding-top:18px}
</style>

<div class="wrap">
  <header class="slate">
    <p class="eyebrow">Pepperly · Screenplay · Stage 2</p>
    <h1>${esc(sp.title || 'Walkthrough')}</h1>
    <div class="meta-row">
      <span><b>${esc(sp.startUrl)}</b></span>
      <span>scenes <b>${sp.scenes.length}</b></span>
      <span>runtime <b>${total}s</b></span>
      <span>unresolved <b>${sp.unresolved?.length || 0}</b></span>
      ${sp.revised ? '<span class="revbadge">↻ skeptic-revised</span>' : ''}
    </div>
  </header>

  <h2 class="sec">Reel · ${total}s across ${sp.scenes.length} takes</h2>
  <div class="reel">${reel}</div>

  <h2 class="sec">Boards · each take, framed on what it touches</h2>
  ${boards}

  <h2 class="sec">Skeptic · line-producer review</h2>
  ${critiqueHtml}

  <footer>SCREENPLAY.JSON · ${esc(jobDir)} · red = cursor action · amber dashed = post effect · band framed to each scene's targets</footer>
</div>

<script>
  var IMG = ${JSON.stringify(IMG)};
  document.querySelectorAll('.film[data-screen]').forEach(function(el){
    var u = IMG[el.dataset.screen]; if (u) el.style.setProperty('--src', 'url("' + u + '")');
  });
</script>`;

await fs.writeFile(outHtml, html);
console.log('wrote', outHtml, '(' + (html.length / 1024).toFixed(0) + ' KB)');
