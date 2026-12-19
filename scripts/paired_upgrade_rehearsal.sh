#!/usr/bin/env bash
# Paired core + admin upgrade rehearsal for issue #835.
#
# Builds both release Wasm artifacts, then runs the Rust rehearsal tests that
# upgrade the core in place, migrate storage under governance, and assert exact
# fund/accrual continuity. The admin contract has no self-upgrade entrypoint by
# design, so it is built and hashed here but is not swapped in place.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "Building core Wasm..."
(cd contracts/streaming-payments && stellar contract build)

echo "Building admin Wasm..."
(cd contracts/stream-admin && stellar contract build)

export UPGRADE_REHEARSAL_REQUIRE_WASM=1
export UPGRADE_REHEARSAL_CORE_WASM="$ROOT/target/wasm32v1-none/release/streampay_contract.wasm"
export UPGRADE_REHEARSAL_ADMIN_WASM="$ROOT/target/wasm32v1-none/release/stream_admin.wasm"

echo "Running paired upgrade rehearsal tests..."
cargo test -p stream-admin --lib upgrade_rehearsal --locked -- --nocapture
