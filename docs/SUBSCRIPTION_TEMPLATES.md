# Subscription Templates (#791)

Subscription templates are fixed-period recurring-billing presets with renewal
and dunning, layered on the governance stream templates (#566,
`contracts/streaming-payments/src/templates.rs`) and the recurring re-fill
(`top_up`) path (#198). Implementation:
`frontend/lib/subscription-templates.ts` (presets, state derivation,
instantiation/renewal payloads, notification intents) and
`frontend/components/SubscriptionDunningPanel.tsx` (dunning UX).

## Preset definition

A preset is a `StreamTemplate` shape plus subscription-only terms:

| Preset field | Maps to | Meaning |
|---|---|---|
| `id`, `version` | `StreamTemplate.id/version` | Governance-approved template, pinned in lineage |
| `periodSeconds` | `StreamTemplate.duration` | Fixed billing period |
| `minAmount`, `maxAmount` | `min_deposit`, `max_deposit` | Per-period amount band (base units, `bigint`) |
| `cancelable`, `useOracle` | `cancelable`, `use_oracle` | Locked template terms |
| `graceSeconds` | — (off-chain) | Dunning window after a renewal due date |
| `renewalMode` | — (off-chain) | `manual` or `auto_top_up_intent` (below) |

`toStreamTemplateShape(preset, token)` produces the on-chain shape; the token
is supplied at instantiation because presets are token-agnostic until they are
bound to an approved template. Example presets (weekly manual, monthly
manual, monthly auto-intent) ship as `EXAMPLE_SUBSCRIPTION_PRESETS`; their ids
are illustrative and must be replaced by the approved template's id/version.

Validation (`validateSubscriptionPreset`): positive id/version, amount band
`0 < minAmount <= maxAmount`, `minAmount / periodSeconds > 0` (no zero-rate
streams), `0 <= graceSeconds <= periodSeconds`, and
`periodSeconds >= MIN_SUBSCRIPTION_PERIOD_SECONDS` (1 hour). The minimum
period exists because Stellar ledgers close roughly every 5s with variance and
the clock-skew domain is ±10s (`frontend/lib/clock-skew.ts`): a period
comparable to that scale would make period/grace boundaries unobservable and
dunning countdowns meaningless.

## No contract change — and why

No new on-chain state is added, in `contracts/stream-admin` or elsewhere.
Everything subscription-specific is derivable off-chain, deterministically,
from data that already exists:

- the preset (an approved `StreamTemplate` plus grace/renewal terms, which
  are presentation/dunning policy, not custody rules),
- the stream record (`deposit` = initial deposit + all top-ups, `withdrawn`,
  `start_time`, `end_time`, `status`, plus the topped-up total from
  `StreamToppedUp` events), and
- ledger time.

Putting grace/lapse state on-chain would buy nothing enforceable: the
contract cannot pull a renewal payment from the sender anyway (see below), so
an on-chain "lapsed" flag could only ever be a label — one that costs Wasm
budget (see `docs/WASM_SIZE.md`) and a migration surface. If a future feature
needs enforcement (e.g. recipient-side service gating by a contract), the
derivation in `deriveSubscriptionState` is the specification to port, and it
would belong in `contracts/stream-admin` next to `template_registry.rs`.

## Authorization model (no automatic debit)

There is no off-chain custodian and nothing in this feature pulls funds. The
UI copy is explicit: **"Renewal requires sender signature. Funds are never
debited automatically."** Renewal rails, in the order
`buildRenewalPayload` selects them:

1. **Pre-authorized scheduled intent** (`auto_top_up_intent` with an existing
   intent): `execute_scheduled(intent_id, keeper)` spends funds the sender
   escrowed at `schedule_stream` setup (`docs/SCHEDULED_INTENTS.md`). Execution
   pulls no new sender funds; the sender authorized the whole schedule, and
   its total cost, up front.
2. **Scheduled-intent setup** (`auto_top_up_intent`, sender signature):
   `schedule_stream(sender, recipient, token, deposit_amount, start_time,
   end_time, cancelable, interval = periodSeconds, occurrences, fee_budget,
   execute_after, expires_at)` escrowing `(periodAmount + fee) × occurrences`.
3. **Manual re-fill** (stream `Active`): sender-signed `top_up(stream_id,
   amount)` (#198). Note `top_up` does not extend `end_time` — topped-up funds
   accrue against the original window, so after the period end the recipient
   may withdraw them immediately. The payload carries this warning; use rail
   1/2 or a new stream for a strict next-period window.
4. **Manual new period stream** (stream `Depleted`, where `top_up` would
   revert `StreamNotActive`): sender-signed `create_stream` handoff for a
   fresh period window. Partial credit funded into the old stream does not
   transfer and is flagged in the payload warnings.

`buildRenewalPayload` throws without an explicit authorization object
(`sender_signature` with `explicitlyAuthorized: true`, or `scheduled_intent`
with `preAuthorized: true`), on sender mismatch, and for cancelled
subscriptions. A **lapsed** subscription additionally requires a sender
signature with `reauthorizesLapsed: true` — it cannot reactivate silently,
and a scheduled intent cannot reactivate it.

## Subscriber state machine

Anchor = start of period 0 (the stream's `start_time`, or an explicit
`anchorStartTime` when renewal replaced the stream). Period *k* is the
half-open window `[anchor + k·period, anchor + (k+1)·period)`. Because the
on-chain `deposit` is total funded, `periodsFunded = floor(deposit /
periodAmount)`; the first unpaid period is `periodsFunded`, due at
`renewalDueAt = anchor + periodsFunded·period`.

| Condition (in order) | State |
|---|---|
| stream status is `Cancelled` | `cancelled` (terminal) |
| `ledgerTime < renewalDueAt` | `active` |
| `renewalDueAt <= ledgerTime < renewalDueAt + graceSeconds` | `grace` |
| `ledgerTime >= renewalDueAt + graceSeconds` | `lapsed` |

Rules that fall out of the table:

- Boundaries are exact: grace starts at the due second, lapse at the grace
  deadline second. `graceSeconds = 0` lapses at the due date.
- **Partial top-up during grace** stays `grace` with an unchanged countdown
  until the unpaid period is fully funded; then it returns to `active` with
  the next due date one period later.
- Prepaying whole periods pushes `renewalDueAt` out by whole periods.
- `withdrawn` never affects state (claiming is not a missed payment), and
  `Depleted` does not cancel the subscription — it only changes the renewal
  rail (rail 4 above).
- Cancel during grace (or any time) is `cancelled`, terminal, regardless of
  funding or later ledger time. Renewal of a cancelled subscription throws.
- Before the anchor: `active` with `started: false`.
- An underfunded first period enters grace at the anchor and lapses after
  the grace window.

### Clock skew

State is a function of **ledger time only**. `deriveSubscriptionState`
accepts an optional client time purely for diagnostics: it reports
`clientSkewSeconds` and warns beyond `MAX_SKEW_SECONDS` (±10s), but a client
clock ahead or behind — by any amount — never changes the derived state.
Callers should pass the ledger timestamp of the read that produced the stream
state, not `Date.now()`.

## Instantiation flow

`buildSubscriptionInstantiation(preset, {sender, recipient, token, amount,
startTime, ...})` returns the period-0 handoff:

- `lineage: {templateId, templateVersion, periodIndex: 0}` — renewal payloads
  carry the same lineage with the period index they fund.
- `streamFormArgs` compatible with `StreamForm`'s `StreamArgs`
  (`{token, recipient, deposit, days, cancelable}`), present only when the
  period has an exact decimal-days form (`exactDaysString`); otherwise null
  with a warning, because the form's days→seconds conversion rounds up and
  would silently stretch the period.
- `batchEntry` / `batchArgs` compatible with `BatchStreamForm`
  (`BatchStreamEntry {recipient, deposit, duration}` with duration in
  seconds — always exact).
- `scheduledIntentArgs` for `auto_top_up_intent` presets (rail 2), with
  `expires_at` at the end of the last occurrence plus the grace window so
  keepers can catch up through dunning.

Nothing is submitted by these builders; the sender signs whichever rail they
choose, and template lineage recording on-chain follows the existing #566
instantiation path.

## Dunning UX

`SubscriptionDunningPanel` renders a derivation (never its own clock):
recipient-visible status and period, next renewal due date/amount while
active, grace countdown with amount still due (including partial credit and
the unchanged-deadline note) while in grace, lapse detail and consequences
while lapsed, and terminal copy while cancelled. The renew/reactivate action
is sender-only and labelled "sender signature required"; recipients see the
same status with no action. Lapse consequences stated in the panel: accrued
funds remain withdrawable, no new period is funded, reactivation needs new
explicit sender authorization.

## Notifications

`subscriptionNotificationIntents(preset, instance, previous, next)` emits an
intent only on a transition into `grace`/`lapsed`/`cancelled`, or back to
`active` from grace/lapsed (renewal landed). Each intent wraps a plain
`StreamEvent` from `frontend/lib/notifications/types.ts`, so existing
subscriptions and dispatchers deliver it with **no new destinations and no new
PII fields**: dunning warnings map to the existing `liveness` warning type,
renewal to `topped_up`, cancellation to `cancel`, and the precise kind rides
in `payload.reason` as
`subscription:<kind>:period:<n>:template:<id>v<version>`. The deterministic
`dedupeKey` (kind, stream, template, period, ledger time) doubles as the
dispatch idempotency key; repeated derivations of the same state emit nothing.

## Tests

```bash
cd frontend
npx vitest run lib/subscription-templates.spec.ts components/SubscriptionDunningPanel.spec.tsx
```

Coverage: every state-table boundary with fake ledger times (period end,
grace end, zero grace, underfunded first period, prepayment), partial top-up
during grace, cancel during grace, client-clock skew ahead/behind, minimum
period validation, instantiation handoff shapes, renewal lineage/period
index per rail, lapsed re-authorization gate, notification transitions, and
panel rendering for active/grace (incl. partial)/lapsed/cancelled/recipient
fixtures.
