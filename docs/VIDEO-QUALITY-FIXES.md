# Video Quality Fixes — CTA-First, Tight Walkthroughs

## Problem (watched a smoke-test MP4 as a user)

The "quick tour, end on the signup button" brief failed structurally:

1. **Wasted opening** — 7s on a barely-perceptible zoom.
2. **Glitchy transition** — 3s heavy dark overlay that reads like a bug.
3. **Wrong axis** — 3s horizontal pan across feature cards on a _vertical_ landing
   page, breaking the mental model.
4. **Abandons the CTA** — visited the signup button at ~38s, then spent 5+ seconds
   on fade-to-black + outro logo card. Total: 49s for a "quick tour".

## Root cause

The producer (Claude author) prompt allowed long, outro-heavy specs: "25–40s
total … end on an outro". Nothing forced the CTA button to be the climax, capped
total duration tightly, or banned horizontal pans / dark-overlay captions.

## Fixes

1. **Author prompt rewrite** (`src/pipeline/author.js`, RULES section)
   - Total duration locked to **25–32s**.
   - Explicit beat order: value-prop → key feature → optional Examples/How-it-works
     → **end on the CTA button held for the final 3–4s** with a highlight pulse.
   - Outro is optional and at most 1s, only _after_ the button hold.
   - Ban dark-overlay full-frame captions (pill captions only).
   - Ban horizontal pans on vertical pages (scroll beats only).
   - Beat count target 8–14.

2. **Defensive reorder** (`src/pipeline/run.js`, `reorderOutroBeforeCTA`)
   - Safety net invoked each round after the spec is written. If an outro beat
     lands _after_ the most CTA-like click/highlight (matched by a signup/get-started
     regex, falling back to the last click/highlight), the outro is moved to just
     before the CTA beat and a warning is logged.

3. **Engine outro cap** (`src/engine/Engine.tsx`, `outro` case in `compile()`)
   - Outro `in`/`hold`/`out` each capped at 0.3s → ≤1.0s wall-clock total, so even
     a misbehaving spec can't bury the CTA under a long outro.

## How to verify

- Re-run the smoke test and watch the MP4: it should end on the CTA button held
  for the last few seconds, with any outro ≤1s before fade-out.
- Confirm the produced `walkthrough.spec.json` has the outro beat _before_ the
  CTA click/highlight (or no outro at all).
- Confirm total duration < 35s.
- Quick parse check: `node --check src/pipeline/author.js && node --check src/pipeline/run.js`.
