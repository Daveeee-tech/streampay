# Payroll planning: roster, forecast, portfolio, template clones

Offchain/frontend features for issues #782, #786, #796 and #789. No contract
code changes (core Wasm budget untouched). Amounts are integer smallest
units (`bigint`) end to end; multi-asset amounts are never summed into one
number unless the user supplies valuation rates, in which case the result is
labelled user-supplied, not a market price.

## Employee roster (#782) — `frontend/lib/payroll-roster.ts`

- Roster rows: operator-chosen employee id (never a national id), optional
  display name, payout address, asset, salary per period, period seconds,
  department, effective dates, status.
- CSV (BOM/CRLF/quoted commas handled) and JSON import with row-level errors
  and duplicate-id rejection; a shared payout address is a warning, never a
  silent merge.
- Import only produces a diff preview (added/changed/removed/unchanged).
  Confirming the diff creates a **draft** payroll run
  (create/adjust/end-date actions, each linked to its roster change); no
  stream is created, adjusted or cancelled before that run is separately
  approved and executed. Removed employees are end-dated, never
  instant-cancelled. Payout-address changes are sensitive and need explicit
  confirmation; old streams are never silently redirected.
- Salary → rate: `rate = floor(salary / periodSeconds)` smallest units per
  second; the remainder stays with the employer and is reported, so the
  effective per-period total can be previewed before confirmation.
- Privacy/storage: the roster is local-only (browser storage key
  `streampay.payroll-roster.v1.<wallet>`, scoped per connected wallet),
  never synced to the indexer, and can be
  exported as JSON or deleted from the panel. Address-shape validation is
  not checksum validation; the signing flow remains authoritative.

## Employer cash-flow forecast (#786) — `frontend/lib/payroll-forecast.ts`

- Pure, deterministic projection over active streams, scheduled intents
  (expired/executed intents excluded with a note), capped refill rules and
  planned roster/run changes, reusing `lib/accrual.ts` accrual math.
- Per-asset daily/weekly buckets (aggregated past 260 buckets), funding
  runway/shortfall date against stated balances, and shortfall alerts with
  a dedupe key so an alert does not refire every render/poll.
- What-if scenarios (add/remove headcount, rate changes, pause a
  department) compute a delta vs baseline without mutating baseline data.
- Every forecast/export states assumptions and data-as-of time and is
  labelled a projection, not a commitment. No fiat conversion.

## Multi-asset portfolio creation (#796) — `frontend/lib/multi-asset-portfolio.ts`

- A portfolio is an offchain grouping (shared label, versioned metadata
  schema) of independent onchain streams, one per allowlisted asset. No
  pooled custody, no cross-asset netting or conversion.
- Per-asset allowlist/balance/trustline/policy preflight is fail-closed:
  unverified (`null`) blocks. A failing leg either blocks the whole
  portfolio or is explicitly excluded, per user choice — never silently.
  The same asset twice is rejected, or merged only when recipient, duration
  and start match.
- Reload reconstruction matches stored metadata to onchain streams and
  flags missing/mismatched legs instead of guessing.

## Template cloning/inheritance (#789) — `frontend/lib/template-clone.ts`

- Clone or inherit (depth capped at one parent) an approved template into
  an offchain draft preserving exact template id+version lineage, including
  pinned older versions.
- Only deposit (within template min/max, inclusive), recipient and start
  time are overridable. Token, duration, cancelable and use-oracle are
  locked with explanations. Every override appears in a parent → override
  diff; an empty diff is an identical clone.
- Draft JSON export/import is versioned and fails closed with typed errors
  on malformed or future-schema input. A template deprecated between clone
  and submit blocks submission with a refresh prompt.

## UI

`frontend/components/PayrollPlanningPanel.tsx` (home page) wires the four
modules together: roster CSV import with diff review and draft-run
confirmation, 90-day forecast with CSV export, portfolio preflight status
(real allowlist/balance/trustline reads via server actions, fail-closed;
  same asset to different recipients allowed, balance checked on the total),
and template override diff with locked-field explanations. The panel never
signs or submits transactions.

## Review fixes (maintainer feedback, PR #917)

- CI: the Frontend job failed at ESLint (`no-explicit-any` in
  `template-clone.spec.ts`); fixed, full lint/typecheck/Vitest/build pass.
- `page.tsx` is rebased on current upstream `main`; the only change is the
  panel mount with `address`/`streams` props.
- Forecast uses the connected wallet's real outgoing streams; balances are
  read per token contract (`balance(sender)`) and a failed/absent read
  leaves runway **unknown** — never assumed zero.
- Portfolio preflight reads real facts server-side
  (`policy_is_asset_allowed`, token `balance(sender)`,
  `authorized(recipient)`), each failing closed to unverified. Roster
  `assetId` must be the token contract (C…) address for these reads;
  free-text asset names stay blocked. Preflight lookup is prototype-safe
  (`__proto__` cannot inherit a fake result) and recipient addresses are
  checksum-validated (StrKey).
- Template section loads the real approved template via
  `get_template(id, version)`; there is no example template. Submit check
  re-reads it and verifies every locked field/bound in the draft against
  that fresh read (`verifyDraftAgainstApprovedTemplate`). The contract has
  no deprecated flag, so a missing template blocks as removed/deprecated.
- Roster: CSV **and** JSON import/export in the UI; address changes show
  old → new with warnings; editing the input resets the confirm tick and
  any draft; confirming creates a draft only — the saved roster changes
  only on explicit draft approval. A salary flooring to a zero rate is
  blocked at import and at confirm; rounding remainder is warned.
