# Editing layer — design

**Goal (governing):** let a paying customer edit their video _safely_ and _freely_, without us
re-running the whole pipeline on every small change — and ideally never re-running the full
video again. A customer who paid must **always** have a way to fix an issue by hand.

This document describes the model, what already exists, the gaps to close, and two fallbacks:
a built-in manual editor and an "I'll record it myself" path for sites automation can't enter.

---

## 1. Core principle: the video is a PROJECT, not a file

Every delivered `walkthrough.mp4` is the deterministic output of a **stack of artifacts**.
An edit re-derives from the _lowest layer it must touch_ and reuses everything above it
untouched. Almost every edit touches only the top layer.

```
  layer                         produced by      changing it costs            persisted as
  ─────────────────────────────────────────────────────────────────────────────────────────
  5  output video               edit encode      re-encode (cheap)            walkthrough.mp4
  4  edit decisions             cinematographer   re-render, NO reshoot        takes.json (manifest)
     (captions/zoom/EDL/music)  + manual editor
  ─────────────────────────────────────────────────────────────── "footage + decisions" line ──
  3  master footage             the SHOOT         reshoot (per-scene)          master.mp4
  2  screenplay (spine+decor)   screenplay stage  re-plan + reshoot affected   screenplay.json
  1  site bible (proven map)    the SCOUT         re-scout (avoid!)            site-bible.json
```

The dashed line is the important interface. **Layers 4–5 are pure post-production**: change a
caption, retime a cut, reposition a zoom — re-derive from `master.mp4 + takes.json`, no browser,
no Claude, no reshoot. Everything a human editor does day-to-day lives above the line.

All five layers are already persisted per job (see `run.js` → artifacts: `master.mp4`,
`takes.json`, `screenplay.json`, `site-bible.json`). Re-derivation never starts from scratch.

---

## 2. Edit tiers — what each change costs

| Tier  | Change                                                                                             | Re-derives from                                                  | Touches browser? | Today                                     |
| ----- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------- | ----------------------------------------- |
| **0** | caption text/timing/pos, zoom/highlight target & intensity, trim, cut, speed, freeze, music, title | `takes.json` → `editFilm`                                        | no               | **built** (`applyOps`)                    |
| **1** | the click/scroll/type itself was wrong → re-film ONE scene                                         | `screenplay.json` → `shootFilm(sceneRange)` → splice into master | yes, one scene   | **built** (`reshootJob` + `spliceMaster`) |
| **2** | add/remove/reorder scenes, change the flow                                                         | re-plan `screenplay.json` → reshoot only changed scenes          | yes, some scenes | partial                                   |
| **3** | the site itself changed                                                                            | re-scout                                                         | yes, full        | exists as a fresh run; avoid              |

The whole strategy is to **push every edit to the lowest tier possible**, default to Tier 0, and
make Tier 0 so cheap it's effectively instant. Tiers 1–2 splice at the master level so unaffected
scenes are never re-filmed. Tier 3 should be rare (only when the live site genuinely changed).

### What's already in the Tier-0 op vocabulary (`reedit.js applyOps`)

`setTitle`, `caption.setText`, `caption.setTiming`, `caption.add`, `effect.setIntensity`,
`effect.setTiming`, `effect.remove`, `time.setSpeed`, `time.cut`, `time.hold`, `time.trim`,
`time.reset`, `frame.zoom`. Each edit is applied to `takes.json`, re-rendered by `editFilm`, and
saved as a **new numbered version** (`versions.json`, undoable via `revertJob`).

---

## 3. "Never re-run the full video" — the gaps to close

The pieces above already avoid _reshoot_ for post edits. Two gaps remain before small changes are
truly instant and the manual fallback is real:

### 3a. Segment-cached rendering (make Tier 0 instant)

Today `editFilm` re-encodes the **entire** output even for a one-word caption change (~27s of
video re-encoded for a 4s scene's edit). Fix: render per-scene **segments** and concatenate by
stream-copy.

- Split the output timeline at scene boundaries; render each scene span to its own segment file,
  keyed by a hash of `(master range, overlays, EDL ops, geometry)` for that span.
- An edit invalidates only the segments whose key changed; unchanged segments are reused from
  cache and `concat`-copied (no re-encode). A caption tweak on scene 3 re-encodes ~4s, not ~27s.
- Net: Tier-0 edits become sub-second to a couple seconds — fast enough for an interactive editor.

### 3b. Complete the op vocabulary for a full manual editor

Add the ops a hand-editor needs that aren't yet covered: `caption.setPosition`/style,
`highlight.add`, `effect.move` (reposition a zoom/highlight box by dragging — write `boxFrac`
directly), `music.set`/`music.volume`, `scene.reorder` (Tier-0 when it's pure trim reordering of
the EDL; Tier-2 if it needs reshoot), `cursor.path` tweaks. All are manifest edits → `editFilm`,
no reshoot.

---

## 4. The manual fallback (the freedom layer) — two complementary things

A paying customer must never be trapped by "the AI won't do what I want." Two layers guarantee it:

### 4a. Built-in timeline editor over the SAME edit-decision list

A web editor that reads `takes.json` (scenes, effects, EDL, scene boundary timestamps the shoot
already records) and lets the user, by hand:

- edit/move/restyle captions, drag a zoom/highlight box and resize it, retime holds/cuts/speed,
  scrub and set in/out, swap or duck music.
- Every gesture emits a Tier-0 **op** (the same ops the AI emits) → `applyOps` → segment re-render
  → new version. Deterministic, instant (after 3a), fully undoable.

This is the key insight: **the AI editor and the human editor are the same engine.** The AI
produces ops; the human produces ops; both go through `applyOps` + versioning. Nothing the AI did
is locked — the human can override any of it without a re-run.

### 4b. Export to a real NLE (the ultimate escape hatch)

No built-in editor covers every need, so always let the customer take the project elsewhere:

- Export **raw footage** (`master.mp4`) + the decisions as a standard sidecar: captions as `.srt`,
  the timeline/overlays as `.otio` (OpenTimelineIO) or `.fcpxml`, so it drops into DaVinci
  Resolve / Premiere / Final Cut / CapCut.
- The customer who paid can always finish by hand in the tool they know. We render the master at
  full quality specifically so it survives as re-editable footage (this is why we keep
  `master.mp4` as an artifact, not just the final encode).

---

## 5. The "record it myself" fallback (when automation can't get in)

Some sites can't be filmed by the scout/shoot: a login the user won't hand us, bot/CAPTCHA
detection, aggressive anti-automation. Instead of failing, let the user **record the flow in their
own browser** (already logged in, as a real human) and have us polish it.

**The unifying trick:** the recording must produce the _same_ "footage + decisions" interface as
the shoot — `master.mp4` + a synthesized `takes.json` (+ a `screenplay.json`). Then **everything
above the line is shared**: AI polish, manual editor, NLE export, versioning all work identically.
The recording is just an alternate way to fill layer 3.

```
   automated path:   scout → screenplay → SHOOT ─┐
                                                  ├──→ master.mp4 + takes.json → edit / manual / export
   recorded path:    browser-extension RECORD ───┘   (synthesized from captured events + capture)
```

**Capture (extension / "record mode"):** screen/tab capture for the pixels, plus a structured
event log — clicks, inputs (values redacted), scrolls, route changes, timestamps, and the bounding
box of each interacted element. The user's real session means auth "just works"; we never receive
their credentials.

**Synthesize → polish:**

- Segment the recording into scenes at the captured navigation/interaction boundaries → build a
  `takes.json` with scene windows and the interacted-element boxes (the same fields the shoot
  records, including `boxFrac` for effects).
- Run the existing **decoration + edit** stages over it: captions in the brief's language, a zoom
  on the element the user clicked, smooth the scroll, trim dead time. Same `editFilm` output.
- The user lands in the **same editor** (§4a) and can hand-fix anything, or export (§4b).

This also de-risks launch: even when full automation fails on a site, the customer still gets a
polished, editable video — they just supplied the footage.

---

## 6. Security notes carried into editing

- **Credentials never persist.** Type-values resolved from the brief are filled at shoot time and
  must be redacted from `takes.json`/`screenplay.json` (already partial — finish it). The recorded
  path never sends us credentials at all (the user is logged in on their side).
- **Re-edit/reshoot endpoints inherit the SSRF guard** (`assertPublicUrl`) — a reshoot re-navigates
  the site, so it re-validates the URL like the original run.
- **Versioning is the safety net:** every edit (AI or human) is a new immutable version; `revertJob`
  restores any prior one. A customer can experiment freely and always roll back.

---

## 7. Suggested build order

1. **Segment-cached rendering (3a)** — unlocks "instant small edits"; biggest UX lever, no new UI.
2. **Editor op completeness (3b)** — fill the manual-editor op gaps; all server-side, testable.
3. **Built-in editor UI (4a)** — the freedom layer customers feel; rides on 1+2.
4. **NLE export (4b)** — small, high-trust escape hatch (srt + otio).
5. **Record-and-polish (5)** — extension + recording→`takes.json` adapter; the launch de-risker.

Tiers 1–2 (per-scene reshoot, re-plan) already work and need only to be surfaced in the editor as
"re-shoot this step" when a Tier-0 edit can't fix a functional problem.
