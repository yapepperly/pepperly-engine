# pepperly-engine

> The hosted product lives at **[pepperly.dev](https://pepperly.dev)**. Licensed under GNU AGPL v3.0 — see [LICENSE](LICENSE).

STANDALONE, queue-backed render worker that turns a URL and a short brief into
a narrated product walkthrough video. An AI scout explores the live site,
writes a screenplay, and a real browser is filmed executing it. TypeScript,
Node 20+, ESM throughout.

This repo has NO HTTP API — auth (JWT), quota/billing, and job submission live
in the `pepperly-app` monorepo (NestJS + Vite studio). The two services meet at
three shared surfaces:

1. **Redis / BullMQ** — the API enqueues, the worker consumes. Queues:
   `walkthrough` (heavy renders) and `pepperly-light` (co-pilot plan turns —
   one LLM call each, answered synchronously so chat never waits on a render).
2. **Postgres** — the API owns the schema + migrations (Prisma); the worker
   only PATCHES `reel` status/metadata (`prisma/schema.prisma` here models just
   that one table — run `prisma generate`, never `prisma migrate`).
3. **Object storage** (volume or R2/S3) — the worker writes artifacts
   (master/walkthrough MP4s, `takes.json`, versions, plan sessions); the API
   reads/streams them.

```
 studio --POST /jobs--> pepperly-app API (NestJS) --enqueue--> Redis / BullMQ
                    ^                                              |
               GET /jobs/:id                                  pull |
                    |                                        +-----+------+
                    +----------------------------------------| THIS repo  |  scale = replicas
                                                             +-----+------+
        scout --> screenplay --> shoot --> edit --> review --> upload
                                                        |
                                                 object storage --> videoUrl
```

## The film pipeline

Each walkthrough job runs four stages (see `src/pipeline/run.ts`):

1. **Scout** (`scout.ts`) — Playwright plus Claude explores the live site and
   writes the "bible": screens, sections, facts, and a verified route.
2. **Screenplay** (`screenplay.ts`) — turns the bible into a shot list: scenes,
   actions, camera moves, and captions, with continuity fixers.
3. **Shoot** (`shoot.ts`) — films each scene in a real Chrome window (virtual
   framebuffer in Docker, real screen on macOS) with a humanized cursor,
   recorded by ffmpeg. Produces a clean master plus a manifest (`takes.json`).
4. **Edit** (`edit.ts` and `overlays.ts`) — ffmpeg crop/trim plus rendered
   caption and highlight overlays. A visual reviewer (`reviewer.ts`) can then
   reframe or re-caption via targeted reshoots and re-edits.

Editing is tiered and artifact-driven: re-edits (`reedit.ts`) rewrite overlays
from the manifest without refilming; reshoots (`reshoot.ts`) refilm only the
scoped scenes and splice them into the master.

### Shoot modes

Selected per job or via `SHOOT_MODE`:

| Mode                | What it does                                                               |
| ------------------- | -------------------------------------------------------------------------- |
| `classic` (default) | The scripted scout, screenplay, shoot pipeline above                       |
| `studio`            | Plans the flow once headlessly, then records a deterministic scripted take |
| `agentic`           | Experimental one-session agentic shoot                                     |
| `wts`               | Delegates filming to an external walkthrough-studio service (`WTS_URL`)    |

Studio-mode guarantees (`src/pipeline/studio/`):

- **Secrets stay out of artifacts.** Typed credential values are scrubbed from
  `plan.json` / `screenplay.json` before they're written or uploaded, and log
  lines mask them. A field counts as sensitive when it's `type=password`, when
  the planner model flags it, or when its name matches the ID/PIN/token
  heuristic in `sensitive.ts` (covers e.g. government IDs typed into plain
  text inputs).
- **Pixelation tracks the field, not the take.** A redaction ends when its
  field leaves the screen (navigation, closed panel), so the blur never floats
  over later pages at stale coordinates.
- **Dead air is time-lapsed.** The recorder measures no-motion waits per scene
  (`deadSec`); the edit plays stretches ≥4s at 8× and remaps captions and
  redactions through the same time map.
- **Captions follow the brief's language**, and "show all X" briefs are planned
  as an item-by-item enumeration, not a single peek at the list.
- **The rendered MP4 is verified** (`verify.ts`): sampled frames go to the
  review model, which reports stray blur, wrong-language captions, parked
  error banners, or blank beats as `warnings` on the job result.
  `STUDIO_VERIFY=0` disables.

### Job types

The worker (`src/worker/index.ts`) dispatches by job name: `walkthrough`,
`edit`, `reshoot`, `import` (ingest a user recording as the master), `direct`
(natural-language edit), and `plan` / `plan-scout` (conversational planning
sessions).

## Run locally

```bash
npm install                     # also installs Playwright Chromium
cp .env.example .env            # set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN
docker run -p 6379:6379 redis   # or any Redis

npm run dev:worker              # consumes jobs from Redis (watch mode)
```

Jobs are enqueued by the `pepperly-app` API (`POST /jobs` there) — run that
stack alongside for the full flow. One-shot without the queue (fastest way to
eyeball output):

```bash
npm run smoke -- https://example.com "emphasize the onboarding flow"
```

## Development

The engine runs TypeScript directly via [tsx](https://tsx.is); there is no
build step. Type checking is a separate gate:

```bash
npm run typecheck    # tsc --noEmit, strict
npm run lint         # ESLint
npm run format       # Prettier: rewrite files in place
npm run format:check # Prettier: verify formatting (used in CI)
```

Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

Repo layout:

```
src/
  worker/       BullMQ worker: dispatches job types to the pipeline
  pipeline/     scout, screenplay, shoot, edit, review + re-edit tiers
  controller/   OS-level input drivers (macOS and Linux/Xvfb)
  storage/      volume and S3/R2 drivers behind one interface
  security/     SSRF guard for user-supplied URLs
  types.ts      shared domain types (bible, screenplay, manifest, ops)
scripts/        ad-hoc CLI runners for each stage (scout-test, shoot-test, ...)
```

## Deploy

Two images:

- `Dockerfile` — the generic worker (Playwright base image).
- `Dockerfile.shoot` — the film worker: Xvfb, xdotool, system Chromium and
  ffmpeg for real-screen recording.

Run the worker (`npm run worker`) against the same Redis, Postgres, and
storage env as the `pepperly-app` API. Scale by raising worker replicas and
keep `WORKER_CONCURRENCY=1`. See [DEPLOY.md](DEPLOY.md) for a full production
setup.

Default storage (`STORAGE_DRIVER=volume`) writes MP4s to a local dir the
`pepperly-app` API serves. Before scaling workers across nodes, switch to `r2`
or `s3` and fill the `S3_*` env; no code changes needed. See `src/storage/`.

## Related repos

- **pepperly-app** — the platform monorepo: NestJS API (auth, billing, job
  enqueue) + the Vite/React studio editor.
- **pepperly-extension** — the browser extension (screen recording + rrweb
  walkthrough capture).
- **pepperly-site** — the marketing site (Next.js).

## License

GNU AGPL v3.0, see [LICENSE](LICENSE).
