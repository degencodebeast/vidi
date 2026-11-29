#!/usr/bin/env bash
# The judge check: the replay (no network) plus read-only live checks (GET to the hosted host,
# JSON-RPC reads to Arc Testnet). No key, no .env, no write to the hosted host.
# Exit 1 on any FAIL; WAIT (unreachable, timeout, 429) is never a FAIL.
set -euo pipefail
cd "$(dirname "$0")/.."
exec env -i PATH="$PATH" HOME="${HOME:-/tmp}" \
  ${JUDGE_HOST:+JUDGE_HOST="$JUDGE_HOST"} ${JUDGE_RPC_URL:+JUDGE_RPC_URL="$JUDGE_RPC_URL"} \
  ${JUDGE_FALLBACK_RPC_URL:+JUDGE_FALLBACK_RPC_URL="$JUDGE_FALLBACK_RPC_URL"} ${JUDGE_RECEIPT:+JUDGE_RECEIPT="$JUDGE_RECEIPT"} \
  ${JUDGE_PAYEE:+JUDGE_PAYEE="$JUDGE_PAYEE"} ${JUDGE_AMOUNT_MINOR:+JUDGE_AMOUNT_MINOR="$JUDGE_AMOUNT_MINOR"} \
  node --disable-warning=ExperimentalWarning scripts/judge-check.ts "$@"
