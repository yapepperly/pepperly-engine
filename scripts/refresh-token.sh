#!/usr/bin/env bash
# Refresh the worker's Claude OAuth token WITHOUT restarting the container.
#
# Claude Max access tokens rotate every few hours. The Claude CLI keeps the fresh
# one in the macOS Keychain; this script copies it into data/.claude-token, which
# run-worker.sh mounts into the container as CLAUDE_CODE_TOKEN_FILE. The engine
# re-reads that file before every Claude call (see pipeline/claude.js reloadToken),
# so a rotation lands mid-job with no restart and no 401s.
#
# Run manually, or on an interval via launchd (see run-worker.sh header).
set -euo pipefail

ENGINE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TOKEN_FILE="$ENGINE_DIR/data/.claude-token"

TOKEN="$(security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["claudeAiOauth"]["accessToken"])')"
if [ -z "${TOKEN:-}" ]; then
  echo "ERROR: could not read the Claude token from the Keychain (is the CLI logged in?)." >&2
  exit 1
fi

mkdir -p "$ENGINE_DIR/data"
# Write atomically so the container never reads a half-written token.
TMP="$(mktemp "$ENGINE_DIR/data/.claude-token.XXXXXX")"
printf '%s' "$TOKEN" > "$TMP"
chmod 600 "$TMP"
mv -f "$TMP" "$TOKEN_FILE"
echo "Token ${TOKEN:0:14}… written to $TOKEN_FILE"
