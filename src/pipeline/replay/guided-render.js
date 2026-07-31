// Pepperly — guided replay, headless render build.
//
// Runs INSIDE the headless Playwright page (injected via addScriptTag; NOT compiled
// by tsc). It reconstructs a captured rrweb session and regenerates clean motion:
// clicks are the anchors, and scroll + a synthetic cursor glide smoothly between
// them — the human's own jittery scroll path is discarded. This mirrors the
// interactive preview in the browser extension; keep the two in sync.
//
// Contract with the recorder (recorder.ts):
//   in:  window.__PEPPERLY_EVENTS  (rrweb events array)
//        window.__PEPPERLY_OPTS    (optional { dwellMs, endPadMs, startPadMs, pxPerSec })
//   out: window.__PEPPERLY_DONE = true      when playback finishes
//        window.__PEPPERLY_ERROR = string   if it failed
//
// The page viewport is set to the recorded viewport, so there is NO scaling here.

(function () {
  const EVENTS = window.__PEPPERLY_EVENTS;
  const OPTS = window.__PEPPERLY_OPTS || {};
  const DWELL_AFTER_MS = OPTS.dwellMs != null ? OPTS.dwellMs : 650; // pause on each step
  const CLICK_SETTLE_MS = 260; // pause after a click ripple
  const START_PAD_MS = OPTS.startPadMs != null ? OPTS.startPadMs : 600;
  const END_PAD_MS = OPTS.endPadMs != null ? OPTS.endPadMs : 1200;
  const PX_PER_SEC = OPTS.pxPerSec != null ? OPTS.pxPerSec : 1200; // glide speed

  const fail = (msg) => { window.__PEPPERLY_ERROR = String(msg); window.__PEPPERLY_DONE = true; };
  if (!Array.isArray(EVENTS) || EVENTS.length < 2) { fail('no events'); return; }

  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const anim = (dur, onFrame) =>
    new Promise((res) => {
      const t0 = performance.now();
      (function f(now) {
        const p = Math.min(1, (now - t0) / dur);
        onFrame(easeInOut(p));
        if (p < 1) requestAnimationFrame(f);
        else res();
      })(t0);
    });

  const INCREMENTAL = 3;
  const SRC_MOUSEMOVE = 1;
  const SRC_MOUSEINT = 2;
  const SRC_SCROLL = 3;
  const CLICK = 2;
  const DWELL_MS = 600; // a real "stopped to look" pause (for click-less demos)
  const NEAR_CLICK_MS = 1200;

  // Clicks are the primary anchors. Between two clicks we always glide directly
  // click→click and ignore mid-scroll hesitation. Scroll dwells survive only
  // OUTSIDE the click span (before the first / after the last), or when there are
  // no clicks at all.
  function deriveSteps(events) {
    const t0 = events[0].timestamp;
    const clicks = [];
    for (const e of events) {
      // id=-1 → rrweb couldn't map the click target to a recorded node; that step can
      // never resolve (getNode(-1) → null), so it'd be a dead beat. Require a real id.
      if (e.type === INCREMENTAL && e.data && e.data.source === SRC_MOUSEINT && e.data.type === CLICK && typeof e.data.id === 'number' && e.data.id > 0) {
        clicks.push({ kind: 'click', off: e.timestamp - t0, id: e.data.id });
      }
    }
    const byId = new Map();
    for (const e of events) {
      if (e.type === INCREMENTAL && e.data && e.data.source === SRC_SCROLL) {
        if (!byId.has(e.data.id)) byId.set(e.data.id, []);
        byId.get(e.data.id).push({ off: e.timestamp - t0, y: e.data.y });
      }
    }
    let mainId = null, best = -1;
    for (const [id, list] of byId) {
      let range = 0;
      for (let i = 1; i < list.length; i++) range += Math.abs(list[i].y - list[i - 1].y);
      if (range > best) { best = range; mainId = id; }
    }
    const dwells = [];
    if (mainId != null) {
      const s = byId.get(mainId);
      let settleStart = null;
      for (let i = 1; i < s.length; i++) {
        if (Math.abs(s[i].y - s[i - 1].y) < 10) {
          if (settleStart == null) settleStart = i - 1;
          if (s[i].off - s[settleStart].off >= DWELL_MS) {
            dwells.push({ kind: 'scroll', off: s[settleStart].off, y: s[settleStart].y });
            settleStart = null;
            while (i + 1 < s.length && Math.abs(s[i + 1].y - s[i].y) < 10) i++;
          }
        } else settleStart = null;
      }
      dwells.push({ kind: 'scroll', off: s[s.length - 1].off, y: s[s.length - 1].y });
    }
    let steps;
    if (clicks.length) {
      const first = clicks[0].off;
      const last = clicks[clicks.length - 1].off;
      const kept = dwells.filter((d) => d.off < first - NEAR_CLICK_MS || d.off > last + NEAR_CLICK_MS);
      steps = clicks.concat(kept);
    } else {
      steps = dwells;
    }
    steps.sort((a, b) => a.off - b.off);
    const out = [];
    for (const st of steps) {
      const prev = out[out.length - 1];
      if (prev && st.off - prev.off < 300) {
        if (st.kind === 'click' && prev.kind === 'scroll') out[out.length - 1] = st;
        continue;
      }
      out.push(st);
    }
    return { steps: out, mainId };
  }

  function makeCursor(doc) {
    const style = doc.createElement('style');
    style.textContent = '*{cursor:none !important}';
    doc.head && doc.head.appendChild(style);
    const cur = doc.createElement('div');
    cur.setAttribute('aria-hidden', 'true');
    Object.assign(cur.style, {
      position: 'fixed', left: '0', top: '0', width: '26px', height: '26px',
      zIndex: '2147483647', pointerEvents: 'none', willChange: 'transform',
      transform: 'translate(-100px,-100px)', filter: 'drop-shadow(0 1px 2px rgba(0,0,0,.4))',
    });
    cur.innerHTML =
      '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M5 3l14 7.5-6.2 1.6-3.4 6.2L5 3z" fill="#111" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/>' +
      '</svg>';
    doc.body && doc.body.appendChild(cur);
    return {
      set(x, y) { cur.style.transform = `translate(${x}px,${y}px)`; },
    };
  }

  async function main() {
    const Player = window.rrwebPlayer && (window.rrwebPlayer.default || window.rrwebPlayer);
    if (!Player) return fail('rrweb-player unavailable');

    const meta = EVENTS.find((e) => e.type === 4);
    const recW = (meta && meta.data && meta.data.width) || 1280;
    const recH = (meta && meta.data && meta.data.height) || 720;

    // Strip scroll + mousemove so the player never moves on its own — we own motion.
    const evForReplayer = EVENTS.filter((e) => {
      if (e.type !== INCREMENTAL || !e.data) return true;
      return e.data.source !== SRC_SCROLL && e.data.source !== SRC_MOUSEMOVE;
    });
    const { steps, mainId } = deriveSteps(EVENTS);

    const holder = document.body;
    holder.style.margin = '0';
    const player = new Player({
      target: holder,
      props: {
        events: evForReplayer,
        width: recW,
        height: recH,
        autoPlay: false,
        showController: false,
        mouseTail: false,
        speed: 1,
        // The recorder captures canvas (recordCanvas), but the replayer only DRAWS it when
        // this is on — otherwise a <canvas> app (charts, whiteboards) exports blank. (Apps
        // whose canvas rrweb couldn't capture — cross-origin iframe / some WebGL — still
        // can't be shown; there's simply no frame data.)
        UNSAFE_replayCanvas: true,
      },
    });
    try { player.pause(); } catch { /* ignore */ }
    try { player.goto(0); } catch { /* ignore */ }

    const replayer = player.getReplayer ? player.getReplayer() : null;
    const mirror = player.getMirror ? player.getMirror() : (replayer && replayer.getMirror && replayer.getMirror());
    const iframe = replayer && replayer.iframe;
    const doc = iframe && iframe.contentDocument;
    const win = iframe && iframe.contentWindow;
    if (!doc || !win) return fail('replay iframe not ready');

    const rmouse = holder.querySelector('.replayer-mouse');
    if (rmouse) rmouse.style.display = 'none';

    // The captured page's own background — used to paint the player chrome so any
    // seam blends in. (The recorded viewport width often includes the OS scrollbar
    // that existed during capture, so the page lays out a few px narrower than the
    // frame; without this, the iframe's default white backing peeks out on the right.)
    let pageBg = '#ffffff';
    try {
      const isPaint = (c) => c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)';
      const b = win.getComputedStyle(doc.body).backgroundColor;
      const h = win.getComputedStyle(doc.documentElement).backgroundColor;
      pageBg = isPaint(b) ? b : (isPaint(h) ? h : '#ffffff');
    } catch { /* keep default */ }

    // Neutralize rrweb-player's chrome. It renders a white .rr-player (background +
    // border-radius + drop-shadow — the stray "white frame") and scales/centers the
    // .replayer-wrapper with an inline `transform: scale(k)translate(-50%,-50%)` that
    // Svelte RE-APPLIES on every update (so setting element.style here is futile).
    // We film at the exact recorded viewport, so scale is already 1 — inject
    // !important rules into THIS document instead: they beat rrweb-player's
    // non-!important inline styles and survive its re-renders, pinning the page to
    // recW×recH, top-left, edge-to-edge, painted in the page's own background so no
    // seam shows.
    const chrome = document.createElement('style');
    chrome.textContent =
      `html,body{margin:0!important;padding:0!important;overflow:hidden!important;background:${pageBg}!important}` +
      `.rr-player{width:${recW}px!important;height:${recH}px!important;background:${pageBg}!important;` +
      `border-radius:0!important;box-shadow:none!important;float:none!important;overflow:hidden!important}` +
      `.rr-player__frame{width:${recW}px!important;height:${recH}px!important;border-radius:0!important;overflow:hidden!important;background:${pageBg}!important}` +
      `.replayer-wrapper{width:${recW}px!important;height:${recH}px!important;position:absolute!important;` +
      `top:0!important;left:0!important;margin:0!important;border-radius:0!important;transform:none!important;background:${pageBg}!important}` +
      `.rr-player iframe{width:${recW}px!important;height:${recH}px!important;border:0!important;border-radius:0!important;background:${pageBg}!important}`;
    document.head.appendChild(chrome);

    // Force-reveal content hidden by scroll-reveal animations (opacity:0 + transform
    // on AOS / framer-motion / IntersectionObserver): those never fire when we pause
    // and jump instead of playing, so neutralize the common hide states.
    const ensureReveal = () => {
      try {
        if (doc.querySelector('style[data-pepperly="reveal"]')) return;
        const st = doc.createElement('style');
        st.setAttribute('data-pepperly', 'reveal');
        st.textContent = [
          '[style*="opacity: 0"],[style*="opacity:0"]{opacity:1 !important;transform:none !important;}',
          // animation:none reverts entrance/scroll-reveal animations to their base
          // (visible) state — an !important opacity alone loses to a `backwards`-filled
          // keyframe animation (e.g. withvibe's .animate-fade-up hero) and to
          // scroll-timeline .reveal that never advances when we drive scroll.
          '[data-aos],[class*="fade"],[class*="reveal"],[class*="anim"],[class*="inview"],[class*="in-view"]{opacity:1 !important;transform:none !important;visibility:visible !important;animation:none !important;}',
          // SVG draw-on animations inside animated containers (e.g. withvibe .bb-anim):
          // strokes hide via stroke-dashoffset and text/fills via opacity:0 until the
          // draw/fade keyframes run — which they don't when we jump. Force them drawn.
          '[class*="anim"] path,[class*="anim"] circle,[class*="anim"] rect,[class*="anim"] line,[class*="anim"] polyline,[class*="anim"] polygon,[class*="anim"] ellipse,[class*="anim"] text{opacity:1 !important;stroke-dashoffset:0 !important;animation:none !important;}',
          '.aos-init,.aos-animate{opacity:1 !important;transform:none !important;animation:none !important;}',
          // our own recording pill (rrweb captured it as a mutation) — never in the video
          '[data-pepperly-rec]{display:none !important;}',
          // hide the replay's scrollbar (the gray strip on the right) — we drive
          // scrolling programmatically, the gutter is never needed. The viewport
          // scrollbar in Chromium is only caught when the pseudo targets html/:root;
          // a bare ::-webkit-scrollbar rule misses it (that's what leaked into the MP4).
          'html{scrollbar-width:none !important;-ms-overflow-style:none !important;}',
          'html::-webkit-scrollbar,:root::-webkit-scrollbar,body::-webkit-scrollbar,::-webkit-scrollbar{width:0 !important;height:0 !important;display:none !important;background:transparent !important;}',
        ].join('\n');
        doc.head && doc.head.appendChild(st);
      } catch { /* ignore */ }
    };
    ensureReveal();

    // Retroactive fallback: sessions captured before the pill carried a marker still
    // contain it. Remove any fixed-position node showing the recorder's own label.
    try {
      for (const el of doc.querySelectorAll('div')) {
        if (/Pepperly\s*—\s*recording/.test(el.textContent || '') &&
            (win.getComputedStyle(el).position === 'fixed')) {
          el.remove();
        }
      }
    } catch { /* ignore */ }

    const scrollNode = (mirror && mainId != null && mirror.getNode) ? mirror.getNode(mainId) : null;
    const isWin = !scrollNode || scrollNode.nodeType === 9 || scrollNode === doc.documentElement || scrollNode === doc.body;
    const scEl = () => (isWin ? (doc.scrollingElement || doc.documentElement) : scrollNode);
    const viewH = () => (isWin ? recH : scrollNode.clientHeight);
    const getY = () => scEl().scrollTop;
    const maxScroll = () => Math.max(0, scEl().scrollHeight - viewH());
    const setScroll = (y) => { if (isWin) win.scrollTo(0, y); scEl().scrollTop = y; };

    // Wait for the replay's web-fonts to actually load & APPLY before filming.
    // Fonts are declared via @font-face pointing at the origin site (rrweb keeps the
    // remote URL; it doesn't reliably inline them), and the browser only fetches a
    // face lazily when it's first used in layout — so document.fonts.ready can
    // resolve BEFORE a heading font has even started loading. Actively kick every
    // declared face, await them (capped), then settle a beat so swapped fonts
    // re-layout. Why it matters: a heading with a tight `word-spacing:-0.3em` tuned
    // for a wide monospace webfont collapses its spaces ("Shared AI" -> "SharedAI")
    // the moment it falls back to Arial.
    try {
      if (doc.fonts && typeof doc.fonts.forEach === 'function') {
        const loading = [];
        doc.fonts.forEach((f) => { try { loading.push(f.load()); } catch { /* ignore */ } });
        const settled = [doc.fonts.ready, ...loading].map((p) => Promise.resolve(p).catch(() => {}));
        await Promise.race([Promise.all(settled), wait(6000)]);
        await wait(350); // let late swaps re-layout before we start filming
      }
    } catch { /* ignore */ }

    // Draw the cursor + click ripples in the OUTER document, overlaid on the player.
    // The wrapper is pinned top-left at scale 1, so iframe coordinates map 1:1 to the
    // outer viewport — and crucially rrweb's goto() rebuilds only the iframe DOM, so
    // an overlay in the iframe would be wiped every step (no cursor, no ripples).
    const cursor = makeCursor(document);
    let curY = 0, cx = recW / 2, cy = recH * 0.5;
    setScroll(0);
    cursor.set(cx, cy);

    // Content is now painted at scroll 0 with fonts loaded — everything before this
    // (white shell, player mount, font loading) is filmed as a blank/white lead-in.
    // Mark the moment so the recorder can trim it off the front of the MP4.
    window.__PEPPERLY_READY = true;

    await wait(START_PAD_MS);

    for (const step of steps) {
      try { player.goto(step.off); } catch { /* ignore */ }
      ensureReveal();
      setScroll(curY);

      let targetY = curY, tx = cx, ty = cy, isClick = false;
      if (step.kind === 'click') {
        const node = mirror && mirror.getNode ? mirror.getNode(step.id) : null;
        const el = node && node.nodeType === 1 ? node : (node && node.parentElement);
        if (el && el.getBoundingClientRect) {
          const r0 = el.getBoundingClientRect();
          if (r0.width || r0.height) {
            // Sticky/fixed elements (e.g. a top nav) stay pinned no matter the
            // scroll — don't scroll to "center" them (that lurches the page and
            // sends the cursor to mid-screen while the nav stays at the top).
            let pos = 'static';
            try { pos = win.getComputedStyle(el).position; } catch { /* ignore */ }
            const pinned = pos === 'fixed' || pos === 'sticky';
            if (pinned) {
              targetY = curY;
            } else {
              // Only scroll when the target is near/off a viewport edge.
              const centerNow = r0.top + r0.height / 2;
              const absCenter = getY() + centerNow;
              const band = viewH() * 0.18;
              targetY = (centerNow < band || centerNow > viewH() - band)
                ? clamp(absCenter - viewH() * 0.5, 0, maxScroll())
                : curY;
            }
            // Measure the element's REAL on-screen position at the final scroll so
            // the cursor lands exactly on it — correct for sticky, fixed and in-flow.
            setScroll(targetY);
            const r = el.getBoundingClientRect();
            tx = clamp(r.left + r.width / 2, 8, recW - 8);
            ty = clamp(r.top + r.height / 2, 8, recH - 8);
            setScroll(curY);
            isClick = true;
          }
        }
        if (!isClick) continue;
      } else {
        targetY = clamp(step.y, 0, maxScroll());
      }

      const sy0 = curY, cx0 = cx, cy0 = cy;
      const dist = Math.abs(targetY - sy0);
      const dur = clamp((dist / PX_PER_SEC) * 1000, 500, 5000);
      await anim(dur, (e) => {
        setScroll(sy0 + (targetY - sy0) * e);
        cursor.set(cx0 + (tx - cx0) * e, cy0 + (ty - cy0) * e);
      });
      curY = targetY; cx = tx; cy = ty;

      if (isClick) await wait(CLICK_SETTLE_MS); // cursor dwells on the target
      await wait(DWELL_AFTER_MS);
    }

    // Advance to the final captured state so a nav-click's destination page (or any
    // late render) is actually shown — otherwise the walkthrough cuts off mid-
    // transition. Only when there's meaningful content after the last step; reset to
    // the top for the settled destination view.
    const endOff = EVENTS[EVENTS.length - 1].timestamp - EVENTS[0].timestamp;
    const lastStepOff = steps.length ? steps[steps.length - 1].off : 0;
    if (endOff > lastStepOff + 250) {
      try { player.goto(endOff); } catch { /* ignore */ }
      ensureReveal();
      curY = 0;
      setScroll(0);
      await wait(700); // let the destination render/settle
    }

    await wait(END_PAD_MS);
    window.__PEPPERLY_DONE = true;
  }

  main().catch((e) => fail(e && e.message ? e.message : e));
})();
