# Contributing to pepperly-engine

Thanks for your interest in contributing. This is the queue-backed service that
turns a URL into a narrated walkthrough video. It's the most involved of the
three Pepperly repositories — read the [README](README.md) for the pipeline
architecture before diving in.

## Getting started

```bash
npm install                     # also installs Playwright Chromium
cp .env.example .env            # set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN
docker run -p 6379:6379 redis   # or any Redis

npm run dev:worker              # consumes jobs from Redis (watch mode)
```

Jobs are enqueued by the `pepperly-app` API; for pipeline work you usually
don't need it — use the standalone runners below.

The fastest way to eyeball output without the queue:

```bash
npm run smoke -- https://example.com "emphasize the onboarding flow"
```

## Before you open a pull request

The engine runs TypeScript directly via [tsx](https://tsx.is) — there is no
build step, so type checking and linting are the gates:

```bash
npm run typecheck  # tsc --noEmit (strict)
npm run lint       # ESLint
npm run format     # Prettier: rewrite files in place
```

`npm run format:check` verifies formatting without writing; CI runs it, so run
`npm run format` before pushing.

## Coding standards

- **TypeScript, strict, ESM throughout.** Node 20+. Use `.js` extensions on
  relative imports (ESM resolution) as the existing code does.
- **No `any`** unless a boundary is genuinely untypable — comment why. Shared
  domain shapes live in `src/types.ts`; extend them rather than re-declaring.
- **Formatting is Prettier's job**, linting is ESLint's. Run them; don't
  hand-format.
- **Never weaken the security invariants.** Secrets must stay out of artifacts
  and logs, and the SSRF guard must stay in front of every user-supplied URL.
  See [SECURITY.md](SECURITY.md). If a change touches `src/security/` or
  credential handling, call it out explicitly in the PR.
- Keep the film pipeline stable. Changes to scout / screenplay / shoot affect
  video quality directly; prefer adding to the overlay/edit layer over
  rewriting the master path unless the change is the point.

## Pull request process

1. Fork and create a branch from `main` (e.g. `fix/ssrf-ipv6-range`).
2. Make your change with focused commits and a clear message.
3. Ensure `typecheck`, `lint`, and `format:check` pass. If you changed a
   pipeline stage, run `npm run smoke` against a real URL and note the result.
4. Open the PR against `main`, fill in the template, and link any related
   issue with `Closes #123`.

By contributing, you agree that your contributions are licensed under the
project's [MIT License](LICENSE). Please also read our
[Code of Conduct](CODE_OF_CONDUCT.md).
