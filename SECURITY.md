# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security vulnerabilities.

Report privately through GitHub's
[security advisories](https://github.com/pepperly/pepperly-engine/security/advisories/new),
or email **yariv@pepperly.dev**. Include:

- a description of the issue and its impact,
- steps to reproduce (a proof of concept if you have one), and
- any affected versions or configuration.

We aim to acknowledge reports within 3 business days and to ship a fix or
mitigation for confirmed issues as quickly as is practical. We'll credit you in
the advisory unless you prefer to stay anonymous.

## Supported versions

This project is pre-1.0 and moves quickly. Security fixes land on `main`; we do
not backport to older tags. Run against the latest `main` for the current fixes.

## Security-relevant design notes

The engine drives a real browser against user-supplied URLs and handles
credentials, so a few areas are security-sensitive by design:

- **SSRF protection.** User-supplied URLs are validated before the browser
  visits them (`src/security/`). Requests to private, loopback, and
  link-local address ranges are blocked. If you find a bypass, please report
  it privately.
- **Secret handling.** Typed credential values (passwords, tokens, IDs flagged
  as sensitive) are scrubbed from pipeline artifacts (`plan.json`,
  `screenplay.json`) and masked in logs before anything is written or uploaded.
  In the rendered video these fields are pixelated. Report any case where a
  secret leaks into an artifact, log line, or the final MP4.
- **Auth and billing live in `pepperly-app`.** This repo has no HTTP API; it
  trusts jobs that arrive on the Redis queue. Keep the queue and database
  private to your network — anyone who can enqueue can drive a browser.
  Claude credentials (`ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN`) must
  be kept secret; never commit them. See `.env.example`.

## What is out of scope

- Vulnerabilities in third-party dependencies that already have a public
  advisory and a released fix — please just update the dependency.
- Findings that require a compromised host, physical access, or a
  self-XSS-style attack against the reporter's own session.
