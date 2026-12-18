#!/usr/bin/env bash
# drill_split_incident.sh - Split-aware dual-contract incident drill (Issue #838)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
echo "Running Split-Aware Dual-Contract Incident Drill (#838)..."
node "$SCRIPT_DIR/drill_split_incident.mjs"
echo "✓ Split-aware dual-contract incident drill passed."

