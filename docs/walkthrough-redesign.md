# Pepperly Walkthrough Redesign — From Screencast to Demo

**Goal:** Stop producing slow camera pans over a static marketing page. Produce a 30-second "senior PM Loom": HOOK → SHOW IT WORKING → REVEAL OUTPUT → CTA, with real form typing, live site animations, fast cinematic moves, and a persistent guiding cursor.

The current pipeline freezes the page (`resolve.js:186-188`), only ever pans/zooms (`Engine.tsx:166-310`), and shows the cursor for ~1.5s during click beats only (`Engine.tsx:642-646`). Below is the concrete change set per the six axes.

---

## A. Detect and animate forms

### A.1 Capture form inputs (capture.js)

`capture.js:36-57` builds the outline from headings/clickables/links only — it never looks at inputs. Extend the `page.evaluate` block to also collect form fields. After the `links` collection (`capture.js:51-54`), add:

```js
const inputs = [...document.querySelectorAll('input,textarea,[contenteditable="true"]')]
  .filter(visible)
  .filter((el) => {
    const t = (el.type || '').toLowerCase();
    return !['hidden', 'checkbox', 'radio', 'submit', 'button', 'file', 'range'].includes(t);
  })
  .map((el) => ({
    tag: el.tagName.toLowerCase(),
    type: (el.type || 'text').toLowerCase(),
    placeholder: norm(el.placeholder || el.getAttribute('aria-label') || ''),
    name: el.name || el.id || '',
    maxLength: el.maxLength > 0 ? el.maxLength : null,
  }))
  .filter((i) => i.placeholder || i.name);
```

Return `inputs` from the evaluate, cap it (`capture.js:66-68`) with `outline.inputs = dedupe(outline.inputs, (i) => i.placeholder || i.name).slice(0, 8)`, and add `inputs: 8` to `MAX` at `capture.js:12`.

This gives the author a list like `{type:"url", placeholder:"Paste your URL", name:"url"}` so it knows _what_ a field is for and can write a believable value to type into it.

### A.2 Resolve form boxes (resolve.js)

`resolve.js:27-140` (`resolveInPage`) handles roles `card/content/section/click/link/text`. Add a new role `input`. When `role === 'input'`, query `input,textarea,[contenteditable]` and match on `placeholder`, `name`, `id`, or `aria-label` instead of `textContent` (form fields have no text content, so the current matcher at `resolve.js:112-136` will always miss them):

```js
if (role === 'input') {
  const els = [...document.querySelectorAll('input,textarea,[contenteditable="true"]')];
  const hit = els.find((el) => {
    const hay = norm([el.placeholder, el.name, el.id, el.getAttribute('aria-label')].join(' '));
    return hay.includes(needle);
  });
  if (!hit) return null;
  const b = docBox(hit);
  return { x: b.x, y: b.y, w: b.w, h: b.h };
}
```

Add `input` to the role enum in `specSchema.js:37` and `specSchema.js:64`. The resolved box stores the same `{x,y,w,h,snapshot}` shape, so `Engine.tsx box()` (`Engine.tsx:60-64`) reads it unchanged. Also store the field's `placeholder`/`type` in the resolved target record (`resolve.js:202-207`) so the engine can render a realistic caret position.

### A.3 Teach the author (author.js)

Add to the ENGINE CONTRACT block (`author.js:16-28`) a `type` beat (full schema in §C) and to the TARGETS block (`author.js:29-34`) the new `input` role. Pass `inputs` into the prompt at `author.js:65-70` so Claude sees the available fields:

```js
{ headings: outline.headings, clickables: outline.clickables,
  links: outline.links, inputs: outline.inputs }
```

Prompt instruction: _"If the page has a URL/search/email/comment field, add a `type` beat early (during SHOW IT WORKING) that types a realistic value into it — e.g. for a URL field type the product's own marketing URL, for a search field type a plausible query. This is the single most important beat: it shows the viewer what they would actually do."_

---

## B. Stop freezing site animations (resolve.js)

The killer line is `resolve.js:187`:

```js
content: `.reveal,[class*="reveal"],[data-reveal]{opacity:1!important;transform:none!important;animation:none!important;}*{transition:none!important;}`;
```

The `*{transition:none!important;}` clause is global — it kills _every_ CSS transition and (combined with the reveal rule) makes the page feel dead. But note an important constraint: **`resolve.js` captures a single static full-page PNG** (`resolve.js:216`). The screenshot itself can never contain motion — animation has to be re-created in the engine. So "unfreezing" here means two things:

1. **Capture the animations at their lively mid-state, not a dead end-state.** Replace the global freeze with a _targeted_ one that only neutralizes load-entrance reveals (so content is present in the shot) but leaves looped/hover/decorative styling at its natural rendered appearance:

```js
await page.addStyleTag({
  content: `
  .reveal,[class*="reveal"],[data-reveal],[class*="fade-in"],[data-aos]{
    opacity:1!important;transform:none!important;
  }
  /* freeze only entrance transitions, keep the rest of the visual state intact */
  *{animation-play-state:paused!important;}
`,
});
```

We pause animations (so the frame is deterministic) rather than `animation:none` (which can snap elements to an un-styled base state), and we drop the global `transition:none`. Entrance reveals are forced visible; hover/looped styling is captured as-rendered.

2. **Re-introduce liveliness in the engine, not the capture.** True motion (hero loops, carousel advance, the typing itself) is added back as engine overlays — the `type`/`hover`/`drift` cursor beats (§C, §D) and the typing caret are what make the _video_ feel alive, layered over the still PNG. This is the realistic path given the single-screenshot architecture; a future option is capturing a short WebM per page, but that is out of scope for this plan.

Net effect of B: the captured page looks fully-loaded and styled (no half-faded reveals), and the _perception_ of life comes from cursor motion + typing + faster cuts.

---

## C. New beat types

All new beats flow through the existing `sec()` tempo helper (`Engine.tsx:48`) and are added as `case` arms in the `compile()` switch (`Engine.tsx:168`). Add each new `type` string to the enum at `specSchema.js:51`.

### C.1 `type` — typing into a form field

**Spec:** `{ target:"<input target>", text:"pepperly.dev", cps?:20, settle?:0.4, camera?:true, cameraPad?:140 }`

- `target` resolves to an `input`-role box.
- `text` is the string to type.
- `cps` = characters per second (default 20 → 50ms/char, matches the brief).
- `camera:true` (default) pushes the camera to frame the field before typing, reusing the `fitScale`/`pushCam` logic from the `highlight` beat (`Engine.tsx:267-278`).

**Compile (`Engine.tsx`, new case):** push a camera move to frame the field (same as `highlight` at `Engine.tsx:270-279`), then emit a new `TypeEvent` onto a `typings[]` array and advance `f` by the typing duration:

```ts
type TypeEvent = {
  fStart: number;
  fEnd: number; // typing window
  target: string;
  text: string;
  cps: number;
  snapshot: string;
};
// inside compile():
const chars = p.text.length;
const typeDur = sec(chars / (p.cps ?? 20));
holdCam(sec(0.2)); // settle on field
typings.push({
  fStart: f,
  fEnd: f + typeDur,
  target: p.target,
  text: p.text,
  cps: p.cps ?? 20,
  snapshot: curSnapshot,
});
holdCam(typeDur + sec(p.settle ?? 0.4));
```

**Render (new `TypeOverlay` component):** position over the field box via `boxToScreen` (`Engine.tsx:387-397`, same machinery highlights use). Visual recipe:

- Compute `shown = clamp(floor((f - fStart) / FPS * cps), 0, text.length)` characters.
- Draw the substring `text.slice(0, shown)` left-aligned inside the field box, font-size scaled to `box.h * 0.45`, color `#0b1220` (or sampled neutral), font `Inter`.
- **Character pop-in:** the newest character animates from `scale(0.7)`, `opacity 0` → `scale(1)`, `opacity 1` over 80ms (an `out` ease). Gives a subtle "key press" feel.
- **Caret blink:** a 2px vertical bar at the end of the shown text, height `box.h * 0.5`. Blink via `Math.floor((f / FPS) * 2) % 2` (2Hz, on/off). The caret stays solid _while_ a character was just added (no blink during active typing), then resumes blinking once `shown === text.length`.
- The persistent cursor (§D) is set to its `typing` state and parked at the bottom-right of the field for the duration.

Visually: characters appear left-to-right at 50ms each, each popping in, with a blinking I-beam caret trailing them — exactly like a person typing into the box.

### C.2 `hover` — cursor drifts to an element and pauses

**Spec:** `{ target:"<target>", dwell?:0.6, cursorMove?:0.5, camera?:false }`

**Compile:** emit a `CursorEvent`-like record but with no pulse and no fade/navigation (unlike `click` at `Engine.tsx:213-248`). Reuse the cursor move easing. The element gets a transient hover affordance:

```ts
hovers.push({
  fStart: f,
  fArrive: f + sec(p.cursorMove ?? 0.5),
  fEnd: f + sec(p.cursorMove ?? 0.5) + sec(p.dwell ?? 0.6),
  target: p.target,
  snapshot: curSnapshot,
});
holdCam(sec(p.cursorMove ?? 0.5) + sec(p.dwell ?? 0.6));
```

**Render:** drives the persistent cursor (§D) to the target center; on arrival, draw a soft 1px-glow outline around the target box (lighter than the `highlight` ring at `Engine.tsx:490-506`) to read as a hover state.

### C.3 `drift` — pure eye-guidance move, no target, no click

**Spec:** `{ from?:[x,y], to:[x,y], duration?:0.7, ease?:"inOut" }` (screen-space coordinates 0–VW / 0–VH).

**Compile:** emit a `DriftEvent { fStart, fEnd, from, to, ease, snapshot }`; `holdCam(sec(duration))`. No camera move, no overlay — just cursor motion.

**Render:** the persistent cursor follows a **smooth arc**, not a straight line. Use a quadratic Bézier with a control point offset perpendicular to the `from→to` vector by ~12% of the segment length, so the path curves like a real hand movement:

```ts
const t = ease(progress);
const cx = midX + perpX * 0.12 * len; // control point
const cy = midY + perpY * 0.12 * len;
const x = (1 - t) ** 2 * from[0] + 2 * (1 - t) * t * cx + t ** 2 * to[0];
const y = (1 - t) ** 2 * from[1] + 2 * (1 - t) * t * cy + t ** 2 * to[1];
```

### C.4 Faster zoom defaults

Change the `zoom` case defaults (`Engine.tsx:195-210`) to roughly half (see §E for the full table): `in 0.9→0.5`, `fitHold 1.0→0.5`, `pushDur 1.3→0.7`, `pushHold 1.3→0.6`, `out 0.9→0.5`.

---

## D. Persistent cursor

Today the cursor only exists during `click` beats (`CursorClick`, `Engine.tsx:512-561`; rendered at `Engine.tsx:642-646`). Replace it with a **single global cursor** that is present on every frame and whose position/state is derived from a unified, compiled cursor track.

### D.1 Unified cursor track

In `compile()`, instead of separate `cursors[]`, build one ordered `cursorTrack: CursorSegment[]` where each beat that moves the cursor (`click`, `hover`, `drift`, `type`) contributes a segment, and gaps between segments are filled with an idle "rest" position (carry the last position forward). Each segment carries a `state`:

```ts
type CursorState = 'default' | 'hover' | 'typing' | 'clicking' | 'dragging';
type CursorSegment = {
  fStart: number;
  fEnd: number;
  from: [number, number]; // screen px (resolved at compile or render)
  to: [number, number] | { target: string }; // box-anchored or absolute
  state: CursorState;
  ease: string;
  snapshot: string;
  pulse?: { fStart: number; fEnd: number }; // click ring window
};
```

Between explicit segments, insert a low-amplitude idle **drift** so the cursor is never frozen (a 6px lazy circular wander, period ~3s) — this is the "alive" feel without distracting motion.

### D.2 Single `<Cursor>` component

One component reads `useCurrentFrame()`, finds the active segment in `cursorTrack`, resolves any box-anchored target via `boxToScreen` (`Engine.tsx:387-397`), and renders the arrow. Per-state visuals:

- **default:** white arrow (existing SVG, `Engine.tsx:554-558`).
- **hover:** arrow + faint contact ring (12px, 30% opacity) under the tip.
- **typing:** swap the arrow for an **I-beam** glyph parked at the field; the caret is drawn by `TypeOverlay`.
- **clicking:** existing pulse ring (`Engine.tsx:544-553`) + the press dip (`Engine.tsx:540`).
- **dragging:** arrow with a small grabbed-dot; reserved for future carousel-drag beats.

Smooth the position with the segment's ease (default `out`, `Engine.tsx:53`) and arc per §C.3. Render it once, after overlays, at `zIndex:70` — replacing the `TIMELINE.cursors.map` block at `Engine.tsx:642-646`. Because it is always mounted, the eye always has a guide.

---

## E. Speed / pacing defaults

The current defaults are all roughly 2× too slow. New defaults (apply in the relevant `compile()` cases and enforce in the author prompt). Note `tempo` is also a global multiplier (`Engine.tsx:23`, `author.js:40`) — drop it from `1.3` to `1.0` so per-beat values are honest.

| Beat / prop          | Current | New | Where                           |
| -------------------- | ------- | --- | ------------------------------- |
| `tempo`              | 1.3     | 1.0 | `author.js:40`, `Engine.tsx:23` |
| `scroll.duration`    | 2.0     | 0.9 | `Engine.tsx:171`                |
| `scrollTop.duration` | 1.3     | 0.7 | `Engine.tsx:176`                |
| `zoom.in`            | 0.9     | 0.5 | `Engine.tsx:195`                |
| `zoom.fitHold`       | 1.0     | 0.5 | `Engine.tsx:196`                |
| `zoom.pushDur`       | 1.3     | 0.7 | `Engine.tsx:206`                |
| `zoom.pushHold`      | 1.3     | 0.6 | `Engine.tsx:207`                |
| `zoom.out`           | 0.9     | 0.5 | `Engine.tsx:210`                |
| `click.cursorMove`   | 1.0     | 0.5 | `Engine.tsx:218`                |
| `click.hold`         | 1.0     | 0.5 | `Engine.tsx:246`                |
| `highlight.cameraIn` | 0.6     | 0.4 | `Engine.tsx:268`                |
| `highlight.dwell`    | 1.4     | 0.7 | `Engine.tsx:282`                |
| `caption.dwell`      | 1.5     | 0.8 | `Engine.tsx:252`                |

Keep the cinematic ease curves at `Engine.tsx:51-56` — fast does not mean linear. Pans use `out` (snappy arrival), pushes use `inOut`. Author prompt (`author.js:39-55`) gains: _"Default pacing is FAST. Pans 0.4–0.8s, holds 0.4–0.8s. The whole video is 28–32s and should feel energetic, like a 30s Loom — never a slow gallery."_

---

## F. Storytelling structure

Replace the current BEAT ORDER block (`author.js:44-49`) with a four-act template. The author prompt should enforce this act structure and the per-act budgets.

### The four acts (~30s total)

**1. HOOK (3–5s) — grab attention with motion.**
Open _mid-action_, not on a static headline. Drift the cursor across the hero (`drift` beat) while a punchy caption states the value prop, then a fast zoom into the hero. The viewer should sense "something is happening here" within the first second.

- Beats: `drift` → `zoom`(hero, fast `in`) → `caption` (the one-line pitch).

**2. SHOW IT WORKING (8–12s) — real interaction.** _The heart of the video._
This is where the `type` beat lives. Cursor `hover`s the primary input, then `type`s a realistic value (a URL into a URL field, a query into search). Then a quick `scroll`/`zoom` to a feature section with a `hover` over an interactive control. This act _demonstrates_ the product instead of describing it.

- Beats: `hover`(input) → `type`(input, realistic text) → `scroll`(feature) → `hover`(control) → `caption`.

**3. REVEAL THE OUTPUT (4–6s) — show what the user gets.**
Scroll/zoom to the "Examples", "How it works", or results section (the brief's existing rule, `author.js:47`). Frame the output with a `zoom` + `highlight`. Caption: "Here's what you get."

- Beats: `scroll`(output section) → `zoom`/`highlight` → `caption`.

**4. CTA (2–3s) — land on the button.**
Unchanged in spirit from `author.js:48-49`: drift cursor to the primary CTA, `highlight` ring-pulse + concurrent caption ("Try it free"), end on it. Optional ≤1s outro (`Engine.tsx:292-306`) after the hold. The CTA stays the last interactive element.

- Beats: `drift`(CTA) → `highlight`+`caption`(concurrent) → optional `outro`.

### Prompt enforcement

Rewrite `author.js:44-52` to:

- Name the four acts and their second-budgets explicitly.
- _"Act 2 MUST contain at least one `type` beat if the page has any text input. Find a URL/search/email/comment field and type a realistic value into it."_
- _"Use `drift` beats to move the cursor between sections so the viewer's eye is always led."_
- Keep total beats at 10–16 (slightly up from `author.js:52`'s 8–14, since `type`/`hover`/`drift` are cheap, short beats).
- Keep the "CTA is last, captions are small pills" rules (`author.js:48-50`).

### Why this works

A senior PM doing a Loom doesn't narrate a brochure — they _do the thing_: paste a URL, click generate, point at the result, say "try it." The four-act structure plus the `type`/`hover`/`drift` beats and the persistent cursor turn the output from a passive screencast into an active demonstration, in the same 30-second budget.
