# Template validation & dry-run preflight

`frontend/lib/template-preflight.ts` validates a proposed stream template
(or a concrete instantiation) against current policy before governance
approval or signing, and simulates accrual over time. It is pure/offchain
and **indicative** — the contract remains the authority.

## What it checks

Rule-by-rule pass/fail/unverified with the exact bound violated and the
contract error mirrored:

- Template shape (`templates.rs::approve_template`): positive duration
  within `MAX_DURATION_SECONDS`, `0 < minDeposit <= maxDeposit`, derived
  rate `minDeposit / duration > 0` (floor division — a zero rate never
  accrues), u128 capacity, instantiation deposit inside the template range.
- Policy (`policy.rs::validate_stream_args`): min-deposit, min/max
  duration, min/max rate floors/ceilings, for the minimum deposit and for
  an instantiation deposit when given. A zero bound disables that check,
  exactly as onchain. Token-specific policy takes precedence over the
  global default; resolution happens onchain in `get_stream_policy(token)`.
  The report records the source accurately: the global default is also
  read via `get_stream_policy(None)` and compared
  (`resolvePolicySource`), so a policy that fell back to the global
  default is labelled `global`, never `token`.
- Asset allowlist (`policy.rs::check_asset_allowed`): rejected only when
  explicitly removed.

## Fail-closed policy reads

`readTemplatePolicyInputs` (`frontend/lib/stellar-read.ts`, exposed as
`readTemplatePolicyAction`) returns `status: "unavailable"` on RPC or
simulation failure instead of assuming permissive bounds. Preflight then
marks every policy-dependent rule `unverified` and the verdict is
`unverified` ("cannot verify") — never a pass. A loaded `null` policy
means no policy is set onchain, so policy bounds genuinely do not bind.

## Simulator & report

`simulateTemplate` evaluates accrued / withdrawable / recipient-on-cancel /
refundable-on-cancel at user-chosen timestamps with contract-identical
integer math (`streamedAt`: floor division, clamp to deposit; cancellation
split mirrors `cancel_amounts`). A point whose accrual math overflows
u128 is `unverified` with null amounts (onchain: `MathOverflow`), never
the full deposit shown as accrued mid-stream. `buildPreflightReport` produces an
exportable JSON report (schema v1, `indicative: true`) suitable for
attaching to a governance proposal. The tool is mounted on the
simulator page (`/simulator`): `TemplatePreflightPanel` provides the
proposal inputs and the live policy read, and `TemplatePreflight`
renders verdict, policy source, rules, simulation table, and a JSON
download. Until the live read for the current token resolves, the
verdict is "cannot verify".

Drift risk: the validator mirrors contract bounds in TypeScript. The
shared fixture matrix (`frontend/lib/__fixtures__/template-preflight.json`)
pins every rule's verdict and bound; if the contract changes a bound, the
fixture and this module must change together.
