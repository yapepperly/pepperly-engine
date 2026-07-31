#!/usr/bin/env bash
# Recreate the headless Docker worker with a FRESH Claude OAuth token.
#
# The worker authenticates against your Claude Max plan via CLAUDE_CODE_OAUTH_TOKEN.
# Those access tokens rotate every few hours. The container therefore reads its
# token from a FILE (data/.claude-token via CLAUDE_CODE_TOKEN_FILE) that
# scripts/refresh-token.sh re-extracts from the macOS Keychain — the engine
# re-reads it before every Claude call, so rotations land without a restart.
# Keep the file fresh automatically with launchd (every 20 min):
#   launchctl load ~/Library/LaunchAgents/com.pepperly.claude-token.plist
#
# Usage:  ./scripts/run-worker.sh   (recreate the worker container)
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

"$ENGINE_DIR/scripts/refresh-token.sh"
TOKEN="$(cat "$ENGINE_DIR/data/.claude-token")"
echo "Using token ${TOKEN:0:14}… from Keychain."

docker rm -f reel-worker >/dev/null 2>&1 || true
docker run -d --name reel-worker \
  --add-host host.docker.internal:host-gateway \
  -e WORKER_CONCURRENCY=1 \
  -e KEEP_JOB_DIRS=1 \
  -e STORAGE_DRIVER=volume \
  -e STORAGE_DIR=/app/data/videos \
  -e REDIS_URL=redis://host.docker.internal:6379 \
  -e PUBLIC_BASE_URL=http://localhost:8790 \
  -e AUTHOR_MODEL=claude-sonnet-4-6 \
  -e REVIEW_MODEL=claude-sonnet-4-6 \
  -e MAX_REVIEW_ROUNDS=1 \
  -e RENDER_CONCURRENCY=2 \
  -e SHOOT_MODE=wts \
  -e WTS_URL=http://host.docker.internal:4000/api \
  -e CLAUDE_CODE_OAUTH_TOKEN="$TOKEN" \
  -e CLAUDE_CODE_TOKEN_FILE=/app/data/.claude-token \
  -v "$ENGINE_DIR/data:/app/data" \
  -v "$ENGINE_DIR/.jobs:/app/.jobs" \
  pepperly-shoot >/dev/null

sleep 3
echo "Worker: $(docker ps --filter name=reel-worker --format '{{.Status}}')"
