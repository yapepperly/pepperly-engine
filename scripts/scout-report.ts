// Render site-bible.json into a self-contained visual report (contact-sheet
// dossier): each screen framed as a plate with detected elements marked up as
// grease-pencil boxes + a monospace key. Usage:
//   node scripts/scout-report.js [jobDir] [outHtml]
import fs from 'fs/promises';
import os from 'node:os';
import path from 'path';
import { execFileSync } from 'child_process';
import type {
  Bible,
  RouteStep,
  RouteStepStatus,
  ScoutScreen,
  Narrative,
  NarrativeBeat,
  SceneAct,
  ScoutCritique,
  CritiqueIssue,
} from '../src/types.js';

const jobDir = process.argv[2] || '.jobs/scout-test';
const outHtml =
  process.argv[3] ||
  path.join(os.tmpdir(), 'scout-report.html');
const TMP = path.dirname(outHtml);

const bible: Bible = JSON.parse(await fs.readFile(path.join(jobDir, 'site-bible.json'), 'utf8'));
const DOCW = bible.viewport?.w || 1512;
const esc = (s: unknown) =>
  String(s ?? '').replace(
    /[&<>"]/g,
    (c) =>
      (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }) as Record<string, string>)[c],
  );

// Dedupe screens that are visually identical (same url + docHeight + element count).
interface ScreenGroup {
  sig: string;
  rep: ScoutScreen;
  steps: RouteStep[];
}
const groups: ScreenGroup[] = [];
for (const s of bible.screens) {
  const sig = `${s.url}|${s.docHeight}|${s.elements.length}`;
  let g = groups.find((x) => x.sig === sig);
  if (!g) {
    g = { sig, rep: s, steps: [] };
    groups.push(g);
  }
}
for (const r of bible.route) {
  const s = bible.screens.find((x) => x.id === r.screen);
  if (!s) continue;
  const sig = `${s.url}|${s.docHeight}|${s.elements.length}`;
  const g = groups.find((x) => x.sig === sig);
  if (g) g.steps.push(r);
}

const fsSync = await import('fs');
function embed(file: string) {
  const src = path.join(jobDir, 'public', file);
  const jpg = path.join(TMP, path.basename(file).replace(/\.png$/, '') + '.jpg');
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

const count = (st: RouteStepStatus) => bible.route.filter((r) => r.status === st).length;
const transN = count('ok'),
  revealN = count('reveal'),
  noopN = count('noop'),
  blockedN = count('blocked');

const STAT: Record<RouteStepStatus, { cls: string; sym: string; label: (r: RouteStep) => string }> =
  {
    ok: { cls: 'ok', sym: '●', label: (r) => `transition · ${r.changed || 'changed'}` },
    reveal: { cls: 'reveal', sym: '↧', label: () => 'reveal' },
    noop: { cls: 'noop', sym: '∅', label: () => 'no-op' },
    blocked: { cls: 'blocked', sym: '▲', label: () => 'blocked' },
  };

// ── Route filmstrip ──
const routeFrames = bible.route
  .map((r) => {
    const st = STAT[r.status] || STAT.blocked;
    return `<li class="frame ${st.cls}">
    <span class="num">${String(r.step).padStart(2, '0')}</span>
    <span class="act">${esc(r.action.type)}${r.action.target ? `<em>${esc(r.action.target)}</em>` : ''}</span>
    <span class="intent">${esc(r.intent)}</span>
    <span class="stat">${st.sym} ${st.label(r)}</span>
    ${r.why ? `<span class="why">${esc(r.why)}</span>` : ''}
  </li>`;
  })
  .join('');

// ── Narrative + skeptic panels ──
const n: Partial<Narrative> = bible.narrative || {};
const ACTCOLOR: Record<SceneAct, string> = {
  hook: 'var(--accent)',
  show: 'var(--accent2)',
  reveal: 'var(--accent2)',
  cta: 'var(--accent)',
};
const narrativeHtml = n.arc
  ? `
  <div class="narr">
    <p class="logline">"${esc(n.logline)}"</p>
    <p class="vp">${esc(n.valueProp)} <span class="tone">— ${esc(n.tone)}</span></p>
    <ol class="arc">
      ${n.arc
        .map(
          (b: NarrativeBeat) => `<li>
        <span class="act-tag" style="color:${ACTCOLOR[b.act] || 'var(--text)'}">${esc(b.act)}</span>
        <span class="act-intent">${esc(b.intent)}</span>
        <span class="uses">${(b.uses || []).map((u: string) => `<code>${esc(u)}</code>`).join('')}</span>
      </li>`,
        )
        .join('')}
    </ol>
  </div>`
  : '<p class="none">No narrative drafted.</p>';

const c: Partial<ScoutCritique> = bible.critique || {};
const SEV: Record<CritiqueIssue['severity'], string> = {
  blocker: 'var(--accent)',
  warn: 'var(--accent2)',
  nit: 'var(--dim)',
};
const critiqueHtml = `
  <div class="crit">
    <p class="verdict"><span class="badge ${c.routeOk ? 'pass' : 'fail'}">${c.routeOk ? 'ROUTE OK' : 'ROUTE REVISED'}</span> ${esc(c.verdict || '')}</p>
    ${(c.issues || []).length ? `<ul class="issues">${(c.issues || []).map((i: CritiqueIssue) => `<li><span class="sev" style="color:${SEV[i.severity] || 'var(--dim)'}">${esc(i.severity)}</span>${esc(i.note)}</li>`).join('')}</ul>` : '<p class="none">No issues raised.</p>'}
  </div>`;

// ── Plates ──
const plates = groups
  .map((g, gi) => {
    const s = g.rep;
    const uri = embed(s.screenshot);
    const dh = s.docHeight;
    const pct = (v: number, span: number) => ((v / span) * 100).toFixed(3) + '%';

    const boxes = s.elements
      .map((e, i) => {
        const [x, y, w, h] = e.box;
        const cls = e.kind === 'input' ? 'b-input' : 'b-btn';
        return `<div class="mark ${cls}" data-plate="${gi}" data-id="${i}"
      style="left:${pct(x, DOCW)};top:${pct(y, dh)};width:${pct(w, DOCW)};height:${pct(h, dh)};">
      <span class="tag">${i + 1}</span></div>`;
      })
      .join('');
    const mediaBoxes = s.media
      .map((m) => {
        const [x, y, w, h] = m.box;
        return `<div class="mark b-media" style="left:${pct(x, DOCW)};top:${pct(y, dh)};width:${pct(w, DOCW)};height:${pct(h, dh)};">
      <span class="tag">▣ motion</span></div>`;
      })
      .join('');

    const btns = s.elements
      .map((e, i) =>
        e.kind !== 'input'
          ? `<li data-plate="${gi}" data-id="${i}"><span class="k">${i + 1}</span><span class="t">${esc(e.text)}</span><span class="xy">${e.box.join(' · ')}</span>${e.href ? `<span class="href">${esc(e.href.replace(/^https?:\/\/[^/]+/, '') || '/')}</span>` : ''}</li>`
          : '',
      )
      .join('');
    const inputs = s.elements
      .filter((e) => e.kind === 'input')
      .map(
        (e) =>
          `<li><span class="k k-amber">in</span><span class="t">${esc(e.placeholder || '(no placeholder)')}</span><span class="xy">${e.box.join(' · ')}</span></li>`,
      )
      .join('');
    const media = s.media
      .map(
        (m) =>
          `<li><span class="k k-amber">▣</span><span class="t">${esc(m.kind)}${m.autoplay ? ' · autoplay' : ''}</span><span class="xy">${m.box.join(' · ')}</span></li>`,
      )
      .join('');

    const stepList = g.steps
      .map((r) => `${String(r.step).padStart(2, '0')} ${esc(r.intent)}`)
      .join('  ·  ');

    return `<section class="plate">
    <div class="plate-head">
      <h3>PLATE ${String(gi + 1).padStart(2, '0')}</h3>
      <p class="url">${esc(s.url)}</p>
      <p class="reached">${esc(stepList)}</p>
      ${s.reveals?.length ? `<p class="reveals">↧ revealed: ${s.reveals.map((r) => esc(r)).join(' · ')}</p>` : ''}
      <p class="counts"><b>${s.elements.filter((e) => e.kind !== 'input').length}</b> controls &nbsp;<b>${s.elements.filter((e) => e.kind === 'input').length}</b> inputs &nbsp;<b>${s.media.length}</b> motion &nbsp;<b>${s.sections.length}</b> sections</p>
    </div>
    <div class="plate-body">
      <figure class="sheet">
        <div class="crop tl"></div><div class="crop tr"></div><div class="crop bl"></div><div class="crop br"></div>
        <img src="${uri}" alt="screenshot of ${esc(s.url)}" />
        <div class="overlay">${boxes}${mediaBoxes}</div>
      </figure>
      <div class="key">
        <h4>Controls <span>${s.elements.filter((e) => e.kind !== 'input').length}</span></h4>
        <ul class="lst lst-btn">${btns}</ul>
        ${inputs ? `<h4>Inputs <span>${s.elements.filter((e) => e.kind === 'input').length}</span></h4><ul class="lst">${inputs}</ul>` : ''}
        ${media ? `<h4>Motion <span>${s.media.length}</span></h4><ul class="lst">${media}</ul>` : ''}
      </div>
    </div>
  </section>`;
  })
  .join('');

const unknowns = bible.unknowns?.length
  ? `<ul>${bible.unknowns.map((u) => `<li>${esc(u)}</li>`).join('')}</ul>`
  : `<p class="none">None — every routed step resolved on the live site.</p>`;

const html = `<title>Scout Report — ${esc(bible.startUrl)}</title>
<style>
  :root{
    --ground:#1b1815; --panel:#231f1b; --line:#39322b;
    --text:#ece6d8; --dim:#9a9081;
    --accent:#e23b2e; --accent2:#d8a23a;
    --mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
    --sans:system-ui,-apple-system,"Helvetica Neue",Arial,sans-serif;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--ground);color:var(--text);font-family:var(--sans);line-height:1.5;
    background-image:repeating-linear-gradient(0deg,transparent 0 38px,rgba(0,0,0,.13) 38px 40px);}
  .wrap{max-width:1180px;margin:0 auto;padding:40px 28px 80px}
  a{color:var(--accent2)}

  /* ── Slate header ── */
  .slate{border:1px solid var(--line);background:var(--panel);padding:26px 28px;position:relative;overflow:hidden}
  .slate::before{content:"";position:absolute;inset:0;background:repeating-linear-gradient(135deg,var(--accent) 0 22px,#1b1815 22px 44px);height:8px;opacity:.85}
  .slate .eyebrow{font-family:var(--mono);font-size:11px;letter-spacing:.32em;color:var(--accent);text-transform:uppercase;margin:8px 0 4px}
  .slate h1{font-size:clamp(30px,5vw,52px);line-height:.98;letter-spacing:-.02em;font-weight:800;margin:.1em 0 .3em;text-transform:uppercase}
  .slate .brief{font-size:18px;color:var(--text);max-width:62ch;margin:0 0 18px}
  .slate .brief b{color:var(--accent2);font-weight:600}
  .meta{display:flex;flex-wrap:wrap;gap:26px;font-family:var(--mono);font-size:12.5px;color:var(--dim);border-top:1px solid var(--line);padding-top:16px}
  .meta b{color:var(--text)}
  .meta .rec{color:var(--accent)}

  h2.sec{font-family:var(--mono);font-size:12px;letter-spacing:.3em;text-transform:uppercase;color:var(--dim);
    margin:54px 0 16px;display:flex;align-items:center;gap:14px}
  h2.sec::after{content:"";flex:1;height:1px;background:var(--line)}

  /* ── Route filmstrip ── */
  ul.strip{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:0;border:1px solid var(--line)}
  ul.strip .frame{position:relative;padding:16px 16px 16px;border-right:1px solid var(--line);background:var(--panel);
    display:flex;flex-direction:column;gap:6px;min-height:128px}
  ul.strip .frame:last-child{border-right:none}
  ul.strip .frame::before{content:"";position:absolute;top:0;left:0;right:0;height:4px;background:repeating-linear-gradient(90deg,#000 0 6px,transparent 6px 12px);opacity:.5}
  .frame .num{font-family:var(--mono);font-size:26px;font-weight:700;color:var(--accent);letter-spacing:-.02em}
  .frame.blocked .num{color:var(--accent2)}
  .frame .act{font-family:var(--mono);font-size:12px;color:var(--text);text-transform:uppercase;letter-spacing:.04em}
  .frame .act em{display:block;color:var(--accent2);font-style:normal;text-transform:none;letter-spacing:0;margin-top:2px;font-size:12px;word-break:break-word}
  .frame .intent{font-size:13px;color:var(--dim);flex:1}
  .frame .stat{font-family:var(--mono);font-size:11px;color:#6fae6f}
  .frame.ok .num{color:#6fae6f}
  .frame.reveal .num,.frame.reveal .stat{color:var(--accent2)}
  .frame.noop .num,.frame.noop .stat{color:#b06a64}
  .frame.blocked .num,.frame.blocked .stat{color:var(--accent)}
  .frame .why{font-family:var(--mono);font-size:11px;color:var(--accent)}
  .frame.noop .why{color:#b06a64}
  .revbadge{font-family:var(--mono);color:var(--accent2);border:1px solid var(--accent2);padding:2px 8px;border-radius:2px;font-size:11px}

  /* ── Narrative ── */
  .narr{border:1px solid var(--line);background:var(--panel);padding:22px 26px}
  .narr .logline{font-size:clamp(20px,2.6vw,28px);line-height:1.25;font-weight:700;margin:0 0 8px;letter-spacing:-.01em}
  .narr .vp{margin:0 0 18px;color:var(--dim);font-size:14px}
  .narr .vp .tone{color:var(--accent2);font-family:var(--mono);font-size:12.5px}
  ol.arc{list-style:none;margin:0;padding:0;counter-reset:a;display:grid;gap:2px}
  ol.arc li{display:grid;grid-template-columns:88px 1fr;gap:14px;align-items:baseline;padding:12px 0;border-top:1px solid var(--line)}
  ol.arc .act-tag{font-family:var(--mono);font-size:12px;text-transform:uppercase;letter-spacing:.14em;font-weight:700}
  ol.arc .act-intent{color:var(--text);font-size:14.5px}
  ol.arc .uses{grid-column:2;display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
  ol.arc .uses code{font-family:var(--mono);font-size:11px;color:var(--dim);background:#15120f;border:1px solid var(--line);padding:1px 7px;border-radius:2px}

  /* ── Skeptic ── */
  .crit{border:1px solid var(--line);background:var(--panel);padding:20px 26px}
  .crit .verdict{margin:0 0 14px;font-size:15px;color:var(--text);display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
  .badge{font-family:var(--mono);font-size:11px;letter-spacing:.1em;padding:3px 9px;border-radius:2px}
  .badge.pass{background:#23351f;color:#8fce8f;border:1px solid #3a5a33}
  .badge.fail{background:#3a201d;color:var(--accent2);border:1px solid var(--accent)}
  ul.issues{list-style:none;margin:0;padding:0;display:grid;gap:0}
  ul.issues li{display:grid;grid-template-columns:74px 1fr;gap:12px;padding:9px 0;border-top:1px solid var(--line);font-size:14px}
  ul.issues .sev{font-family:var(--mono);font-size:11px;text-transform:uppercase;letter-spacing:.1em;font-weight:700}
  .none{font-family:var(--mono);font-size:12.5px;color:var(--dim);margin:0}
  .plate-head .reveals{margin:2px 0 0;font-family:var(--mono);font-size:12px;color:var(--accent2)}

  /* ── Plates ── */
  .plate{margin-top:28px;border:1px solid var(--line);background:var(--panel)}
  .plate-head{padding:18px 22px;border-bottom:1px solid var(--line);display:grid;gap:3px}
  .plate-head h3{margin:0;font-family:var(--mono);letter-spacing:.18em;font-size:14px;color:var(--accent)}
  .plate-head .url{margin:0;font-family:var(--mono);font-size:12.5px;color:var(--text);word-break:break-all}
  .plate-head .reached{margin:2px 0 0;font-size:12.5px;color:var(--dim)}
  .plate-head .counts{margin:6px 0 0;font-family:var(--mono);font-size:12px;color:var(--dim)}
  .plate-head .counts b{color:var(--accent2)}
  .plate-body{display:grid;grid-template-columns:1.55fr 1fr;gap:0}
  @media(max-width:860px){.plate-body{grid-template-columns:1fr}}

  figure.sheet{position:relative;margin:0;padding:22px;background:#0e0c0a;border-right:1px solid var(--line)}
  figure.sheet img{display:block;width:100%;height:auto;filter:saturate(.96)}
  .overlay{position:absolute;inset:22px;pointer-events:none}
  .crop{position:absolute;width:16px;height:16px;border:2px solid var(--accent2);opacity:.6}
  .crop.tl{top:10px;left:10px;border-right:none;border-bottom:none}
  .crop.tr{top:10px;right:10px;border-left:none;border-bottom:none}
  .crop.bl{bottom:10px;left:10px;border-right:none;border-top:none}
  .crop.br{bottom:10px;right:10px;border-left:none;border-top:none}

  .mark{position:absolute;pointer-events:auto;border:1.5px solid var(--accent);box-shadow:0 0 0 1px rgba(0,0,0,.4) inset}
  .mark .tag{position:absolute;top:-1px;left:-1px;font-family:var(--mono);font-size:10px;font-weight:700;background:var(--accent);color:#fff;padding:0 4px;line-height:15px;white-space:nowrap}
  .mark.b-input{border-color:var(--accent2)}
  .mark.b-input .tag{background:var(--accent2);color:#1b1815}
  .mark.b-media{border:1.5px dashed var(--accent2);background:rgba(216,162,58,.08)}
  .mark.b-media .tag{background:var(--accent2);color:#1b1815;letter-spacing:.06em}
  .mark.lit{border-width:2.5px;box-shadow:0 0 0 3px rgba(226,59,46,.35), 0 0 14px rgba(226,59,46,.5);z-index:5}
  .mark.b-input.lit{box-shadow:0 0 0 3px rgba(216,162,58,.35),0 0 14px rgba(216,162,58,.5)}

  .key{padding:20px 22px;max-height:760px;overflow:auto}
  .key h4{font-family:var(--mono);font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:var(--dim);margin:18px 0 8px;display:flex;gap:8px;align-items:center}
  .key h4:first-child{margin-top:0}
  .key h4 span{color:var(--accent2)}
  ul.lst{list-style:none;margin:0;padding:0;font-family:var(--mono);font-size:12px}
  ul.lst li{display:grid;grid-template-columns:26px 1fr auto;gap:8px;align-items:baseline;padding:5px 6px;border-bottom:1px solid rgba(57,50,43,.6);cursor:default}
  ul.lst li .k{color:#fff;background:var(--accent);text-align:center;border-radius:2px;font-weight:700;font-size:11px}
  ul.lst li .k-amber{background:var(--accent2);color:#1b1815}
  ul.lst li .t{color:var(--text);word-break:break-word}
  ul.lst li .xy{color:var(--dim);font-size:11px;white-space:nowrap}
  ul.lst li .href{grid-column:2/4;color:var(--accent2);font-size:11px;opacity:.8}
  ul.lst.lst-btn li:hover{background:rgba(226,59,46,.1)}

  .unknowns{margin-top:18px;border:1px solid var(--line);background:var(--panel);padding:18px 22px}
  .unknowns ul{margin:0;padding-left:18px;font-family:var(--mono);font-size:12.5px;color:var(--accent)}
  .unknowns .none{margin:0;font-family:var(--mono);font-size:12.5px;color:#6fae6f}

  footer{margin-top:60px;font-family:var(--mono);font-size:11px;color:var(--dim);letter-spacing:.04em;border-top:1px solid var(--line);padding-top:18px}
</style>

<div class="wrap">
  <header class="slate">
    <p class="eyebrow">Pepperly · Location Scout · Stage 1</p>
    <h1>Scout Report</h1>
    <p class="brief">Brief — <b>${esc(bible.brief || '(none — inferred a concise tour ending on the primary CTA)')}</b></p>
    <div class="meta">
      <span><span class="rec">●</span> ${esc(bible.startUrl)}</span>
      <span>steps <b>${bible.route.length}</b></span>
      <span>transitions <b>${transN}</b></span>
      <span>reveals <b>${revealN}</b></span>
      <span>no-ops <b>${noopN}</b></span>
      <span>blocked <b>${blockedN}</b></span>
      ${bible.revised ? '<span class="revbadge">↻ skeptic-revised</span>' : ''}
    </div>
  </header>

  <h2 class="sec">Route · the journey it walked</h2>
  <ul class="strip">${routeFrames}</ul>

  <h2 class="sec">Narrative · the story it proposes</h2>
  ${narrativeHtml}

  <h2 class="sec">Skeptic · the challenge to the plan</h2>
  ${critiqueHtml}

  <h2 class="sec">Plates · what it saw, marked up</h2>
  ${plates}

  <h2 class="sec">Unknowns · what it couldn't confirm</h2>
  <div class="unknowns">${unknowns}</div>

  <footer>SITE-BIBLE.JSON · ${esc(jobDir)} · grease-pencil = control · amber = input/motion · coords [x · y · w · h] in document px</footer>
</div>

<script>
  // One interactive moment: hover a key row, its mark lights up on the plate.
  document.querySelectorAll('ul.lst-btn li[data-id]').forEach(function(li){
    var sel='.mark[data-plate="'+li.dataset.plate+'"][data-id="'+li.dataset.id+'"]';
    var mark=document.querySelector(sel);
    if(!mark)return;
    li.addEventListener('mouseenter',function(){mark.classList.add('lit');mark.scrollIntoView({block:'center',behavior:'smooth'});});
    li.addEventListener('mouseleave',function(){mark.classList.remove('lit');});
  });
</script>`;

await fs.writeFile(outHtml, html);
console.log('wrote', outHtml, '(' + (html.length / 1024).toFixed(0) + ' KB incl. embedded images)');
