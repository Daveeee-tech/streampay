# Payroll maker-checker approvals

Issue #780. Payroll needs separation of duties: the person who prepares a
run should not be the only person who can release it. This adds an
off-chain maker-checker approval workflow over payroll runs — policy,
request → approve/reject → quorum unlocks execution, content-hash
binding, wallet-signature attestation, an append-only audit log, an
approver inbox with run diffs, and blocked-state messaging.

Implementation: [`frontend/lib/payroll-approvals.ts`](../frontend/lib/payroll-approvals.ts)
(pure functions, no I/O),
[`frontend/lib/payroll-approval-store.ts`](../frontend/lib/payroll-approval-store.ts)
(localStorage persistence + the release gate),
[`frontend/components/PayrollApprovalsSection.tsx`](../frontend/components/PayrollApprovalsSection.tsx)
(policy setup + request-approval, mounted in the payroll batch form),
and [`frontend/components/PayrollApprovalsPanel.tsx`](../frontend/components/PayrollApprovalsPanel.tsx)
(approver inbox UI).

**Wired into the real app:** the payroll batch form
(`BatchStreamForm`, home page) mounts the approvals section and its
release action consults `payrollReleaseGate` against persisted state
before submitting. Policies are scoped **per maker address** and
maker-checker is opt-in per maker: a maker with no configured policy
is not blocked (unrelated batch creation keeps working), while a
maker with a policy fails closed above their threshold — invalid
policy, no approval request for the exact batch content (including
`cancelable`), only an already-executed matching run, or quorum not
reached on the app network all block release. Policies, runs,
approvals and the audit log persist in localStorage (network-scoped);
checkers connect their own wallet in the same browser to decide.
Moving state server-side so checkers can decide from their own
machines — and so policy opt-out/deletion cannot bypass the gate,
which the client-side model inherently allows — is future work.

- [1. Trust model — read this first](#1-trust-model--read-this-first)
- [2. Policy model](#2-policy-model)
- [3. Approval flow](#3-approval-flow)
- [4. Content-hash binding and attestation](#4-content-hash-binding-and-attestation)
- [5. Audit log and run report](#5-audit-log-and-run-report)
- [6. Edge cases](#6-edge-cases)
- [7. Notifications](#7-notifications)
- [8. Tests](#8-tests)

## 1. Trust model — read this first

Approvals are stored **off-chain with the run data** and gate the
UI/execution path only. **This is not on-chain enforcement.** Nothing
here stops a maker who controls the sending account from submitting the
payroll transaction directly, bypassing this layer entirely. If you need
enforcement the chain itself checks, use the multisig account
([MULTISIG.md](MULTISIG.md), issue #50) as the sender; maker-checker
complements it, and milestone escrow approvals (#45), rather than
replacing either.

What this layer does guarantee, for runs released through it:

- an approval attests the **exact** run content — line items (order
  included), asset, maker, revision, the `cancelable` flag, and a
  per-release run-instance id — via a SHA-256 content hash signed by
  the approver's Stellar key. Editing any line item or flipping
  `cancelable` changes the hash and invalidates every prior approval;
- a run instance is **consumed on execution**: the same approved batch
  cannot be released twice within the approval TTL, and an identical
  future payroll is a fresh run instance needing its own quorum —
  prior approvals cannot replay;
- approvals are **pinned to the app network passphrase** in evaluation
  (`expectedNetwork`): a testnet approval never counts on mainnet or
  vice versa;
- the maker cannot approve their own run (unless a policy explicitly
  opts out), and execution stays blocked until the configured quorum of
  distinct, currently-authorised approvers has approved;
- every decision lands in an append-only audit log that exports with the
  run report, including decisions that later stopped counting (expired,
  superseded by an edit, approver removed).

## 2. Policy model

Per sender/organisation, stored off-chain with the run data
(`PayrollApprovalPolicy`):

| Field | Meaning |
|---|---|
| `approvers` | Stellar addresses authorised to approve. |
| `requiredApprovals` | Distinct approvals (seats) needed to unlock execution. |
| `thresholdAmount` | `bigint` smallest units; approval is mandatory only when the run total is **above** this. |
| `approvalTtlSeconds` | How long a recorded approval stays valid. |
| `delegations` | Time-boxed `from → to` authority for a delegate to decide for an approver. |
| `allowSelfApproval` | Defaults to `false`. Only for single-operator orgs that consciously accept losing separation of duties. |

Amounts are `bigint` smallest token units end to end.
`validatePolicy` / `validateRun` report structural problems (unreachable
quorum, duplicate approvers, maker-only approver set under the
self-approval prohibition, delegations from non-approvers or to contract
addresses, empty runs, non-positive line items) before any decision is
recorded.

## 3. Approval flow

1. The maker prepares a run. At or below the threshold it needs no
   approval (`not_required`); above it, it is `pending` and execution is
   blocked with a message naming how many approvals are still needed.
2. Each checker approves, or rejects **with a comment** (required, so
   the maker knows what to fix). A single valid rejection rejects the
   run — checker veto. Quorum of distinct approver seats flips the run
   to `approved` and unlocks execution.
3. Editing line items bumps the run revision, changes the content hash,
   and invalidates prior decisions. Resubmitting a rejected run also
   bumps the revision, so earlier decisions — including the rejection —
   stay in the audit history but can never count again, even if the
   resubmitted line items are identical.

`recordDecision` enforces every guard before accepting a decision;
`evaluateRun` is the pure verdict function any caller (UI, indexer-side
checker, test) can replay; `canExecute` turns the verdict into the
blocked/ready message. `approverInbox` lists runs awaiting a given
address; `diffPayrollRuns` produces the "what changed since last
revision" view.

## 4. Content-hash binding and attestation

The run hash is SHA-256 over canonical JSON (sorted keys, amounts as
decimal strings) of a domain-separated payload
(`StreamPayPayrollApproval:v1`): run id, revision, maker, asset, and
line items in order.

A decision attests a canonical payload naming the run hash, decision,
comment, timestamp, network passphrase (testnet/mainnet), and delegate
seat when applicable. The checker's wallet signs it with Freighter
`signMessage`, which is SEP-53: the signature is over
`sha256("Stellar Signed Message:\n" + canonical payload)`, and
verification checks exactly that digest (`sep53Digest`). A signature
made for one network does not verify on the other. Approvals without a
verifying attestation never count.

Decision timestamps are window-checked: `recordDecision` only accepts
a decision recorded within `DECISION_TIME_WINDOW_SECONDS` (300s) of
the recording clock, so approvals cannot be future-dated (counting
now, expiring far later) or backdated into a delegation window that
has ended; evaluation likewise refuses future-dated or pre-run
decisions injected out of band.

A contract (`C…`) approver cannot produce an Ed25519 attestation, so
contract/multisig approvers are rejected with an explicit error rather
than silently trusted — route those through the multisig account itself.

## 5. Audit log and run report

Every event — run created, approval requested, approved, rejected,
approvals invalidated, resubmitted, executed — appends an entry
(`appendAuditEntry`) with sequence number, timestamp, actor, run hash,
decision and comment. Entries are never edited or removed;
`buildRunReport` / `serializeRunReport` export the run, policy summary,
evaluation, every decision (counted and invalidated, with reasons,
**including the actual attestation signatures and network**, so an
auditor can verify them offline), and the full audit log as JSON to
attach to the payroll record.

## 6. Edge cases

- **Approver removed mid-approval:** base membership is judged at
  evaluation time, so removal stops their pending decision counting —
  the safe reading when removal may mean compromise. The decision stays
  in the audit log, reported as `not_approver`.
- **Delegation expiry:** authority is judged at decision time. A
  delegate who acted inside their window acted with authority; the
  scheduled expiry does not retroactively void it. The delegating
  approver and their delegate share one seat.
- **Concurrent approvers:** decisions are considered in timestamp order;
  a seat counts once, later duplicates are reported, not double-counted.
- **Contract/multisig approver:** rejected in policy validation and at
  decision time (see §4).
- **Bad policy fails safe:** `canExecute` validates policy and run
  first — `requiredApprovals: 0` (or any malformed policy) blocks
  execution instead of reading as "approved with zero approvals".
- **Rejected then resubmitted:** revision bump keeps the full audit
  history while resetting the round (see §3).
- **Approval expiry:** decisions older than `approvalTtlSeconds` stop
  counting and are reported as `expired`; the run returns to needing
  fresh approvals rather than silently executing on stale consent.

## 7. Notifications

`approvalNotificationIntents` owns the recipient logic — checkers on
approval requested/invalidated, the maker on approved/rejected, never
the actor themselves — and the payroll form surfaces intents in-app.

**Future work:** external delivery via `frontend/lib/notifications/`
is not wired yet. That dispatcher is server-side and stream-event
shaped (subscriptions, webhook/email/telegram channels), while
payroll approvals currently persist client-side, so there is no server
endpoint to hand intents to. Wiring it up belongs with moving approval
state server-side.

## 8. Tests

```bash
cd frontend
npx vitest run lib/payroll-approvals.spec.ts lib/payroll-approval-store.spec.ts components/PayrollApprovalsPanel.spec.tsx
```

The core suite covers quorum, self-approval blocking, hash invalidation
on edit, rejection + resubmission history, expiry, delegation windows,
removed approvers, concurrent duplicate seats, attestation verification
(including tampered and contract-approver cases), diffs, inbox,
notification routing, report export (with signatures), Freighter-style
SEP-53 signatures, future/backdated decision rejection, and
`requiredApprovals: 0` fail-safe, expected-network pinning, and
instance/`cancelable` hash binding. The store suite covers the release
gate end to end (per-maker opt-in → no request → pending → approved →
edited/`cancelable`-flipped re-block → executed-run consumption →
identical future payroll needing fresh approval, cross-network
rejection) and persistence round-trips including legacy unscoped-policy
migration. The panel suite covers the
inbox/blocked messaging, maker exclusion, attestation signing hand-off,
error surfacing, and report export.
