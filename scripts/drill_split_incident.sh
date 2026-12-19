#!/usr/bin/env bash
# drill_split_incident.sh - Split-aware dual-contract incident drill (Issue #838)
#
# Runs the drill against the REAL core + admin contracts in the Soroban test
# env (contracts/stream-admin/src/incident_drill_test.rs): admin-compromise
# and governor-compromise containment, freeze gating of withdraw /
# withdraw_many, governor rotation + malicious-proposal cancellation during
# containment, FINDING-838-ADMIN-WIRING (one-time admin wiring), and exact
# balance conservation. Deterministic, no keys, no network.
#
# The earlier pure-JS model (drill_split_incident.mjs) is a simulation only
# and is NOT the pass criterion; it is kept for the timed report shape.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
echo "Running Split-Aware Dual-Contract Incident Drill (#838) against real core+admin contracts..."
cd "$REPO_ROOT"
cargo test -p stream-admin incident_drill -- --nocapture
echo "✓ Split-aware dual-contract incident drill passed (real contracts)."
