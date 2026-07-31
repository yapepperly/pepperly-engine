# Why the shoot derails on real multi-step flows — and what's missing

_Written 2026-07-02 after the idocs.kz login → B&B LTD → language-switch brief failed
across ~8 automated jobs (239, 85–90, 1), then succeeded on the first manual attempt
driven step-by-step by an agent. This documents the structural gap that separates the
two outcomes._

## The one-sentence diagnosis

**The pipeline splits "figure out the flow" (SCOUT — adaptive, live, looks at the page
and decides the next action) from "film the flow" (SHOOT — blindly replays a frozen
plan). All the intelligence lives in the first half; the half that actually produces the
video has none of it.** Every failure this brief hit traces back to that split.

A human — or an agent driving the browser directly — never separates the two. You decide
the next action _while looking at the result of the last one_. That single loop
(observe → act → verify → decide next) is exactly what the pipeline takes apart.

## The evidence

The scout IS an adaptive observe→act→verify loop (`scout.js:565 exploreAdaptively`): it
drives a real browser, asks an LLM for one next action given the live page + history,
does it, and verifies the page changed. It can even log in. **But its output is frozen
into a static plan** (`spine.js:17 buildSpine` → `screenplay.js:833 writeScreenplay`),
and from that point the action _sequence_ is locked: `buildSkeleton` locks functional
actions, the decorator may only add captions/zoom/pacing, and the shoot replays the
sequence — it "cannot add, drop, or reorder a click/type/navigate" (confirmed in
`shoot.js`; the only in-shoot adaptivity is re-resolving a target or a retry ladder for a
_single_ action, never a change to the plan).

Then look at what the scout actually proved for this brief (job 1's real `route`):

```
ok      click Войти
reveal  type ИИН / password
ok      click Продолжить          logged in
ok      click "B&B LTD"           entered the account
reveal  wait / scroll
blocked scroll "B&B LTD"
ok      click "B&B LTD"           clicked it again
blocked click "B&B LTD"          blocked
ok      click Документы
ok      click "B&B LTD"           AGAIN (step 13)
ok      navigate cabinet.idocs.kz step 14 — MAX_STEPS cap hit
```

The scout hit its 14-step cap while looping on the "B&B LTD" element and **never reached
the globe / language switcher** — the core of the brief. So the language-switch steps
were never a _proven, grounded_ part of the plan. Everything the shoot later did with the
globe was replaying ungrounded guesses (from co-pilot beats or the goal-judge), against
an icon-only control, on a live page the plan had never actually seen. Derail was
structural, not a bug.

Meanwhile the manual agent run (login → B&B LTD → globe → English → Kazakh → Russian,
each transition verified against the real on-screen text) completed in ~12 actions with
zero derails — because it never froze a plan; it looked at each screen and chose the next
step.

## What's missing, ranked

1. **Adaptive execution.** The stage that makes the video (shoot) cannot decide, insert,
   reorder, or skip a step based on what's actually on screen. When an unplanned
   account-picker appears, or a globe opens a dropdown, or the page is already in the
   target language — all _sequence-level_ decisions — the frozen plan has no answer and
   the shoot derails. The fix is to give the execution stage the same observe→act→verify
   loop the scout already has, holding the brief's goal, driving _one live session_ to
   completion with the camera on. The scout bible becomes a _prior/hint_ (grounding,
   screenshots, likely elements), not a script.

2. **Scout coverage isn't guaranteed to reach the goal.** `MAX_STEPS = 14`, plus stops on
   loop/stuck detection, plus headless DOM-only observation, plus run-to-run
   stochasticity, mean the "proven path" often does NOT cover the whole brief (job 1
   never reached the globe). And nothing downstream can add what the scout missed — the
   spine only contains what the scout proved. Repetitive tasks (switch through 3
   languages = globe→lang→globe→lang…) actively trip the loop/"same action 3×" detector.

3. **The live session is thrown away.** The scout logs in, proves the path, then closes
   its browser (`scout.js:906`). The shoot launches a fresh browser and re-does login,
   re-finds every element from stale grounding, on a stochastically-different live page.
   Every stage re-derives state, multiplying the failure surface. The manual run kept a
   single authenticated session throughout and never re-derived anything.

4. **Targeting is text/DOM-centric.** Icon-only controls (the globe language switcher)
   have no text to match, so grounding and live resolution both miss them; they were
   invisible until the vision fallback added this session — and the scout still can't
   reliably _prove_ them. Any real app toolbar (bell, gear, globe, avatar) hits this.

5. **Presentation is authored blind from intent, not from achieved state.** Captions are
   written at plan time from what the step _intends_ ("B&B LTD cabinet — fully loaded"),
   so when the flow falls short they assert things that aren't on screen — the video
   _lies_. (A caption-grounding gate was added this session; the deeper fix is to author
   captions from the proven live run.)

6. **The goal loop reshoots from scratch.** When a round is imperfect, the corrective
   round replans and refilms the whole thing rather than continuing forward from the live
   good state — throwing away a partially-correct run (and, before the monotonic-loop
   fix, sometimes replacing a good render with a broken one).

## The fix direction

Collapse the scout/shoot split. The robust core is a single agent loop that holds the
goal and drives one live browser session to completion — observe the real page, decide
the next action, do it, verify it changed as intended, adapt — recording throughout.
Cinematography (smooth cursor, zoom, captions) is applied _after_, grounded in what
actually happened, not baked into a plan made before the browser was ever driven.

The current scout already contains this loop. The change is to (a) let it run to the
brief's completion instead of a 14-step budget, (b) keep its session and its recording
as the take, and (c) demote the frozen screenplay to a hint for the cinematography pass.
This is precisely what the manual run did by hand, and why it worked on the first try.

```

```
