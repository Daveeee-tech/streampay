#!/usr/bin/env bash
# Canary checks for a just-deployed contract. A non-zero exit is a rollback
# trigger — the workflow turns it into the rollback job (see
# docs/CANARY_RUNBOOK.md). The three checks are deliberately cheap and
# chain-truth-based:
#
#   1. schema continuity — the interface the chain is serving matches the
#      promoted interface hash (catches a wrong-Wasm deploy);
#   2. liveness — a read call returns, whether with data or the typed
#      `StreamNotFound` (#1) error, proving the host answers;
#   3. economics — a provided smoke stream's `available` is non-negative and
#      does not decrease across two reads (catches broken accrual / a wrong
#      token wiring).
#
# From #441 on, StreamPay ships TWO contracts. Set ADMIN_CONTRACT_ID to run
# the same schema-continuity + liveness checks against the admin contract
# (schema baseline: deployments/interface/<env>.admin.sha256; liveness read:
# `governance_is_initialized`, a pure view — any response proves the host
# answers). The economics check is core-only: the admin holds no escrow.
#
# Usage: scripts/canary_check.sh <env> <contract-id> [--mock]
# Env: SMOKE_STREAM_ID (optional) — a stream id to read for check 3.
#      ADMIN_CONTRACT_ID (optional) — admin contract id to canary as well.
. "$(dirname "$0")/lib.sh"

env_name="${1:?usage: canary_check.sh <env> <contract-id> [--mock]}"
contract_id="${2:?usage: canary_check.sh <env> <contract-id> [--mock]}"
mode="${3:-}"

if [ "$mode" = "--mock" ]; then
  say "MOCK canary for $env_name ($contract_id) — no chain calls"
  echo "canary[1/3] schema continuity: OK (mocked)"
  echo "canary[2/3] liveness: OK (mocked)"
  echo "canary[3/3] economics: OK (mocked)"
  if [ -n "${ADMIN_CONTRACT_ID:-}" ]; then
    echo "canary[admin 1/2] schema continuity: OK (mocked)"
    echo "canary[admin 2/2] liveness: OK (mocked)"
  fi
  echo "canary: PASS (mocked)"
  exit 0
fi

network="$(network_for "$env_name")"
require stellar

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# --- 1. schema continuity ---------------------------------------------------
say "Canary 1/3 — on-chain interface matches the promoted schema"
stellar contract info interface --contract-id "$contract_id" --network "$network" --output json \
  > "$tmp/onchain.json" || die "could not read the on-chain interface"
canonicalize_json "$tmp/onchain.json" "$tmp/onchain.canon.json"
onchain_hash="$(sha256sum "$tmp/onchain.canon.json" | awk '{print $1}')"
baseline="$REPO_ROOT/deployments/interface/${env_name}.sha256"
if [ -f "$baseline" ]; then
  expected="$(cat "$baseline")"
  [ "$onchain_hash" = "$expected" ] \
    || die "on-chain interface $onchain_hash != promoted $expected (wrong Wasm deployed?)"
  echo "canary[1/3] schema continuity: OK ($onchain_hash)"
else
  warn "no promoted baseline for '$env_name' — skipping interface comparison"
  echo "canary[1/3] schema continuity: SKIPPED (no baseline)"
fi

# --- 2. liveness ------------------------------------------------------------
say "Canary 2/3 — read call (liveness)"
set +e
stellar contract invoke --id "$contract_id" --network "$network" -- available --stream_id 1 \
  > "$tmp/read.log" 2>&1
rc=$?
set -e
if grep -q "Error(Contract, #1)" "$tmp/read.log"; then
  echo "canary[2/3] liveness: OK (responding; StreamNotFound #1 for stream 1)"
elif [ "$rc" -eq 0 ]; then
  echo "canary[2/3] liveness: OK"
else
  cat "$tmp/read.log" >&2
  die "liveness check failed (rc=$rc)"
fi

# --- 3. economics -----------------------------------------------------------
say "Canary 3/3 — smoke stream economics"
if [ -z "${SMOKE_STREAM_ID:-}" ]; then
  warn "SMOKE_STREAM_ID not set — skipping the accrual check"
  echo "canary[3/3] economics: SKIPPED (no smoke stream)"
else
  read_available() {
    stellar contract invoke --id "$contract_id" --network "$network" \
      -- available --stream_id "$SMOKE_STREAM_ID" | tail -n 1
  }
  a1="$(read_available)"
  sleep 5
  a2="$(read_available)"
  echo "canary[3/3] available: $a1 -> $a2"
  [ "$a1" -ge 0 ] 2>/dev/null || die "available is negative: $a1"
  [ "$a2" -ge "$a1" ] 2>/dev/null || die "available decreased across reads ($a1 -> $a2)"
  echo "canary[3/3] economics: OK"
fi

echo "canary: PASS"

# --- admin contract (from #441; skipped when ADMIN_CONTRACT_ID is unset) ---
if [ -n "${ADMIN_CONTRACT_ID:-}" ]; then
  say "Admin canary 1/2 — on-chain admin interface matches the promoted schema"
  stellar contract info interface --contract-id "$ADMIN_CONTRACT_ID" --network "$network" --output json \
    > "$tmp/admin-onchain.json" || die "could not read the on-chain admin interface"
  canonicalize_json "$tmp/admin-onchain.json" "$tmp/admin-onchain.canon.json"
  admin_onchain_hash="$(sha256sum "$tmp/admin-onchain.canon.json" | awk '{print $1}')"
  admin_baseline="$REPO_ROOT/deployments/interface/${env_name}.admin.sha256"
  if [ -f "$admin_baseline" ]; then
    admin_expected="$(cat "$admin_baseline")"
    [ "$admin_onchain_hash" = "$admin_expected" ] \
      || die "on-chain admin interface $admin_onchain_hash != promoted $admin_expected (wrong Wasm deployed?)"
    echo "canary[admin 1/2] schema continuity: OK ($admin_onchain_hash)"
  else
    warn "no promoted admin baseline for '$env_name' — skipping interface comparison"
    echo "canary[admin 1/2] schema continuity: SKIPPED (no baseline)"
  fi

  say "Admin canary 2/2 — read call (liveness)"
  set +e
  stellar contract invoke --id "$ADMIN_CONTRACT_ID" --network "$network" -- governance_is_initialized \
    > "$tmp/admin-read.log" 2>&1
  admin_rc=$?
  set -e
  if [ "$admin_rc" -eq 0 ]; then
    echo "canary[admin 2/2] liveness: OK"
  else
    cat "$tmp/admin-read.log" >&2
    die "admin liveness check failed (rc=$admin_rc)"
  fi

  echo "canary (admin): PASS"
fi
