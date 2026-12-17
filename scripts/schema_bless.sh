#!/usr/bin/env bash
# Re-bless schema/fingerprint.json from the current contract source.
#
# Derives the source fingerprint over core + stream-admin + stream-types
# (storage keys, types, events, error codes) via scripts/schema_fingerprint.py
# and rewrites the committed fingerprint. Review the printed diff and explain
# any wire-visible change in the PR before committing it. Blessing when
# nothing changed produces no diff.
#
# This script used to run a cargo test filter for the pre-split
# schema_guard_test, which the split deleted — it matched zero tests and
# blessing was a silent no-op. That failure mode is now impossible: the
# derivation asserts every required owner/category bucket is non-empty and
# this script fails loudly (non-zero, clear message) if it matched nothing.
#
# Usage: npm run schema:bless   (or: bash scripts/schema_bless.sh)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

if command -v python3 >/dev/null 2>&1; then
  PYTHON_BIN=python3
elif command -v python >/dev/null 2>&1; then
  PYTHON_BIN=python
else
  echo "ERROR: python3 is required to bless the schema fingerprint" >&2
  exit 1
fi

"$PYTHON_BIN" scripts/schema_fingerprint.py --bless

# Belt and braces against a silent no-op: the blessed file must exist, be
# non-empty, and verify against the source it was just derived from.
if [ ! -s schema/fingerprint.json ]; then
  echo "ERROR: schema/fingerprint.json is missing or empty after bless" >&2
  exit 1
fi
"$PYTHON_BIN" scripts/schema_fingerprint.py --check >/dev/null || {
  echo "ERROR: blessed fingerprint does not verify against source" >&2
  exit 1
}
