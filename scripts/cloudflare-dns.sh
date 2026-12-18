#!/bin/sh
# Runs one Cloudflare DNS sync inside the running NanoMail container.
# Usage: ./scripts/cloudflare-dns.sh
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)

if ! command -v docker >/dev/null 2>&1; then
  echo "error: docker is required" >&2
  exit 2
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "error: docker compose (v2) is required" >&2
  exit 2
fi

cd "$REPO_ROOT"
docker compose exec -T mailserver node /usr/local/bin/cloudflare-dns.mjs --once
