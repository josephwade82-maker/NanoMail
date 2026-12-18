#!/bin/sh
# Backward-compatible alias for the NanoMail smoke test.
# Usage: ./scripts/e2e-test.sh
set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
exec "$SCRIPT_DIR/smoke-test.sh" "$@"
