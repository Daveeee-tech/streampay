# Period payslips

Off-chain payslips generated from indexed stream history (issue #783).
Implementation: `indexer/src/payslips.ts` (generation, access, batch,
reconciliation, rendering), `indexer/src/payslip-api.ts` (authenticated
HTTP endpoint + journal history supply), `frontend/lib/payslip-client.ts`
+ `frontend/components/PayslipPanel.tsx` (sign-and-download UI, mounted on
the home page), `frontend/lib/payslip-download.ts` (browser download).
No contract change; nothing here moves funds.

A payslip covers one employee (roster reference + payout wallet), one
employer (stream sender), and one period. It is built from the history
slice the caller supplies — stream facts in the shapes the history and
analytics layers carry (stream id, sender, recipient, token, deposit,
start/end, rate segments, pause/cancel actuals, withdrawal events) — plus
the ledger that slice is complete as of (`data_as_of_ledger`, part of the
hashed content).

## Period and amounts

- The period is **half-open `[start, end)`** in unix seconds. A claim
  timestamped exactly at `start` is in the period; one exactly at `end`
  belongs to the next period and is excluded from claimed-in-period and
  from outstanding-at-period-end (a snapshot taken just before `end`).
- Amounts are **bigint smallest token units end to end**, serialized as
  decimal strings. They are never JS numbers and **never summed across
  assets**: totals are one row per asset, sorted by asset. Lines are
  sorted by asset, then stream id, so rendering is stable.
- Each stream line carries asset, rate, accrued in period, claimed in
  period (gross, including any cancellation settlement, which is also
  broken out separately), fees in period (per-claim fees plus standalone
  fee entries, same asset), and outstanding at period end
  (cumulative accrued at `end` minus claims before `end`).

## Accrual: actuals, not schedule

Accrual mirrors `frontend/lib/accrual.ts`: per rate segment,
`min(allocation, floor(allocation * clamp(elapsed, 0, window) / basis))`.
A stream with no segments is the single `[startTime, endTime)` window
funded with `deposit`.

- **Paused / cancelled mid-period:** pause intervals freeze accrual —
  wall-clock time is mapped to stream time by subtracting paused duration,
  so a resume shifts the remaining schedule exactly as the contract's
  end-time shift does, and a still-open pause stays frozen. Cancellation
  stops accrual at `cancelledAt`. The line is annotated when either
  affects the period.
- **Rate amendment mid-period:** the segment schedule is the amendment.
  The line's `rate_per_second` is `null` (no blended rate is invented),
  the line is annotated, and `segments[]` lists each segment's floor rate,
  exact rate fraction (`allocation / basis_seconds`), and
  accrued-in-period. Claimed, fees, and outstanding remain stream-level.
- A claim that would pay out more than had accrued by its ledger time, a
  stream whose sender/recipient do not match the payslip's
  employer/employee, or a negative outstanding fails generation for that
  employee (see batch isolation below) rather than producing a wrong
  document.

## Content hash and attestation

The document envelope is `{ payslip_id, content_hash, generated_at,
content, attestation? }`.

- `content_hash` is SHA-256 over the domain prefix `STREAMPAY_PAYSLIP_V1\0`
  followed by the canonical JSON of `content` only (object keys sorted
  recursively, amounts as strings — the same canonicalization style as the
  history proofs). `payslip_id` is `payslip_` + the first 32 hex chars of
  the hash.
- **`generated_at` is wall clock and lives outside the hashed content**,
  as does any attestation linkage. Regenerating from the same indexed
  data therefore yields the identical hash and id; only `generated_at`
  differs.
- Optional attestation linkage follows the metadata-attestation pattern in
  [`ATTESTATION.md`](ATTESTATION.md): the employer signs the exact bytes of
  the canonical payload from `buildPayslipAttestationPayload` (schema
  `streampay.payslip-attestation/v1`, naming payslip id, content hash,
  tenant, employee roster id, employer sender, period, and data-as-of
  ledger) with a detached Ed25519 signature stored base64 beside the
  document, like `attestation.json.sig`. `payslipAttestationLinkage`
  records the payload SHA-256 and, when supplied, signer key and
  signature. Signing itself is the employer's key operation and is not
  performed by the indexer module.
- Every rendering (HTML, JSON, CSV) embeds the content hash and the
  verification instructions (`PAYSLIP_VERIFICATION_INSTRUCTIONS`):
  recompute the hash over `content` only, check the id derivation, verify
  any attestation signature against the employer's pinned key, and
  cross-check claimed totals and the data-as-of ledger against the
  indexer.

## Rendering

- **HTML** (`renderPayslipHtml`): deterministic, printable / PDF-ready via
  the browser print path, no scripts and no external resources, every
  identifier HTML-escaped.
- **JSON** (`renderPayslipJson`): the envelope plus a `verification`
  block. Amounts are strings.
- **CSV** (`renderPayslipCsv`): one rectangular table — header, `line`
  rows, per-asset `total` rows, and `verification` rows carrying the
  instructions. Identifiers containing commas/quotes/newlines are quoted.
- The frontend helper rebuilds JSON/CSV deterministically from the
  envelope and downloads via the File System Access picker or a capped,
  immediately-revoked Blob URL (the `tax-lot-download.ts` pattern).
  Indexer-rendered HTML is downloaded as-is so there is a single HTML
  rendering implementation. Filenames are
  `payslip_<roster-id>_<period-start>_<period-end>_<hash-prefix>.<ext>`.

## Access model and privacy boundaries

There are **no public URLs** in this model. A payslip is data the caller
holds; every read path must gate on `authorizePayslipAccess(requester,
payslip)` with the requester's **wallet-authenticated** identity (never a
bare roster id):

- **Employee** (`role: "employee"`): allowed only when the requester
  wallet is the payslip's employee wallet — an employee cannot fetch
  another employee's payslip.
- **Employer** (`role: "employer"`): allowed only when the requester
  wallet is the payslip's sender — i.e. its own run/period sets.
- **Tenant:** `tenant_id` defaults to the employer sender address; when a
  requester carries a tenant id it must match or access is denied for
  both roles.
- Denials carry no payslip data, so an API layer can answer 404 without
  leaking existence. `filterPayslipsForRequester` applies authorization
  before any run/period filter, so lists never surface another tenant's
  or employee's payslips or their count.
- Generation itself enforces the boundary: a stream whose recipient is
  not the employee wallet, or whose sender is not the employer, fails
  that payslip instead of leaking into it.
- Payslips contain wallet addresses, roster ids, amounts, and stream ids:
  treat downloaded files as sensitive financial data. They contain no
  secret keys, seeds, signatures (other than an optional employer
  attestation), or auth tokens.

What the pure module does **not** do: authenticate wallets, serve HTTP, or
store payslips. The API layer below does the first two and still stores
nothing and mints no shareable links.

## HTTP endpoint and UI wiring

`POST /api/payslips` on the indexer generates and returns one payslip as a
file attachment (`json`, `csv` or `html`), with `Cache-Control: no-store`.
Authentication is a wallet signature, because API keys carry a tenant
label, never a wallet: the caller signs the canonical request payload
(domain `StreamPayPayslip:v1`, binding network, role, both party
addresses, roster id, payroll run id, period, format, a single-use nonce
and an expiry at most 600 seconds out) with Freighter `signMessage`
(SEP-53). An employee request must be signed by the employee wallet, an
employer request by the sender; anything else is refused before any
history is read, and denials carry no payslip data. When API-key
enforcement is on, a `streams:read` key is additionally required as a
transport gate (the frontend proxy at `frontend/app/api/payslip/route.ts`
attaches `INDEXER_API_KEY` server-side); the key never substitutes for the
signature, and with enforcement off the signature is still required. An
indexer without a bound network passphrase answers 503 rather than
verifying against a guessed network. The nonce store is per-process
memory, so multi-instance deployments need a shared store for single-use
to hold across instances; the short expiry bounds replay either way. A
contract (`C…`) wallet cannot produce an Ed25519 signature, so its
payslip can only be fetched by the employer signing as employer.

History supply folds the event journal for every stream from the employer
to the employee: creation, top-ups, rate-change segments, pause
intervals, withdrawals, cancellation settlement and journalled
`fee_charged` events. It fails closed — `422 history_unsupported`, no
document — on anything it cannot model exactly (party transfer,
split/merge, advance, dispute, rate change while paused, inconsistent
totals), on an unfinished period, and with 503 when the indexer cannot
certify complete event history. Two honest limits: the roster id is a
caller-supplied label bound into the signature and content hash (the
indexer holds no payroll roster to verify it against), and `fee_charged`
is journalled only from the deployment that subscribes to it, so fees on
streams created before that subscription are absent, not proven zero.
The endpoint is not in `indexer/openapi.json` yet (the analytics and
off-ramp surfaces are likewise undocumented there).

## Batch generation

`generatePayslipBatch(inputs, { onProgress })` generates one payroll
run/period set with **failure isolation**: a bad employee record lands in
`failures` with its index, roster id, and error code, and generation
continues for everyone else. A second payslip for the same roster id in
one batch is a `duplicate_employee` failure, not an overwrite.
`onProgress` fires after each employee with completed/total and
succeeded/failed counts.

## Reconciliation with analytics

`reconcilePayslipsWithAnalytics(payslips, analyticsRows, { sender,
periodStart, periodEnd })` compares a sender's payslip set for a period
against analytics payroll-report rows (`PayrollReportRow` shape: token,
period bounds in ms, claimed) for the same period, per asset.

Analytics prices cash events, not accrual, so the checkable overlap is
claimed: analytics `claimed` is withdrawals only (cancellation payouts
fold into `settled`, which the payroll report does not carry), so the
reconciliation compares payslip claimed-minus-settlement against
analytics claimed, and compares settlement only when a `settled` figure
is supplied. Assets present on only one side are reported with a zero on
the other and fail unless both are zero. Accrued and outstanding have no
analytics counterpart and are verified by recomputation from history
instead.
