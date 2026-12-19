# Contract Wasm size (issue #58)

**Current state: core `streampay_contract.wasm` 129,021 bytes against the
130,048-byte budget (`WASM_SIZE_BUDGET_KB` = 127), 1,027 B of headroom;
`stream_admin.wasm` 119,410 bytes against its 122,880-byte budget
(`ADMIN_WASM_SIZE_BUDGET_KB` = 120), 3,470 B of headroom.** Batch creation
(`create_streams` / `create_streams_batch`), stream templates
(`approve_template` / `instantiate_template` / `get_template` /
`get_stream_lineage` / `is_template_deprecated`) and hook registration
(`register_hook` / `unregister_hook` / `get_hook`) moved from core to
stream-admin to bring core back under budget (137,705 B before the move;
removal alone measured 126,844 B, the admin-gated hook setters core keeps
add the rest). Admin loops the core's `create_stream_with_oracle` for batch
creation and forwards hook registration to core's `admin_set_hook` /
`admin_unset_hook` / `admin_get_hook`; template storage and lineage now
live in admin. The admin budget was raised 112 → 120 KiB for this move —
still 11,667 B under the 128 KiB protocol ceiling. See
[The split](#the-split-441-core--stream-admin-171161-b--126843-b) and
`docs/SPLIT_DESIGN.md`.

**Admin gate:** `stream_admin.wasm` is gated by
`scripts/check_wasm_size.sh` (`npm run wasm:size`, also run by
`scripts/deploy_testnet.sh` after building both artifacts) against the
128 KiB protocol ceiling and a 120 KiB budget (103,430 B measured
with the #788 template registry; 119,410 B after the batch/template/hook
move above)
(`ADMIN_WASM_SIZE_BUDGET_KB`). CI's contract job still builds and gates
only the core Wasm inline; wiring the admin build + this script into
that job needs a workflow edit, which is the remaining step to make the
admin gate a merge gate rather than a deploy/local gate.
Everything above that section is the history of how the gate got here, kept
because each re-baseline records *why* the number moved, not just where it is.

Goal: keep the deployed `streampay_contract.wasm` **below 60 KB** without any
behavior change, so the contract stays cheap to deploy and close to the
Soroban instruction/size comfort zone while the CI size budget
(`WASM_SIZE_BUDGET_KB` in `.github/workflows/ci.yml`) holds the line.

Outcome: the techniques take the contract from 91,004 B to **60,386 B**, which
met the bar on the branch's own tree; merging `main` added 3,757 B of new
interface on top, and the follow-up probes in
[Size gate status](#size-gate-status-64143-b-is-the-measured-floor-of-this-interface)
measure that the remaining 4,144 B exists only inside the public interface.
Merging the governance timelock afterwards added a second, larger tranche —
see [Second re-baseline](#second-re-baseline-merging-the-governance-timelock-64143-b--78266-b-gate-77-kb)
— and issue #54's rate-renegotiation interface a third: the size gate now sits
at **83 KB**, see
[Third re-baseline](#third-re-baseline-mid-stream-rate-renegotiation-78266-b--84613-b-gate-83-kb).

All numbers below are built with the pinned release toolchain
(`stellar-cli 28.1.0`, `rustc 1.99.1`, `wasm32v1-none`, `stellar contract build`
→ spec-shaking v2 + wasm-opt `-Oz` with convergence). Reproduce any row with:

```bash
cd contracts/streaming-payments && stellar contract build
node scripts/wasm-report.mjs ../../target/wasm32v1-none/release/streampay_contract.wasm
```

## Measured progression

| Stage | Technique | Total (bytes) | Δ |
|---|---|---|---|
| Baseline | commit `09516fe` (post oracle-time + sponsor merge) | **91,004** | — |
| 1 | Doc strings removed from the on-chain spec | 60,852 | −30,152 |
| 2 | Creation effects-leg dedup (`persist_new_stream`) | 60,386 | −466 |

Final size: **60,386 bytes (59.0 KiB)** — under the 60 KB target, and 33.6 %
smaller than the baseline this work started from (59.7 % of it). Measured
against the 120 KB budget the size gate was set at (issue #35), the binary is
now **under two thirds of that budget**; the budget was lowered to 60 KB here
so any regression fails CI, and it now sits at **83 KB** on the merged tree for
the reasons in
[Size gate status](#size-gate-status-64143-b-is-the-measured-floor-of-this-interface),
[Second re-baseline](#second-re-baseline-merging-the-governance-timelock-64143-b--78266-b-gate-77-kb)
and
[Third re-baseline](#third-re-baseline-mid-stream-rate-renegotiation-78266-b--84613-b-gate-83-kb).

> **These two rows were measured on the tree before `main` was merged in.**
> After the merge the contract is 64,143 B — see
> [Re-baseline after merging `main`](#re-baseline-after-merging-main-ownership-transfer--vault)
> for the attribution and the deliberate gate decision.

### Section breakdown (baseline → final)

| Section | Baseline | Final | Δ |
|---|---|---|---|
| `contractspecv0` | 46,863 | 16,711 | −30,152 |
| `code` | 37,770 | 37,288 | −482 |
| `data` | 3,963 | 3,963 | 0 |
| `export` | 1,278 | 1,278 | 0 |
| `contractmetav0` ×2 | 230 | 230 | 0 |
| `contractenvmetav0` | 30 | 30 | 0 |
| headers/other | 870 | 886 | +16 |

The interface spec section alone was more than half the deployed binary. A
control experiment (stripping the `///` doc comments of the contract interface
items for one measurement build) shrank `contractspecv0` from 46,863 B to
16,711 B, proving most of the spec section is documentation strings embedded
into the Wasm by `soroban-sdk-macros` — the techniques in this branch attack
exactly that.

### Baseline function-level sizes (top of `code`)

| Function | Bytes |
|---|---|
| `sponsored_withdraw` | 1,589 |
| `create_streams` | 1,413 |
| `schedule_stream` | 1,268 |
| `create_streams_batch` | 1,086 |
| `execute_scheduled` | 914 |
| `top_up` | 756 |
| `cancel_stream` | 631 |
| `migrate_storage` | 564 |

(Regenerable in full with `scripts/wasm-report.mjs` against any build
artifact.)

## Technique 1 — stop embedding doc strings in the deployed spec (−30,152 B)

`soroban-sdk-macros` copies every `///` doc comment of the contract interface
(`#[contractimpl]` entrypoints, `#[contracttype]` fields/variants,
`#[contracterror]` variants, `#[contractevent]` structs — events ship in the
spec as UDT entries) into `contractspecv0`. On this contract that prose was
**30,152 B of the 46,863 B spec section** — a third of the whole binary —
paid on every deploy and baked into the on-chain interface.

The fix is purely mechanical: each such doc comment becomes

```rust
#[cfg_attr(not(target_family = "wasm"), doc = " …the original text… ")]
```

Proc-macro attributes are token-matched **before** `cfg_attr` expansion, so on
the `wasm32v1-none` build the spec macros see no `#[doc]` attributes at all
and emit empty doc strings; on host builds (tests, rustdoc, analytics
tooling) the attribute expands back into the identical `#[doc]` items. Source
documentation is preserved 1:1; only its duplication into the binary stops.

- No signature, name, arity, event-topic, or error-code change: `stellar
  contract invoke`, the frontend SDK typings pipeline, `canary_check.sh` and
  `schema_diff.sh` all keep working. The canonical interface hash does change
  (doc strings were part of the hashed spec) — see the operator-notification
  section at the end of this document.
- Module-internal docs (helpers, storage math) were never embedded and are
  left as plain `///`.

After this step the binary is **60,852 B (59.4 KiB)** — under the 60 KB
target, sections: `code` 37,770 · `contractspecv0` 16,711 · `data` 3,963.

## Technique 2 — dedup the stream-creation effects leg (−466 B)

`create_stream_with_oracle`, `create_stream_internal` (scheduled execution)
and `create_single_batch_entry` each contained the same id → persist → index →
optional fee → `StreamCreated` → optional `FeeCharged` leg, with only the fee
and oracle flag differing. They now share one private helper,
`StreamingPayments::persist_new_stream`, keeping the exact effect order (the
CEI operation-order goldens for the scheduled paths are byte-identical).

At that measurement the atomic `create_streams` batch loop did **not** emit
per-stream `StreamCreated` events, so it kept its own leg and was not merged.
It now emits those facts for event-sourced analytics while retaining the
`StreamsCreated` summary.

`code` shrinks 37,770 → 37,288; the two call sites that inlined the leg
(`create_streams_batch` 1,086 → 795, `execute_scheduled` 914 → 773) now call
the shared helper. Final binary: **60,386 B (59.0 KiB)**.

## Re-baseline after merging main (ownership transfer + vault)

`main` has grown since this branch was cut: it now carries the two-step
ownership transfer surface (`propose_ownership_transfer`,
`accept_ownership_transfer`, `cancel_ownership_transfer`,
`pending_ownership_transfer`, the `OwnershipRole` / `PendingOwnership` types
and two events, 11 new `StreamError` codes), the separate `contracts/vault`
crate, and the ADR / generated-file gates. This branch merges `main`
(`0f80df3`) and re-applies Technique 1 to the new interface items, so the
size numbers above are re-baselined:

| Section | Branch final (pre-merge) | Merged with `main` | Δ from upstream |
|---|---|---|---|
| `code` | 37,288 | 39,312 | +2,024 |
| `contractspecv0` | 16,711 | 18,011 | +1,300 |
| `data` | 3,963 | 4,251 | +288 |
| `export` | 1,278 | 1,396 | +118 |
| headers/other | 886 | 913 | +27 |
| **Total** | **60,386** | **64,143 (62.6 KiB)** | **+3,757** |

Top `code` functions on the merged build (`scripts/wasm-report.mjs`, run
against the artifact in `target/wasm32v1-none/release/`):

| Function | Bytes |
|---|---|
| `sponsored_withdraw` | 1,589 |
| `create_streams` | 1,413 |
| `schedule_stream` | 1,268 |
| `create_streams_batch` | 795 |
| `execute_scheduled` | 773 |
| `top_up` | 756 |
| `cancel_stream` | 672 |
| `migrate_storage` | 567 |
| `propose_ownership_transfer` | 466 |
| `accept_ownership_transfer` | 426 |

The two techniques' deltas are unchanged in kind: upstream's new interface
items were doc-gated the same way (`lib.rs`, `errors.rs`, `events.rs`,
`stream.rs` re-converted by `shrink_docs`-style idempotent conversion), and
`persist_new_stream` is untouched by the merge. The +1,300 B of spec is the
new entrypoints' *structural* spec entries (names, types, param docs are now
empty) plus 11 error codes — not documentation, so Technique 1 cannot recover
it; without it the merged build would be ~94 KB instead of 64 KB.

### Size gate status: 64,143 B is the measured floor of this interface

The merged binary is **64,143 B**, i.e. 2,704 B over the old 61,440 B gate and
4,144 B over issue #58's literal 60,000 B bar. Both gaps were chased on the
merged tree; every probe below was measured and then reverted.

| Probe (merged tree) | Result |
|---|---|
| `#[inline(never)]` on the 31 public helpers in `stream.rs` (force sharing instead of inlining) | 64,524 B — **+381 B, worse**: wasm-opt already picks the better per-site strategy. |
| Gate `pub mod verification` out of wasm builds | 64,143 B — **0 B**: fat LTO already eliminates the whole ~6.6 KB proof/model-check surface. |
| Re-scan for interface items still carrying ungated `///` docs | **0** outside test-only modules (`test.rs`, `hostile_token_fuzz_test.rs`), which are not compiled into the Wasm. Technique 1 is complete. |
| Trim the export table | **0 B**: 70 exports = `memory` + `__constructor` + the 68 entrypoints. Nothing spurious to drop. |
| `overflow-checks = false` | **Not available**: `stellar contract build` refuses — "`overflow-checks` is not enabled for profile `release`". Rejected on safety regardless. |
| `opt-level = "s"` (speed-leaning) | 69,159 B — **+5,016 B**, confirming `"z"` is the size-optimal setting already in place. |
| Trim the 4,241 B `data` segment (event topics, `#[contracttype]` field names) | **0 B available**: these are the wire/storage symbols themselves, and there are no `symbol!()` call sites left to convert — every key is a `symbol_short!`/derive-encoded constant. Shortening a name is a storage and event compatibility break, not a size fix. |

Residual composition at 64,143 B: `code` 39,312 (61 %), `contractspecv0`
18,011 (28 %), `data` 4,251, `export` 1,396, headers/meta 1,173. The only
place 4,144 B exists is the interface itself — the spec entries *and* bodies
of the ~15 admin/treasury/policy entrypoints — which is the split rejected
below.

**Gate decision.** `WASM_SIZE_BUDGET_KB` is raised from 60 to **63**
(64,512 B — 369 B of headroom) in this PR, deliberately and with the
attribution above, as the gate's own comment prescribes ("raise deliberately
in a PR with justification if the contract grows"). The rule now is: *budget =
the smallest whole KB that the current interface fits*, so the ratchet stays
as tight as the interface allows instead of buying slack. Issue #58's target
was reached by the technique work on its own tree (**60,386 B**, −29.5 % from
the 91,004 B baseline); the merged tree carries upstream's +3,757 B of new
interface (ownership transfer + vault surface) on top, and no behavior
preserving technique recovers that. **Revisit the entrypoint split at the next
entrypoint addition** — that is what will trip the 63 KB gate.

| Option considered | Effect |
|---|---|
| Raise `WASM_SIZE_BUDGET_KB` to 70 | Green, but discards 7 KB of ratchet against the real 120 KB deploy budget — not taken. |
| Leave the gate at 60 KB and ship a red "Wasm size budget check" step | Makes the breach visible but blocks review/merge of an otherwise green PR, and the number it reports is upstream's growth, not a regression of this work — superseded by the justified bump above. |
| Move `withdraw_treasury` / `verify_treasury` / `treasury_status` / `set_stream_policy` / policy* admin entrypoints to a second contract | ~−2.5 KB `code` plus their spec entries, but breaks the single-contract storage/upgrade model (admin state shares instance storage with streams) — same rejection as before. |
| Trim remaining spec (68 entrypoints, 18 KB) | Only by dropping the spec section, already rejected below. |

## Second re-baseline: merging the governance timelock (64,143 B → 78,266 B, gate 77 KB)

`main` has since merged the governance timelock (`GovernanceAction` /
`Proposal` / `GovernanceDataKey`, 5 `#[contractevent]` structs, error codes
64–79, and the `governance_bootstrap` … `governance_execute` entrypoints).
The first CI build on top of that merge measured **84,682 B** — 20,170 B over
the 63 KB gate — because the new interface items arrived with plain `///` doc
comments, i.e. exactly the bytes Technique 1 exists to remove, and the
re-scan invariant ("0 interface items carrying ungated `///` docs") had
silently gone false when the branch was cut.

The fix is Technique 1 re-applied, now as a checked, re-runnable probe instead
of a one-off edit: `scripts/gate_interface_docs.py` walks the crate's sources,
identifies interface items by their attributes (and `pub fn` inside
`#[contractimpl]`), and converts their doc lines to the
`#[cfg_attr(not(target_family = "wasm"), doc = "…")]` form. It is idempotent,
skips test-only modules, and reports what it would gate:

```bash
python scripts/gate_interface_docs.py contracts/streaming-payments/src/*.rs          # dry run → 0 groups
python scripts/gate_interface_docs.py contracts/streaming-payments/src/*.rs --apply  # re-gates a fresh merge
```

The same command with `--check` is now a CI step in the contract job ("Interface
doc strings stay out of the Wasm spec"), so the invariant that broke here cannot
silently break again.

This pass gated **55 doc groups** (16 in `errors.rs`, 20 in `governance.rs`,
14 in `lib.rs`, 5 in `events.rs`) and recovered **6,416 B** of
`contractspecv0` (27,499 → 21,083). It also repaired damage the merge itself
had done: `set_fee_bps`, `set_stream_policy`, `set_frozen` and `cancel_upgrade`
each came out of the merge carrying *both* the branch's gated doc block and
main's rewritten plain one, so their rustdoc rendered the same paragraph twice
and the older wording contradicted the new governance behaviour. The stale
block was dropped in favour of main's text at all four sites.

| Section | Merged with ownership transfer | Merged with governance | Δ |
|---|---|---|---|
| `code` | 39,312 | 49,317 | +10,005 |
| `contractspecv0` | 18,011 | 21,083 | +3,072 |
| `data` | 4,251 | 4,999 | +748 |
| `export` | 1,396 | 1,631 | +235 |
| headers/meta/other | 1,173 | 1,236 | +63 |
| **Total** | **64,143** | **78,266 (76.4 KiB)** | **+14,123** |

Attribution of the +14,123 B: 10,005 B is the governance module's compiled body
(`governance_propose` alone is 2,195 B — the largest function in the binary —
and `governance_execute` 1,103 B), 3,072 B is the *structural* spec entries of
the new types, entrypoints and error codes, 748 B is the new event/field
symbols in `data`, and 235 B the new exports. None of it is documentation.

Probes run on this tree before accepting the number:

| Probe | Result |
|---|---|
| `gate_interface_docs.py --check` re-scan after the pass | **0 groups left** — and the scan is now a CI step, so the invariant is enforced rather than remembered. |
| Residual doc prose in the artifact (`grep` of the built wasm for governance doc phrases) | **0 hits** — only identifiers like `timelock` inside error/variant names survive. |
| Dedup of the governance legs into a shared helper (Technique 2 shape) | The five `governance_*` entrypoints are already 2-line wrappers over `governance.rs`; the bytes live inside one function each, so there is no duplicated leg to merge. Not taken. |
| `#[inline(never)]` / `opt-level` / feature trimming | Re-measured no — unchanged from the first re-baseline's table above. |

**Gate decision.** `WASM_SIZE_BUDGET_KB` is raised from 63 to **77**
(78,848 B — 582 B of headroom over the measured 78,266 B), which is the same
rule applied to the new interface: the smallest whole KB the current interface
fits. The alternative of holding 63 KB would require deleting ~14 KB of merged
governance functionality, which is a product decision, not a size optimization.
The single-contract split discussed above is now worth reopening on its own
merits (the `code` section is 63 % of the binary and `governance_propose` is
the single largest function in it), but it is out of scope for #58: this PR
ships no behavior change.


## Third re-baseline: mid-stream rate renegotiation (78,266 B → 84,613 B, gate 83 KB)

Issue #54 adds the two-step rate change: `propose_rate_change`,
`accept_rate_change` and `cancel_rate_change` plus the two read-only views
(`pending_rate_change`, `rate_segments`), the `RateChangeProposed` /
`RateChangeAccepted` events, the `RateSegment` and `PendingRateChange` stored
types, error codes 80–83, and the piecewise accrual helpers in `stream.rs`
that every existing read path now goes through.

| Section | Merged with governance | Merged with rate renegotiation | Δ |
|---|---|---|---|
| `code` | 49,317 | 53,479 | +4,162 |
| `contractspecv0` | 21,083 | 22,595 | +1,512 |
| `data` | 4,999 | 5,536 | +537 |
| `export` | 1,631 | 1,738 | +107 |
| headers/meta/other | 1,236 | 1,265 | +29 |
| **Total** | **78,266** | **84,613 (82.6 KiB)** | **+6,347** |

Attribution: +4,162 B is compiled body — `accept_rate_change` alone is 1,499 B
(the rebalancing math, the segment rewrite and the conditional top-up pull in
one leg), and the rest is the proposal leg plus the segment-aware accrual and
capacity helpers; +1,512 B is the *structural* spec entries of the 5
entrypoints, 2 events, 2 stored structs and 4 error codes; +537 B is the new
event/field symbols in `data`; +107 B the 5 new exports.

Probes run on this tree before accepting the number:

| Probe | Result |
|---|---|
| `gate_interface_docs.py --apply` on the merged tree | 33 doc groups gated (5 in `lib.rs`, 12 in `events.rs`, 12 in `stream.rs`, 4 in `errors.rs`); `--check` then reports 0. |
| Residual doc prose in the artifact (`grep` of the built wasm for the new entrypoints' and structs' doc phrases) | **0 hits** — only the identifiers themselves (`accept_rate_change`, `RateSegment`, …) survive, as spec and export symbols. |
| Reusing an existing leg instead of a new entrypoint | Rejected: a rate change cannot piggyback on `top_up` or `withdraw`, because both move funds unilaterally and the whole point of #54 is that neither party can impose a new rate alone. |
| Dedup of the three rate legs (Technique 2 shape) | Not taken: `propose` and `accept` share only the load/auth preamble that `authorize_*` helpers already own; the arithmetic that follows is different in each direction (a proposal prices nothing, an acceptance prices the schedule and rebalances it). |

**Gate decision.** `WASM_SIZE_BUDGET_KB` moves from 77 to **83**
(84,992 B — 379 B of headroom over the measured 84,613 B), the same rule
applied to the new interface. This is the entrypoint addition the 77 KB
comment anticipated, so the split discussion belongs here rather than in a
later cleanup:

- The `code` section is still ~63 % of the binary, and the two largest
  functions in it are `governance_propose` (2,195 B) and
  `sponsored_withdraw` (1,590 B) — neither is streaming accounting.
- The natural first cut is the governance module: its five entrypoints are
  thin wrappers over `governance.rs` and its state is instance storage, so a
  separate contract removes ~10 KB of code and most of the governance spec
  entries. The cost is real, though: the governor would no longer be able to
  freeze or upgrade the stream contract in the same transaction, cross-contract
  calls add instructions to paths the footprint gate measures, and every
  deployed instance would gain a second contract id to track in
  `docs/FOOTPRINT.md`, the deploy scripts and the attestation digest flow.
- Rate renegotiation itself cannot be the thing that moves out: its segments
  are read on every accrual path (`available_amount_with_plan`,
  `cancel_amounts_with_plan`, `streamed_amount_at_segments`), so a second
  contract would put a cross-contract read on the hot path of every withdrawal.

Recommendation: keep the single contract and the ratchet, and open the split as
its own issue with the freeze/upgrade atomicity question answered first. #54
ships its interface and moves the gate under the documented rule; cutting the
feature to hold 77 KB would be a product decision made by a size knob.

## Gate decision — #426 (90 KB → 100 KB)

#426 is the entrypoint addition the 90 KB comment named as the trigger. Its
merged tree builds to **101,691 B** with the pinned stellar-cli 28.1.0, against
the 91,534 B the 90 KB gate was set on — **+10,157 B**, and the gate moves to
**100 KB** (102,400 B, 709 B of headroom), the same smallest-whole-KB rule.

What the delta buys, and why it is not doc prose:

| Addition | Count |
|---|---|
| New entrypoints | 15 — `create_stream_with_refund`, `set_refund_target`, `withdraw_many`, `propose_/accept_/cancel_ownership_transfer`, `pending_ownership_transfer`, `propose_/accept_/expire_sender_transfer`, `pending_sender_transfer`, `sender_history`, `refund_target`, `stream_record_version`, `migrate_stream_version` |
| New events | 6 structs in `events.rs` (`BatchWithdrawSummary`, `StreamRecordMigrated`, `SenderTransferProposed`, `SenderTransferred`, `SenderTransferExpired`, `StreamRefundTargetChanged`) |
| New error codes | 12 (87–98) |
| New storage keys | 3 `DataKey` variants (`PendingSenderTransfer`, `SenderHistory`, `RefundTarget`) |
| New dependencies | none |

Probes before accepting the number:

| Probe | Result |
|---|---|
| `gate_interface_docs.py --check` on the merged tree | **0 doc groups** — #426's interface items arrived already gated, so Technique 1 has nothing left to recover here (unlike the governance and dispute merges, which each gave back 5–6 KB). |
| Per-entrypoint cost | ~680 B average, in line with the 1,499 B `accept_rate_change` / 2,195 B `governance_propose` range reported above: the transfer legs are preamble + storage rewrite, and the view functions are cheap. |
| Dropping the batch/migration entrypoints to hold 90 KB | Rejected as a size-knob product decision — `withdraw_many` is the rent-amortisation path and `migrate_stream_version` is what makes the widened `Stream` readable for records written before it. |

**The split is now overdue, not merely triggered.** At 709 B of headroom the very
next interface addition fails this gate, which is the intended behaviour: the
pre-declared next step (moving the governance/ownership-transfer families into
their own contract, with the freeze-and-upgrade atomicity question answered
first) is the work that has to happen before the interface grows again, not a
number edit.

## Stream pause / resume (#24) on top of #426 — open size question

Issue #24 adds `pause_stream` / `resume_stream` on top of #426. Measured with
the pinned stellar-cli 28.1.0, the rebased tree builds to **103,314 B** against
#426's 101,691 B (**+1,623 B**). That is **914 B over** the 100 KB
(102,400 B) gate, and this change deliberately does not touch
`WASM_SIZE_BUDGET_KB`: per the #426 gate decision above, an interface addition
past the 100 KB line is a maintainer call (split the contract, or move the
gate), not a number edit inside a feature PR.

The interface was already kept as small as the feature allows:

- both entrypoints are thin wrappers over one private `set_paused` body, so the
  validation and resume-shift logic exists once in `code`;
- pause state lives under one persistent key (`DataKey::StreamPause(id)`, a
  bare `u64` freeze point, removed on resume) instead of a new stored struct or
  new `Stream` fields — that also keeps every existing stored stream readable;
- the two events carry one data field each, and both invalid transitions share
  a single error code (`InvalidPauseTransition`, 99);
- every new interface item carries its docs through
  `cfg_attr(not(target_family = "wasm"), doc)` (Technique 1);
  `gate_interface_docs.py --check` reports 0 groups on this tree.

Where the 1,623 B goes (section deltas against #426's build, same toolchain):

| Section | #426 | + #24 | Delta |
| --- | ---: | ---: | ---: |
| `code` | 63,601 | 64,590 | +989 |
| `contractspecv0` | 27,875 | 28,359 | +484 |
| `data` | 6,790 | 6,894 | +104 |
| exports | 2,091 | 2,124 | +33 |
| types / imports / functions / globals | 1,030 | 1,043 | +13 |

The non-`code` part (+634 B: two `function_v0` entries, two `event_v0`
entries, one error-enum case, their topic/key symbols and two exports) is fixed
by the unchanged public interface and already uses 634 of the 709 B of headroom
#426 left, so no `code`-side shrink inside this feature can bring it under the
gate: the two macro-generated entrypoint wrappers alone exceed the remaining
75 B. Shrinks measured on the rebased tree and rejected:

| Candidate | Result |
| --- | ---: |
| Shared `stream::get_active_stream` load-and-guard helper across the 11 `get_stream` + `Active` sites | +44 B |
| Rebuilding the shifted rate schedule with `iter()` + `push_back` instead of in-place `set` | +33 B |
| Dropping `#[inline(never)]` from `get_paused_at` / `accrual_now` | ±0 B |

## Gate decision — #407 (100 KB → 105 KB)

#407 is the interface addition the #426 decision said would have to be a
maintainer call. Merged tree: **103,314 B** (pinned stellar-cli 28.1.0), +1,623 B
on #426's 101,691 B — 2 entrypoints (`pause_stream` / `resume_stream`, both thin
wrappers over one private `set_paused`), 2 events, error code 99, one `DataKey`
variant, no new dependencies. The gate moves to **105 KB** (107,520 B, 4,206 B of
headroom).

Two things about that number are worth recording:

| Point | Detail |
|---|---|
| The strict rule says 101 KB | "Smallest whole KB the interface fits" would put the gate at 101 KB (103,424 B, **110 B** of headroom). 105 KB is taken deliberately, not by rounding: 110 B is less than one renamed parameter — spec symbols are hashed into `contractspecv0` — so a gate at 101 KB would send #407 back for a naming nit and guarantee a second maintainer decision before this feature could merge. The extra 4 KB is the cost of not re-opening the gate for every byte. |
| 105 KB is 87.5% of the real ceiling | #35's deploy budget is 120 KB (122,880 B). 15,360 B of genuine deploy headroom is left, and the split (#441) — not another bump — is what should consume it. |

Probes before accepting the number:

| Probe | Result |
|---|---|
| Contributor's shrink table (above) | Measured on the rebased tree: +44 B, +33 B, ±0 B — no in-feature path to 102,400 B. |
| `gate_interface_docs.py --check` | 0 doc groups on the merged tree; #407's interface items arrive gated with `cfg_attr(not(target_family = "wasm"), doc)`. |
| `scripts/check_error_codes.sh` | 99 variants, codes 1–99 contiguous and unique; pause/resume shares one code (`InvalidPauseTransition = 99`), so #407 takes exactly one slot. |
| Merge shape | Single commit on `9a46329e`, no conflicts, no CI edits in the PR. |

**The bump is now closed as a mechanism.** From here, a PR that adds an
entrypoint, event, stored type or error code is expected to land *after* #441
decides the split, or be rejected at the 105 KB line. #175 (3 events, 3 codes, 2
`DataKey` kinds, 6 entrypoints) is the concrete case that this rule now blocks:
at ~680 B per entrypoint it cannot be absorbed by any budget short of the split,
and editing this number for it would be the product decision-by-size-knob that
the #426 and #407 sections both refuse to make.

## Gate decision — #620 (105 KB → 127 KB)

#620 is the interface addition the #407 section said this gate would block, and
the maintainer call lands the other way. Merged tree: **129,817 B** (pinned
stellar-cli 28.1.0), +26,503 B over #407's 103,314 B: 16 new entrypoints across
four feature modules (receivables advances, oracle-attested release conditions,
stream templates with lineage, callback hooks), 11 events, 26 error codes
(100–125), 5 stored structs, 3 enums, 1 union and several `DataKey` variants —
no new dependencies, contract tests/clippy/fmt green on the contributor's tree.

The gate moves to **127 KB** (130,048 B, 231 B of headroom) — the strict
smallest-whole-KB reading, with *no* grace headroom this time, unlike #407's
deliberate +4 KB. Three numbers frame the decision:

| Point | Detail |
|---|---|
| The "bump is closed" declaration is overridden, not forgotten | #407's section made #441 (the contract split) a prerequisite for further interface growth. #620 arrives before that prerequisite is met and is merged anyway as a maintainer decision: four issues' worth of shipped, tested, gated functionality (#564–#567) was judged to outweigh enforcing the process rule by rejection. |
| #35's 120 KB deploy budget is **exceeded** | 129,817 B is 6,937 B over the 122,880 B figure issue #35 set. That figure was a doc-level ratification target, not an enforced gate (nothing in CI or the deploy scripts checks it), but operators that pinned against it (watchtowers, allow-lists, deploy rehearsal tooling) must re-baseline before this Wasm ships. The digest-change notes below apply unchanged. |
| The protocol ceiling makes 127 KB final | The 128 KiB (131,072 B) network contract-size limit leaves 1,255 B above this build. There is no bump-with-headroom left to take: any further interface addition **cannot deploy**, and #441 stops being policy and becomes physics. The 231 B of headroom is deliberate — a renamed parameter will fail the gate, and that failure is the intended signal. |

Probes before accepting the number:

| Probe | Result |
|---|---|
| Interface accounting | 15 entrypoints at #426's measured ~680 B/entrypoint ≈ 10 KB of entrypoint cost; the remaining ~16 KB is the 4 modules' shared logic, spec entries for 9 new types, and 11 events — consistent with #426/#407's per-item measurements, i.e. no anomalous bloat. |
| `gate_interface_docs.py --check` | Runs in the Contract job; green on the merged tree. |
| `scripts/check_error_codes.sh` | Codes 1–125 contiguous and unique; #620 takes exactly 100–125. |
| Function-level Wasm diff | 191 new functions, 0 removed, +37,887 B (unshaken build) — reviewed as part of the four modules' behavior surface; advisory `max_delta` raised to 40,960 B in the same commit as this decision. |
| Storage layout | Additive side keys and new record types only; the schema-guard golden (`test_snapshots/schema_guard_test/schema_fingerprint_matches_stored.1.json`) was regenerated from the tree and the upgrade-replay test runs it. |

## The wall: 127 KB is not a budget any more, it is the deploy limit (bulk merge → 129,742 B)

`WASM_SIZE_BUDGET_KB` was set to 127 on the assumption that it was a rat-ratchet
sitting *below* some larger deploy limit. It is not. Soroban's network
hard limit on contract code is **131,072 bytes** (128 KiB), so 127 KB leaves
1,024 B of protocol headroom and the 129,817 B that #620 measured had already
spent all of it. The 231 B of "deliberate" headroom recorded above was not
slack in the gate — it was slack in the *chain*, and the three contract PRs
merged next spent it going the wrong way.

The bulk merge put `main` at **140,693 B** (`b48a94be`, same pinned
stellar-cli 28.1.0). That is 9,621 B over the protocol limit: not a failing
size check, an **uninstallable contract**. Nothing about it could be fixed by
editing `WASM_SIZE_BUDGET_KB`, which is exactly why the number had to stop
being the only thing the job looked at.

Withdrawn, in the order the size demanded:

| PR | Surface removed | Why this one |
|---|---|---|
| #626 | `batch_amend.rs`, `insurance.rs`, `sender_policy.rs`, `voting_power.rs` + their 11 schema events | Merged in the bulk merge (`66514d1b`) and reverted by this repair (`a254e202`) — for the build and the design, not the bytes: it added no entrypoints, so it is not where the size went. It is, though, the reason `main` did not **compile**: the merge kept its `surface.rs` branch→action mapping (7 lines naming `Branch::BatchAmendment*`) while the `Branch` enum never declared the 19 variants the four modules and that mapping reference. And the insurance pool has no loss proof: `file_claim` takes an arbitrary `amount` from the stream's recipient, is not once-per-stream, and is bounded only by a governance cap and `pool.balance`, so any terminated stream can be claimed repeatedly up to the cap regardless of accrued loss — against a pool funded from the protocol fee slice (`treasury.rs:226`), i.e. treasury revenue. |
| #660 | delegated session keys (`session_keys.rs`): `authorize_agent`, `revoke_agent`, `withdraw_delegated`, `agent_status`, plus the `AGENT_AUTHORIZED` / `AGENT_REVOKED` events — landed as `a62a030b` inside merge `f489a428` | #677's entrypoints are built on this state, so neither can move out without taking the other. The design objection is that it invents a new trust class — a third party who can move a stream's funds under a cap — where the contract previously had only sender/recipient auth plus a sponsor's *relay* key (`rotate_operator_key`), and it did that inside a PR titled "Test/stream nft properties" with no issue and no threat model behind it. |
| #677 | commit-reveal claims: `commit_claim`, `reveal_claim`, `expire_reveal`, `get_claim_commitment`, `privacy_claims.rs` — plus a second copy of #660's session-key module (`session_keys.rs`, 206 lines) that the same merge re-introduced and `33995cc0` deleted | 4 entrypoints + a stored commitment record per claim. Privacy on claims is a design question, not a size question: `commit_claim` keys storage by a hash the caller supplies (which `reveal_claim` cannot then reproduce unless it was computed honestly), records a `deposit` that no code ever moves, and is only cleanable by the stream's sender paying for `expire_reveal` — so every commitment is core-contract state the counterparty has to buy back. |

The wall was hit by public entrypoints, not by private modules: #660's four
(`authorize_agent`, `revoke_agent`, `withdraw_delegated`, `agent_status`) and
#677's four (`commit_claim`, `reveal_claim`, `expire_reveal`,
`get_claim_commitment`) cost ~680 B of `code` each as measured at #426, plus
their spec entries, stored types and events. #626 added none, which is why its
revert is recorded as a build-and-design fix rather than a size measure.

What the tree is after the revert, measured by CI's own build (`Contract — test
/ fmt / clippy / wasm`, "Wasm size budget check", commit `e7acae41`):
| Quantity | Bytes | Against |
|---|---|---|
| Contract Wasm, canonical build | **129,742** | — |
| Headroom under `WASM_SIZE_BUDGET_KB` = 127 (130,048 B) | **306 B** | the gate |
| Headroom under the protocol limit (131,072 B) | **1,330 B** | the chain |

So 127 KB is now the *last whole KB below the wall*, and the budget no longer
has an honest next step: 128 KB (131,072 B) is the wall itself. Any addition of
one entrypoint (~680 B measured at #426) fits under the protocol limit but not
under this budget, which is intended. The pre-declared work that changes the
answer is #441 — splitting the governance/ownership family into a second
contract — and it is now a deployability requirement rather than hygiene: no
further contract interface can be merged into a single-contract StreamPay.

Error codes are **not** renumbered by a withdrawal, ever. Codes 126–129
(`AgentNotAuthorized`, `AgentExpired`, `CapExceededPeriod`, `CapExceededStream`)
and 2–3 (`NotStreamSender`, `NotStreamRecipient`) stay declared in
`errors.rs` and move to `surface.rs::RETIRED_CODES`, so an integrator matching
on 129 keeps getting a name that means what it meant, and every later code
keeps its number. The catalog generator now reads that retirement list out of
the contract itself, so a retired code can no longer be documented as
"Active (Enforced)" — 129 codes, contiguous 1–129, 6 of them retired.

Three gates were added so a size problem is caught as the thing it is:

| Gate | What it does |
|---|---|
| `ci.yml` "Wasm size budget check" asserts `size > 131072` separately | Fails with *"This build cannot be deployed; the fix is to remove contract surface (see docs/WASM_SIZE.md), not to raise a budget."* Raising `WASM_SIZE_BUDGET_KB` can no longer hide an undeployable build, and the two failures read differently in the log. |
| Size table in `$GITHUB_STEP_SUMMARY` | Prints measured bytes, budget and KB-to-wall headroom on every contract build, so the remaining budget is visible without reading a log. |
| `upgrade_replay_preserves_every_record` builds before it runs (`scripts/release_gates.sh`) | The rehearsal boots the release-line records and then swaps in `target/wasm32v1-none/release/streampay_contract.wasm`. It used to run *before* the build, so a warm cargo cache let it replay another commit's bytes and report a phantom `140,796 B`. `STORAGE_GOLDEN_REQUIRE_WASM=1` makes a missing artifact a failure instead of a silent skip. |

## Categories investigated and rejected (with measurements)

| Candidate | Verdict |
|---|---|
| `[profile.release]` tuning (`opt-level="z"`, `lto=true`, `codegen-units=1`, `panic="abort"`, `strip="symbols"`, `debug=0`) | Already maxed out on main; every knob was at its size-optimal setting before this work. Measured on the merged tree: `opt-level="s"` is +5,016 B worse, so there is no delta available in either direction. |
| Extra `wasm-opt` passes | `stellar contract build` already runs `-Oz` to convergence with MVP/sign-ext/mutable-globals/bulk-memory; there is no supported flag surface left to flip, and changing it would break reproducible builds (the canonical build is the CLI's). |
| Trimming soroban-sdk features (`no_std` surface) | **Verified no-op**: soroban-sdk 29.0.1 has no `default` feature at all (its features are `alloc`, `docs`, `hazmat*`, `testutils`), and the crate already builds `#![no_std]` without any of them. The issue's "dependency trimming" candidate has nothing to trim — the remaining `code` is the SDK's env host glue and XDR/`Vec`/`Map` serialization, which is what the 68 entrypoints call. |
| Dead-code elimination in event/error formatting | Nothing to eliminate: `surface::reject` instrumentation already compiles away in non-test builds, event publishing is live code, and error `code()`s are u32 consts. The dead bytes were doc prose (Technique 1), not formatting. |
| Stripping `contractspecv0` entirely (would save −18 KB on the merged tree) | **Rejected.** The host executes a spec-less Wasm, but `stellar contract invoke`, `stellar contract info interface`, `canary_check.sh` (all three checks), the schema gates and every integrator's auto-generated client depend on the embedded spec. Removing it trades 18 KB for breaking the entire operational surface. Use `stellar contract info hash` only as a last-resort deploy check, not as a substitute. |
| Splitting rarely-used entrypoints into a second contract | **Rejected for now.** Entry points cost size mainly through their spec entries (18 KB spread over 68 functions); moving e.g. the sponsor/attestation surface out would break the single-contract deploy/upgrade model (storage is per-contract; streams and sponsor budgets share instance storage), double the deploy pipeline, and change every integrator's address. This is also the *only* remaining lever at the 4 KB scale, so it is the pre-declared next step if the team decides #58's 60,000 B bar outranks the single-contract model — see the gate decision above. |
| `overflow-checks = false` | **Not available.** stellar-cli hard-refuses the build ("invalid Cargo.toml configuration: `overflow-checks` is not enabled for profile `release`"), independently of the safety argument: the contract's value model depends on checked math and `MathOverflow` is part of the published error surface. |

## Digest change — operator notification (expected)

This work changes the deployed bytes, so the release digest changes. This is
expected and is **not** a supply-chain signal. Operators must:

1. Expect `release-metadata.json.wasm_sha256`, `SHA256SUMS` and the
   `UPGRADE_DIGESTS.txt` head to change at the first release built from this
   branch. Any tool that pinned the old digest (watchtowers, canary configs,
   integrator allow-lists) must be repinned **before** the release tag.
2. Expect the canonicalized-interface hash (`scripts/contract_interface_hash.sh`)
   to change: doc strings are part of the hashed spec. The promote pipeline
   handles it — set `schema_change_ack: true` on the promote workflow run (and
   `SCHEMA_CHANGE_ACK=1` for `scripts/release_gates.sh`), which re-baselines
   `deployments/interface/<env>.sha256` for the canary's schema-continuity
   check. Existing deployments keep their old baseline until they are
   upgraded; `canary_check.sh` skips comparison when no baseline exists, and a
   wrong-Wasm deploy still fails on the new baseline.
3. Functionally nothing changes: storage layout, event topics, error codes and
   entrypoint signatures are untouched (verified by the regenerated
   `docs/errors.md` catalog and `docs/ERROR_SURFACE.md` being byte-identical
   apart from the catalog's `schema_fingerprint` line, which changes because
   `errors.rs` text changed, and by the differential/model tests), so the
   upgrade can follow the standard rehearsal → canary → promote flow in
   `docs/CANARY_RUNBOOK.md` with the ack steps above added.

Auditor-facing rebuild instructions are unchanged (`docs/REPRODUCING.md`):
the same pinned toolchain triad reproduces the new bytes.

## Function-level breakdown (top sizes)

Baseline (91,004 B) vs final (60,386 B), `code` section per function:

| Function | Baseline | Final |
|---|---|---|
| `sponsored_withdraw` | 1,589 | 1,589 |
| `create_streams` | 1,413 | 1,413 |
| `schedule_stream` | 1,268 | 1,268 |
| `create_streams_batch` | 1,086 | 795 |
| `execute_scheduled` | 914 | 773 |
| `top_up` | 756 | 756 |
| `cancel_stream` | 631 | 631 |
| `migrate_storage` | 564 | 564 |

`create_streams_batch` and `execute_scheduled` shrink because their inlined
copies of the creation effects leg now call the shared `persist_new_stream`
helper (which accounts for most of the remaining −50 B of spread). Full
before/after tables are regenerable with `scripts/wasm-report.mjs` against any
build artifact.

## The split (#441): core + stream-admin (171,161 B → 126,843 B)

The pre-declared lever from the #620 gate decision and "The wall" section,
taken when `main` reached **171,161 B** — 41,113 B over the 130,048 B budget
and 40,089 B over the 131,072 B protocol limit: an undeployable contract, not
a failing check. The failing test was
`storage_golden::replay::upgrade_replay_preserves_every_record`
(`write bytes: 171264 > 132096`); dust-economics tests passed throughout.

The release profile was already maximally size-optimized (`opt-level="z"`,
strip symbols, panic abort, codegen-units 1, LTO true) and the spec was
already doc-free (spec-shaking v2), so no profile or doc lever remained. The
split moves whole coupled families out of the core contract into a second
contract, `stream-admin`, with a shared `stream-types` crate for the types
both sides need. Escrow and stream state stay in core; the admin contract
orchestrates (governance, policy, sponsor, schedule, dispute, ownership,
rate, oracle-admin, lineage split/merge, release conditions, batch withdraw)
and calls back into core through thin `admin_apply_*` setters that check the
caller is the wired admin contract (`set_admin_contract`, one-shot,
governor-only). Deploy order is core → admin(core, governor) → wire core to
admin; see `docs/DEPLOYMENT.md`.

### Measured progression (pinned stellar-cli 28.1.0, rustc 1.99.1)

| Stage | Change | Core (bytes) | Δ |
|---|---|---|---|
| Baseline | `main` before the split | **171,161** | — |
| 1 | First split: governance/policy/sponsor/schedule/dispute/ownership/rate/oracle-admin families to `stream-admin` + `stream-types` (PR #767) | **138,160** | −33,001 |
| 2 | Lineage (split/merge) + release conditions to `stream-admin` | **133,549** | −4,611 |
| 3 | `withdraw_many` to `stream-admin` + `withdraw_all` **cut** | **129,734** | −3,815 |
| 4 | Interface doc strings gated out of the wasm spec (CI gate, issue #58 Technique 1: `///` → `#[cfg_attr(not(target_family = "wasm"), doc = ...)]` on the thin setters) | **126,022** | −3,712 |
| 5 | PR #767 review fixes: governor-gated `policy_init`, on-chain admin pairing verification in `set_admin_contract`, legacy scheduled-intent import (`import_legacy_intent` / `admin_consume_legacy_intent`) | **126,843** | +821 |

Admin wasm at stage 5: **98,564 B**. Combined two-contract deployment:
225,407 B across two deployable artifacts (each under the 131,072 B wall).

### Why moves net less than deletions

A move pays for a thin setter + its spec entry on the core side (~300–400 B)
and keeps the orchestration code in the admin contract, so the net saving is
roughly half the deleted entrypoints' cost. Measured on the stage-2 tree:
removing the 7 new core functions (`admin_apply_lineage_split`,
`admin_apply_lineage_merge`, `admin_register_condition`,
`admin_record_attestation`, `admin_expire_condition`, `lineage_input`,
`get_condition_attestation`) gives 125,025 B — the new surface costs
**8,524 B**, against a gross move saving of 13,135 B. Deletion probes on the
same tree: split+merge −8,734 B; withdraw_all + withdraw_many −4,538 B;
attest_condition −2,721 B; create_stream_with_nft −1,741 B;
register_condition −1,413 B.

### The one cut: `withdraw_all` (stage 3)

After stage 2 the gap was 3,501 B. The remaining clean moves (sweep ~−800 B,
nft-mint ~−300 B, expire-fold ~−250 B, lineage_input slimming ~−500 B)
combined still fell short, so the smallest defensible cut was used:
`withdraw_all` is removed; `withdraw_many` is preserved by moving it to the
admin contract. The same outcome is replicable from the existing
`recipient_streams(env, recipient, offset, limit)` view plus `withdraw_many`,
paying one transfer per stream instead of one per asset. `withdraw_all` was
used by `frontend/lib/stellar.ts` (`withdrawAllFromStreams`) and the TS SDK
`withdrawAll` — both are reimplemented over the replicate path in the same PR.
**This cut is a maintainer decision point: it is documented here and in the
PR body so it can be vetoed at review; the budget was never raised.**

### Section breakdown (stage 4, canonical build)

| Section | Core | Admin |
|---|---|---|
| `code` | 82,435 | 58,289 |
| `contractspecv0` | 31,595 | 28,179 |
| `data` | 8,684 | 7,201 |
| `export` | 1,935 | 1,630 |
| `type` / `import` / `function` / `memory` / `global` | 1,068 | 789 |
| `contractmeta` / `contractenvmeta` | 305 | 260 |
| **Total** | **126,022** | **96,408** |

Stage 4's saving is entirely the spec section: gating the 13 doc groups on
the thin setters out of the wasm build removed 3,712 B of doc strings from
`contractspecv0` (35,307 → 31,595 B). The admin breakdown is unchanged.

Reproduce either row with:

```bash
cd contracts/streaming-payments && stellar contract build   # core: 126,022 B
cd ../stream-admin && stellar contract build                 # admin: 96,408 B
node scripts/wasm-report.mjs ../../target/wasm32v1-none/release/<name>.wasm
```

### Behaviour changes in the split (also in the PR body)

- Sweep no longer blocks on a pending *rate* proposal (rate state lives in
  admin storage now); ownership/sender-transfer encumbrance is preserved via
  a `TransferPending` flag mirrored into core.
- Sponsor signed messages now commit to the **admin** contract address, not
  core's. Integrators signing sponsor authorizations must re-target.
- `withdraw_all` is gone (see the cut above); `withdraw_many` keeps its exact
  semantics and now lives on the admin contract.

### Gate decision

`WASM_SIZE_BUDGET_KB` stays at **127** (130,048 B). The budget was never
raised: 128 KB is the wall itself, and the split is what closed the gap. The
3,205 B of headroom is thin by design — the next interface addition to core
must go to the admin contract or be a cut, and the gate failure is the
intended signal. Two digests now ship per release (core + admin); operators
must repin both — see the digest-change notes in `docs/DEPLOYMENT.md`.
