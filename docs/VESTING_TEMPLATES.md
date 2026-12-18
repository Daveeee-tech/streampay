# Vesting Schedule Templates (#790)

Vesting schedule templates extend StreamPay's template system with three deterministic, base-unit-exact presets:

1. **Cliff + Linear (`CliffLinear`)** — 0 accrued before `cliff_seconds`, an optional `cliff_weight_bps` unlock at the cliff, and linear accrual over the remaining window `[start + cliff_seconds, end)`.
2. **Graded (`Graded`)** — `step_count` equal-interval discrete unlocks of `interval_seconds` each (optionally preceded by `cliff_seconds`), with the final step absorbing any `i128` integer division remainder.
3. **Stepped Tranche (`SteppedTranche`)** — custom `tranche_weights` in basis points (`sum == 10_000`) across `n` intervals, with the final tranche absorbing any `i128` remainder.

## Placement & Wasm Budget Rationale

Core `contracts/streaming-payments` has only ~3.2 KB of Wasm headroom under the 130,048 B CI budget (`docs/WASM_SIZE.md`). Therefore:
- `VestingKind`, `VestingScheduleDescriptor`, and `VestingTemplate` live in `contracts/stream-types`.
- Descriptor validation, versioned template storage, and segment expansion live in `contracts/stream-admin/src/vesting.rs`.
- Instantiation calls `create_stream` on core and installs the pre-validated `RateSegment`s via `admin_set_rate_segments`, reusing core's single `streamed_amount_at_segments` accrual path with zero parallel vesting engine.

## Worked Base-Unit Examples

### 1. Cliff + Linear (`deposit = 1_000`, `duration = 100s`, `cliff = 20s`, `cliff_weight_bps = 2_500`)

| Timestamp | Elapsed (s) | Segment 1 (Cliff) | Segment 2 (Linear 80s) | Total Accrued |
|---|---:|---:|---:|---:|
| `1019` | 19 | 0 | 0 | `0` |
| `1020` | 20 | 250 | 0 | `250` |
| `1060` | 60 | 250 | 375 | `625` |
| `1100` | 100 | 250 | 750 | `1_000` |

### 2. Graded (`deposit = 100`, `duration = 30s`, `step_count = 3`, `interval = 10s`)

`100 / 3 = 33` remainder `1`; the last tranche absorbs the remainder (`33 + 1 = 34`):

| Timestamp | Step | Allocation | Cumulative Accrued |
|---|---:|---:|---:|
| `1010` | 1 | 33 | `33` |
| `1020` | 2 | 33 | `66` |
| `1030` | 3 | 34 | `100` |

### 3. Stepped Tranche (`deposit = 10_000`, `duration = 40s`, `weights = [1000, 2000, 3000, 4000]`)

| Timestamp | Tranche | Weight (bps) | Allocation | Cumulative Accrued |
|---|---:|---:|---:|---:|
| `1010` | 1 | 1,000 | 1,000 | `1_000` |
| `1020` | 2 | 2,000 | 2,000 | `3_000` |
| `1030` | 3 | 3,000 | 3,000 | `6_000` |
| `1040` | 4 | 4,000 | 4,000 | `10_000` |
