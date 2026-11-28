#!/usr/bin/env bash
# The one-command check. Runs the backend with the fake Telegram port, no keys, no network and no
# .env, drives it through the stand-in spender, and prints one PASS or FAIL line per row.
# Exits non-zero on any FAIL.
set -euo pipefail
cd "$(dirname "$0")/.."
exec env -i PATH="$PATH" HOME="${HOME:-/tmp}" node scripts/replay.ts "$@"
