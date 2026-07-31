# Deploying Pepperly

Everything ships as Docker images, so this runs on any container host — a single
VM with Docker Compose, a Kubernetes cluster, Fly.io, Render, Railway, ECS, etc.
A production deployment is five services plus two managed data stores:

| Service           | Image / source                        | Start                              | Notes                                                                       |
| ----------------- | ------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------- |
| **postgres**      | managed Postgres or `postgres` image  | —                                  | provides `DATABASE_URL`                                                     |
| **redis**         | managed Redis or `redis` image        | —                                  | provides `REDIS_URL`                                                        |
| **api**           | `pepperly-app/apps/api` (NestJS)      | `npm run start:prod -w apps/api`   | runs `prisma migrate deploy`, then the API; healthcheck `GET /health`       |
| **engine-worker** | `pepperly-engine` (`Dockerfile`)      | `npm run worker`                   | the CPU/RAM-heavy renderer; scale by replicas, keep `WORKER_CONCURRENCY=1`  |
| **studio**        | `pepperly-app/apps/studio`            | (static)                           | Vite SPA; needs `VITE_ENGINE_URL` (the API origin) at **build** time        |
| **site**          | `pepperly-site` (`Dockerfile`)        | (image default)                    | Next.js marketing                                                           |

The API lives in the **pepperly-app monorepo**; this repo builds ONLY the
worker image. Only the API runs migrations — the worker's Prisma client is
`generate`-only against its one-table schema.

## Domains

Auth is a stateless JWT in the `Authorization` header (media URLs carry it as
`?token=`), so the API and studio do NOT need to share a parent domain — plain
CORS is enough:

- site → `pepperly.dev`
- studio → `app.pepperly.dev` (build arg `VITE_ENGINE_URL=https://api.pepperly.dev`)
- api → `api.pepperly.dev` with `CORS_ORIGINS=https://app.pepperly.dev,https://pepperly.dev`

## Required env

See each package's `.env.example`. Minimum for production:

- **api**: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (`openssl rand -hex 32`),
  `CORS_ORIGINS`, storage env (must match the worker's)
- **engine-worker**: `DATABASE_URL`, `REDIS_URL`,
  `ANTHROPIC_API_KEY` (or `CLAUDE_CODE_OAUTH_TOKEN`), storage env

## Stripe billing (optional; off until keys are set)

1. In Stripe (test mode first), create three recurring products/prices: **Starter**, **Pro**, and **Business**.
2. On the **api** set `STRIPE_SECRET_KEY`, `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_BUSINESS`,
   and `QUOTA_FREE/QUOTA_STARTER/QUOTA_PRO/QUOTA_BUSINESS`.
3. Add a Stripe webhook to `https://api.pepperly.dev/api/billing/webhook`;
   put its signing secret in `STRIPE_WEBHOOK_SECRET`.
4. Studio Billing then shows Upgrade/Manage; the quota is enforced at video creation.

Local: `stripe listen --forward-to localhost:8080/api/billing/webhook`.

## Storage

Default `volume` is single-node only — and now that the API and worker are
separate deployables, the volume driver requires them to share the SAME volume
(fine on one VM with a bind mount; not on a PaaS). For production use **R2/S3**
(`STORAGE_DRIVER=r2` + `S3_BUCKET/ENDPOINT/ACCESS_KEY_ID/SECRET_ACCESS_KEY/S3_PUBLIC_BASE_URL`)
so artifacts survive redeploys and are shared across worker replicas.

> **Known limitation:** with the volume driver, `/videos/*` streams through the
> API and is ownership-checked. With R2, video URLs point straight at the
> bucket/CDN and bypass that check — so a public R2 bucket makes videos
> world-readable by URL. For private videos on R2, serve them through a signed-URL
> or an API proxy route (not yet implemented).

## Cutover

Run once, after the DB is migrated and before opening signups, to clear the old
anonymous videos: `npm run wipe:reels -- --yes` (volume driver; for R2 empty the
bucket prefix from the console).

## CI

Each repo has `.github/workflows/ci.yml` (typecheck + build on PR/push to main).
Wire your host to the `main` branch of each repo for deploy-on-merge, or build and
push the images from CI.
