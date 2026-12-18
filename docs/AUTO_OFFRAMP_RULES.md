# Auto-Off-Ramp Rules Engine (#775)

Opt-in rules that watch accrued-but-unwithdrawn stream balance and
**prepare** an off-ramp through a generic SEP-24 anchor when a trigger
fires. Implementation: `frontend/lib/offramp-rules.ts` (pure engine,
preview, prepare/prompt, persistence) and
`frontend/components/OfframpRulesPanel.tsx` (props-driven settings UI).
No contract change. StreamPay never holds fiat, KYC data, bank details,
or custody of funds in this flow, and the engine is anchor-agnostic: it
knows no anchor by name and reaches anchors only through the injected
`SepAnchorClient` interface (SEP-1 discovery, SEP-24 `/info` and
interactive withdraw, SEP-38 quotes — see `frontend/lib/anchor-live.ts`).

## Execution honesty: what automates, what prompts

The engine prepares and prompts. It never pretends to fully automate an
off-ramp, and it never signs anything itself.

| Step | Automated? | Why |
| --- | --- | --- |
| Evaluate triggers and guardrails, write audit log, emit notifications | Yes | Pure client-side logic (`evaluateOfframpRule`) |
| Anchor health / fixed-fee check before initiation | Yes | SEP-24 `/info` / SEP-38 quote reads |
| Submit a held **signed claim intent** (`withdraw_max` to the recipient's own wallet) | Yes, if recorded authority covers it and the intent is still valid | Existing claim-scheduler machinery (`claim-scheduler.ts`, `claim-runtime.ts`) |
| SEP-1 discovery, SEP-38 quote, SEP-24 status polling | Yes | `anchor-live.ts` reads |
| Initiate SEP-24 interactive session | Prepared by the engine | Needs a SEP-10 JWT from the user's anchor session; signing the SEP-10 challenge is a wallet prompt |
| Grant authority / sign a claim intent | **Prompt** | Wallet signature; recorded as an `OfframpAuthority` before any execution |
| Anchor hosted KYC, bank-detail entry, fee/payout confirmation | **Prompt, always** | Happens on the anchor's hosted page; StreamPay never sees KYC or bank data |
| Sign the Stellar payment to the anchor | **Prompt, always** | No recordable authority covers it: a signed claim intent authorizes one withdrawal to the recipient's own wallet, and delegated session keys are a design record, not shipped surface (`SESSION_KEYS_SECURITY.md`: merged #660, reverted #697 for Wasm size) |

`prepareOfframpExecution` encodes this: it returns `prompt-required`
(claim signature, or anchor hosted KYC/bank), `ready` (everything
automatable is done; the payment signature still needs the wallet), or
`aborted` with a reason. **No execution is prepared without a recorded,
unexpired, in-scope authority record**, and amounts are capped to the
authority's `maxAmountPerExecution` when set — the engine never acts
beyond explicitly granted authority.

## Rules

Opt-in per stream or per account (`scope`), each with:

- **Trigger** — one of:
  - `threshold`: fire once when available balance crosses the threshold
    from below; re-arms only after balance drops below it, so it never
    repeats while above. A jump past multiple thresholds during downtime
    coalesces into **one** execution, sized within caps.
  - `schedule`: fire once per period on a fixed UTC epoch grid
    (`floor((now - anchor) / interval)`). Missed periods coalesce into
    one execution. Creating a rule baselines at the current slot, so it
    first fires at the next period, never immediately.
  - `percent-of-accrual`: sweep a percentage (basis points) of *new*
    accrual since the last completed execution; the unswept remainder is
    not re-swept because the baseline advances past it.
- **Target** anchor home domain + corridor (`sellAsset` → `buyAsset`,
  optional country), in generic SEP-38 asset identifiers.
- **Min/max per execution**, **cooldown**, **expiry**.
- **Guardrails** (below) and the recorded **authority**.

All amounts are `bigint` smallest units end to end; storage and audit
serialize them as decimal strings. The UI shows smallest units and makes
no decimal-place assumption about the asset.

### Clock and timezone handling

All times are Unix seconds; all schedule math is UTC epoch arithmetic.
The schedule anchor is an absolute epoch second chosen once (the UI
converts the user's local wall-clock pick to epoch at creation).
Intervals are exact epoch durations, so a weekly rule fires every
604800s at the same UTC time; its local display time shifts across DST
transitions instead of the interval stretching or shrinking. Evaluation
is deterministic under a fake clock in any timezone (covered by tests
spanning a DST change).

## Guardrails

Evaluation is a pure function
`(rule, state, observation, guardrails, now) → decision + next state +
audit entry + notifications`, with a fixed decision ladder (first match
wins; see the doc comment on `evaluateOfframpRule`):

1. **Wallet disconnect / account switch** — suspends all rules
   immediately. Suspension is sticky: reconnecting does not resume; the
   user resumes explicitly, so nothing fires in the first tick after an
   account change.
2. **Global kill switch** — blocks every rule immediately.
3. Opted-out rule, expired rule, suspended rule — never fire.
4. **Stream paused/cancelled** — suspends the rule with the reason
   recorded (`stream-paused` / `stream-cancelled`).
5. Invalid rule — fails closed.
6. **Authority** missing/expired/out-of-scope — skip + notify.
7. Trigger not due — wait.
8. **Pending execution** — wait; a duplicate is never queued.
9. Cooldown / skip-retry backoff — wait.
10. **Sizing** — min/max per execution, authority max, and **rolling
    24h / 7d caps** (epoch windows, not calendar). Amounts cap down to
    remaining allowance when possible; when a cap leaves less than the
    rule minimum, skip with `daily-cap` / `weekly-cap` + notification.
11. **Fee-share ceiling** — skip + notify (`fee-ceiling`) when the
    anchor's fixed fee exceeds the configured basis-point share of the
    execution amount. Unknown fee fails closed (`fee-unknown`): the
    ceiling cannot be verified.
12. **Anchor health** — checked before initiation; unhealthy or unknown
    health skips + notifies with retry backoff.

Skips back off for `max(cooldown, 60s)` and do not consume the trigger:
the same occurrence retries after the backoff with the **same
idempotency key**, so an anchor can dedupe a session possibly created
before an ambiguous failure.

### Anchor turning unhealthy mid-flight

Health is re-checked inside `prepareOfframpExecution`, because it can
flip between evaluation and initiation. If it has, preparation aborts
cleanly: nothing is initiated, the pending record is cleared (no
duplicate queue), the trigger is not consumed, and retry waits for the
cooldown. Repeating prepare for an already-initiated pending execution
returns the existing hosted session without contacting the anchor again.

### Audit log and notifications

Every evaluation, preparation, skip, prompt and resolution produces
exactly one audit entry (outcome, reason, amounts as strings, idempotency
key), persisted locally (capped, oldest pruned) and shown in the panel.
It contains no KYC, bank or credential data. Skips, suspensions and
prompts also emit notification intents with stable dedupe keys for the
caller to deliver in-app or map onto `lib/notifications/` channels.

## Preview / simulation

`previewOfframpRule` replays recent accrual history through the same
pure engine before a rule is enabled, so the user sees exactly what it
would have done. Stated assumptions: simulated executions complete
immediately and are subtracted from later samples' available balance;
fees/health default to sampled values (fee 0, healthy when omitted); a
missing authority is assumed granted, with a warning, because preview
runs before the user grants it. Nothing is signed, sent, or persisted.
The panel renders the preview executions, total, and warnings.

## Why client-side persistence (not server-side)

Rules, per-rule state, the kill switch and the audit log persist in
`localStorage`, scoped by network + wallet address following
`frontend/lib/storage.ts` (`streampay:<network>:<address>:offrampRules:v1`):
testnet rules never appear on publicnet, and one wallet never sees
another's rules. Corrupt persisted data fails closed to an empty store
rather than resurrecting a half-parsed rule that could fire.

There is deliberately no server-side copy. A server holding rules would
need custody of the authority and credentials required to act on them —
signed claim intents, SEP-10 tokens — which is exactly the trust this
design refuses. The cost is stated honestly in the UI: rules only
evaluate while the client runs, so a trigger crossed while the tab is
closed fires once, coalesced within caps, on next open. If a future
server-side evaluator is ever built, it must not hold signing authority;
it could at most notify.

## Wiring

Live wiring lives in `frontend/lib/offramp-wiring.ts` (adapters + poll
tick) and `frontend/components/OfframpRulesSection.tsx` (store owner,
polling, prompts), mounted for the recipient on the stream detail page
(`app/stream/[id]/StreamDetailClient.tsx`, any stream status so
paused/cancelled streams suspend their rules):

- **Polling observation** every 30s while the page is open and visible:
  canonical available balance + stream status from the page's
  live-accrual read, cumulative accrued as available + withdrawn, and
  anchor health + fixed fee from SEP-1 discovery + SEP-24 `/info`
  (`LiveSepAnchorClient.observe`). Discovery/network/shape failures
  report unknown health/fee and evaluation fails closed; a percent-only
  fee is unknown, because the fixed-fee ceiling cannot be verified.
- **Claim prompt, never auto-sign.** The claim preparer always returns
  `prompt-required` until the user claims through the panel's claim
  button (a wallet signature they initiate, via the page's
  `withdrawFromStream`) or attests they already claimed. Only then is
  the SEP-24 interactive session initiated, and only with a SEP-10 JWT
  the user pastes from their anchor session (memory-only, never stored);
  without one, initiation fails closed. The hosted KYC/bank page opens
  in a new tab (`noopener noreferrer`, HTTPS-only URLs), and signing the
  Stellar payment to the anchor remains a manual wallet step. Pending
  executions persist across sessions with resume/abandon, and completion
  is recorded on the user's attestation.
- **Notifications** are delivered as toasts keyed by the engine's dedupe
  keys; every evaluation/preparation/resolution is audit-logged and the
  store is persisted network + wallet scoped after each tick.

Known limits, stated in the UI: only stream-scoped rules for the open
stream are evaluated there — account-wide rules are not evaluated
against a single stream's balance — and there is still no rule-creation
form, so rules enter the store only through the persisted format.
