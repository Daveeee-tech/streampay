#!/usr/bin/env bash
# =============================================================================
# check_wasm_size.sh — size gate for BOTH contract Wasms (core + admin).
#
# CI's contract job gates only the core binary inline in ci.yml; the admin
# contract (stream_admin.wasm) grew a template-registry surface in #788
# with no budget at all. This script is the shared gate: it enforces the
# Soroban 128 KiB protocol ceiling plus a per-contract budget for each
# artifact, so the admin surface cannot silently bloat past deployability.
#
# Usage:
#   bash scripts/check_wasm_size.sh [core_wasm] [admin_wasm]
#   bash scripts/check_wasm_size.sh --self-test
#
# Budgets (KiB, overridable for a deliberate, reviewed bump):
#   WASM_SIZE_BUDGET_KB        core  (default 127, mirrors ci.yml)
#   ADMIN_WASM_SIZE_BUDGET_KB  admin (default 120; 98,564 B pre-#788,
#                              103,430 B with the template registry,
#                              119,410 B after batch creation, templates
#                              and hook registration moved here from core)
#
# Wiring: `npm run wasm:size`, and scripts/deploy_testnet.sh runs it after
# building both artifacts. Adding it to the CI contract job (which today
# builds only the core Wasm) needs a workflow edit; until then this gate
# runs locally and at deploy time. See docs/WASM_SIZE.md.
# =============================================================================

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROTOCOL_LIMIT=131072 # Soroban refuses contract code above 128 KiB.

check_one() {
  local label="$1" wasm="$2" budget_kb="$3"
  if [ ! -f "$wasm" ]; then
    echo "::error::${label} Wasm not found at ${wasm} — build it first (stellar contract build)."
    return 1
  fi
  local size budget
  size=$(stat -c '%s' "$wasm" 2>/dev/null || stat -f '%z' "$wasm")
  budget=$((budget_kb * 1024))
  if [ "$size" -gt "$PROTOCOL_LIMIT" ]; then
    echo "::error::${label} ${wasm} is ${size} bytes, over the Soroban contract-code limit of ${PROTOCOL_LIMIT} bytes. This build cannot be deployed; remove contract surface (see docs/WASM_SIZE.md), do not raise a budget."
    return 1
  fi
  if [ "$size" -gt "$budget" ]; then
    echo "::error::${label} ${wasm} is ${size} bytes, over the ${budget_kb} KiB budget (${budget} bytes). Check for dependency/interface bloat or bump the budget deliberately in scripts/check_wasm_size.sh + docs/WASM_SIZE.md."
    return 1
  fi
  echo "${label} Wasm size ${size} bytes is within the ${budget_kb} KiB budget ($((budget - size)) bytes headroom)."
}

if [ "${1:-}" = "--self-test" ]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  head -c 1024 /dev/zero >"$tmp/small.wasm"
  head -c 200000 /dev/zero >"$tmp/huge.wasm"
  check_one "self-test small" "$tmp/small.wasm" 127 >/dev/null
  if check_one "self-test huge" "$tmp/huge.wasm" 127 >/dev/null 2>&1; then
    echo "self-test FAILED: oversized artifact passed the gate"
    exit 1
  fi
  if check_one "self-test missing" "$tmp/nope.wasm" 127 >/dev/null 2>&1; then
    echo "self-test FAILED: missing artifact passed the gate"
    exit 1
  fi
  echo "check_wasm_size self-test passed (small ok, oversized and missing rejected)."
  exit 0
fi

CORE_WASM="${1:-$REPO_ROOT/target/wasm32v1-none/release/streampay_contract.wasm}"
ADMIN_WASM="${2:-$REPO_ROOT/target/wasm32v1-none/release/stream_admin.wasm}"

status=0
check_one "core" "$CORE_WASM" "${WASM_SIZE_BUDGET_KB:-127}" || status=1
check_one "admin" "$ADMIN_WASM" "${ADMIN_WASM_SIZE_BUDGET_KB:-120}" || status=1
exit "$status"
