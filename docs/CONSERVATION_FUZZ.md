# Value-Conservation Property Fuzzing

StreamPay enforces strict economic and balance conservation guarantees across all state transitions.
Every state-mutating entrypoint must satisfy the invariant that funds locked in the contract
exactly account for active stream obligations and protocol treasury fee reserves, without any leakage,
rounding slippage, or unauthorized balance drift.

---

## 1. Value Conservation Invariant Formulation

### 1.1 Per-Stream Invariant
For every stream $s$ registered in the contract:
$$\text{deposit}(s) = \text{withdrawn}(s) + \text{available\_recipient}(s, t) + \text{refundable\_sender}(s, t)$$

Where:
- $\text{deposit}(s)$: Total tokens locked for stream $s$ (initial deposit plus all subsequent top-ups).
- $\text{withdrawn}(s)$: Cumulative tokens paid out to the recipient via `withdraw` or `withdraw_max`.
- $\text{available\_recipient}(s, t)$: Accrued tokens redeemable by the recipient at timestamp $t$:
  $$\text{available}(s, t) = \min(\text{streamed}(s, t), \text{deposit}(s)) - \text{withdrawn}(s)$$
- $\text{refundable\_sender}(s, t)$: Unaccrued escrow refundable to the sender if cancelled at timestamp $t$:
  $$\text{refundable}(s, t) = \begin{cases}
  \text{deposit}(s) - \min(\text{streamed}(s, t), \text{deposit}(s)) & \text{if } s \text{ is Active} \\
  0 & \text{if } s \text{ is Depleted or Cancelled}
  \end{cases}$$

Since issue #54, $	ext{streamed}(s, t)$ is the piecewise sum over the stream's
accepted rate schedule (§3.1 of `docs/ARCHITECTURE.md`) rather than one
`deposit / duration` quotient — the invariant itself is unchanged, because an
acceptance rewrites `deposit` to exactly what its schedule accrues at
`end_time`.

The remaining active escrow obligation for stream $s$ is:
$$\text{escrow}(s) = \text{deposit}(s) - \text{withdrawn}(s) = \text{available\_recipient}(s, t) + \text{refundable\_sender}(s, t)$$

### 1.2 Contract-Wide Balance Conservation
For every token asset $T$ (Native XLM, Stellar Asset Contract tokens):
$$\text{Balance}_{\text{contract}}(T) = \sum_{s \in \text{Streams}(T),\, s \text{ is Active}} \big(\text{deposit}(s) - \text{withdrawn}(s)\big) + \text{TreasuryFeesRetained}(T)$$

Where:
$$\text{TreasuryFeesRetained}(T) = \text{treasury\_status}(T).\text{charged\_total} - \text{treasury\_status}(T).\text{withdrawn\_total} = \text{treasury\_status}(T).\text{collectible}$$

No operation may violate this equality at any point in time.

---

## 2. Tested Entrypoints

The property fuzz campaign targets all 11 state-mutating entrypoints plus ledger
time (12 operations in the campaign's own alphabet; the `conservation` target
additionally drives the two pause operations 13–14, which the weekly campaign's
alphabet does not carry yet — see §2.1):
1. `create_stream`: Opens a single stream, pulls deposit from sender, collects protocol fee.
2. `create_streams`: Atomically opens a batch of streams with mixed recipients/assets, grouping token pulls and fees.
3. `withdraw`: Recipient claims a specific accrued amount $\le \text{available}$.
4. `withdraw_max`: Recipient atomically claims all currently available tokens.
5. `top_up`: Sender deposits additional tokens into an ongoing stream, extending duration/payout.
6. `cancel_stream`: Sender or recipient (if `cancelable`) terminates stream; recipient receives accrued funds, sender receives pro-rata refund.
7. `withdraw_treasury`: Governor withdraws accumulated fee revenue to vault address.
8. `advance_time`: Advances ledger timestamps arbitrarily across start, mid-flight, end, and post-duration bounds.
9. `propose_rate_change`: Either party offers a new `amount_per_second` for the
   rest of the window (the campaign proposes from the sender, with a rate
   clamped into the contract's positive-rate domain).
10. `accept_rate_change`: The counterparty accepts, rebalancing escrow in the same
    transaction — pulling a shortfall or refunding freed escrow.
11. `cancel_rate_change`: The proposer withdraws an open offer.
12. `advance_time` across an acceptance boundary, so the same stream is priced
    before, at, and after a renegotiation.
13. `pause_stream`: the sender freezes accrual at the stream's current clock.
    Available-to-withdraw does not move while the stream is frozen, and the
    recipient can still claim what accrued before the pause.
14. `resume_stream`: the sender credits the paused interval back onto the
    window, so accrual continues at the original rate and the full deposit still
    streams.
15. `split_stream` (#197): the recipient splits a stream into two children. The
    campaign asserts that the children's summed `withdrawn`, `available` and
    refundable remainder equal the parent's at the split, and that the
    contract's token balance does not move.
16. `merge_streams` (#197): two compatible streams merge into one, with the same
    before/after value check. Split and merge children join the stream set, so
    every later op (and Invariants 1–3) runs on them too.

After every step the campaign checks the schedule invariant on top of balance
conservation: for each Active stream with a non-empty `rate_segments`, the
reference model's accrual of that schedule must equal `withdrawn + available`
at the stream's accrual clock, and its accrual at `end_time` must equal
`deposit` exactly. A rate change that rounded the past, or that left the
schedule and the escrow disagreeing by one token, fails there rather than in a
payout path.

### 2.1 The accrual clock is not always ledger time

Since pause/resume merged, the contract prices a stream at
`stream::accrual_now` — ledger time while it runs, the freeze point while it is
paused — so the oracle has to price it at the same instant or the two disagree
about a stream that is behaving correctly. Both rules now live in the reference
model, so the spec carries pause rather than leaving it only in the contract:

- `streampay_model::accrual_clock(now, paused_at)` is the clock invariant 3
  prices the stored schedule at. The harness records the freeze point from its
  own ledger clock when a `pause_stream` call succeeds rather than reading
  `DataKey::StreamPause` back, so the oracle stays independent: if `pause_stream`
  ever froze at a different instant than the call, the divergence is reported.
  Every stream in this target is created without an oracle, so
  `oracle::resolve_stream_time` returns ledger time and the two clocks coincide.
- `streampay_model::resume_shift(now, paused_at, start_time, end_time)` is the
  window the resume must produce: only the part of the pause that fell inside
  `[start_time, end_time]` is credited. The target asserts a successful
  `resume_stream` against it on three points — `start_time` and `end_time` both
  move by exactly that shift, `deposit` does not move, and `withdrawn +
  available` at the resume instant is unchanged, which is the property that makes
  the freeze-point bookkeeping above worth trusting.

This clock is what the 2026-10-27 nightly was missing: it priced the model at
raw ledger time while the stream was frozen and reported
`schedule accrual diverged from the model` on a correct contract. That input is
kept as `fuzz/regressions/conservation/pause-clock-2d4236f0.bin` and replayed by
`.github/workflows/fuzz-gate.yml` on every pull request, so the oracle cannot
silently drift back.

---

## 3. Running the Fuzz Campaign

### Prerequisites
Install nightly Rust toolchain and `cargo-fuzz`:
```bash
rustup toolchain install nightly --profile minimal
cargo +nightly install cargo-fuzz
```

### Local Execution
To execute the value-conservation fuzz campaign:
```bash
cd fuzz
cargo +nightly fuzz run conservation -- -max_total_time=300 -rss_limit_mb=4096
```

For a continuous, deep overnight run:
```bash
cargo +nightly fuzz run conservation -- -max_total_time=1800 -rss_limit_mb=4096
```

---

## 4. Shrinker Reproduction Path

When libFuzzer encounters an invariant violation or unexpected failure, it writes a raw crash artifact to `fuzz/artifacts/conservation/crash-<hash>`.

### 4.1 Minimizing the Failure Sequence (libFuzzer `tmin`)
Run libFuzzer's testcase minimizer to reduce the failure input to the minimal sequence of actions:
```bash
cd fuzz
cargo +nightly fuzz tmin conservation artifacts/conservation/crash-<hash> -artifact_prefix=artifacts/conservation/minimized-
```
The resulting minimized file `minimized-<hash>` isolates the exact minimal set of transactions needed to trigger the regression.

### 4.2 Replaying a Crash Artifact
To reproduce and step through a specific failure in a debugger or test run:
```bash
cd fuzz
cargo +nightly fuzz run conservation artifacts/conservation/crash-<hash>
```

### 4.3 Converting to Unit Regression Test
When filing a bug or adding a permanent regression test:
1. Decode the binary artifact into the human-readable `ConservationCampaign` action list.
2. Add a deterministic test case to `contracts/streaming-payments/src/test.rs` under `property_value_conservation_multi_token_state_machine`.
3. Verify via `cargo test property_value_conservation`.

---

## 5. Cross-Contract Conservation Fuzzing (Issue #834)

### 5.1 Target: `cross_contract_conservation`

Drives randomized sequences across both core (streaming-payments) and stream-admin
contracts in one Soroban test env. Asserts after every step:

1. Per-stream: `0 ≤ withdrawn ≤ streamed ≤ deposit`
2. Global solvency: `core token balance ≥ Σ(deposit − withdrawn)` over live streams, per asset
3. Admin-reported totals equal core-settled totals

Sequences mix: create/top-up/withdraw/withdraw_max, admin withdraw_many (strict and
non-strict, duplicate/foreign/terminal ids in batch), pause/resume, cancel, and
governance propose/execute paths that reach admin_apply.

### 5.2 Running the Cross-Contract Campaign

#### Bounded PR-time run (CI):
```bash
cd fuzz
cargo +nightly fuzz run cross_contract_conservation -- -max_total_time=60 -rss_limit_mb=4096
```

#### Longer local/nightly run:
```bash
cd fuzz
cargo +nightly fuzz run cross_contract_conservation -- -max_total_time=1800 -rss_limit_mb=4096
```

#### Via campaign runner:
```bash
scripts/fuzz/campaign.sh --hours 8 --jobs 4 --targets cross_contract_conservation
```

### 5.3 Invariants Asserted

After every operation (including failed/rejected operations where the spec requires
state unchanged), the harness checks:

- Per-stream conservation: `deposit == withdrawn + available + refundable`
- Global solvency: `contract_balance >= sum(active_escrows) + fees_retained` per asset
- Admin-reported totals: `admin_withdrawn_total == admin_settled_total`

### 5.4 Edge Cases Covered

- Batch containing the same id twice (duplicate ids)
- IDs of another recipient (foreign ids)
- Depleted/cancelled streams mid-sequence (terminal ids)
- Frozen core with admin calls in flight (must fail, not settle)
- Admin wiring absent/wrong (calls must fail, not settle)
- Multi-asset sequences (per-asset solvency independently)

### 5.5 Seeded Bug Demonstration

To demonstrate the harness catches a conservation break, deliberately break a
settlement amount in a scratch branch and run:

```bash
cd fuzz
cargo +nightly fuzz run cross_contract_conservation -- -max_total_time=60 -rss_limit_mb=4096
```

The harness will panic with a conservation invariant violation, producing a crash
artifact in `fuzz/artifacts/cross_contract_conservation/`.
