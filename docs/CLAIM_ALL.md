# Batch Claim-All (replacement path) Architecture & Footprint Analysis

> **The `withdraw_all` entrypoint was cut in #441.** It is what pushed the
> core wasm over the 130,048 B budget, and the split alone could not close
> the gap: the same outcome is replicable from `recipient_streams` +
> admin `withdraw_many`, so the entrypoint was removed rather than moved.
> This document now specifies the replacement flow — the claim-all behaviour
> clients get, its security invariants, error-isolation semantics, and
> storage footprint. The old single-transaction, per-asset-aggregated
> `withdraw_all` no longer exists on either contract; `WithdrawAllResult`
> survives only as the frontend's return shape
> (`frontend/lib/stellar.ts`, `withdrawAllFromStreams`).

---

## 1. Overview & Replacement Flow

Claim-all is now a client-side flow over two contracts:

1. Page the recipient's stream ids through the core `recipient_streams`
   view (`recipient`, `offset`, `limit`, clamped to `MAX_PAGE_SIZE = 50`).
2. Settle them in `withdraw_many` chunks of at most `MAX_WITHDRAW_BATCH = 20`
   against the stream-admin contract, non-strict (`strict = false`).
3. Aggregate the settled amounts per asset from each stream's token.

It is the index-driven sibling of a single `withdraw_many`: `withdraw_many`
claims an explicit list of up to `MAX_WITHDRAW_BATCH` ids and pays one
transfer per stream, while claim-all walks a page of the recipient's own
index and pays one transfer per stream per chunk. Both run every stream
through the same checks and accrual math as `withdraw_max`.

```rust
// stream-admin: one chunk of the claim-all flow.
pub fn withdraw_many(
    env: Env,
    recipient: Address,
    stream_ids: Vec<u64>,
    strict: bool, // false: settle what can settle, report the rest per entry
) -> Result<Vec<WithdrawEntry>, StreamError>

#[contracttype]
pub struct WithdrawEntry {
    pub stream_id: u64,
    pub amount: i128, // tokens delivered; 0 when the entry was skipped
    pub code: u32,    // 0 once settled, else the StreamError code
}
```

### Result shape (frontend)

```rust
// Kept as the frontend's return type; no contract returns this anymore.
pub struct WithdrawAllResult {
    pub transfers: Vec<AssetTransfer>, // settled amounts, summed per asset
    pub successful_stream_ids: Vec<u64>,
    pub failed_streams: Vec<ClaimFailure>,
    pub next_offset: Option<u32>,
}
```

Differences from the removed entrypoint, stated plainly:

- **One transaction per chunk, not one per claim.** A 50-stream page
  submits three transactions (20 + 20 + 10). There is no atomicity across
  chunks: if the second chunk's transaction fails to submit, the first
  chunk's settlements stand and the caller retries from the failed chunk.
- **One transfer per stream, not one per asset.** The old call aggregated
  payouts per asset on-chain; the replacement pays per stream (as
  `withdraw_many` does) and aggregates per asset only in the client's
  returned `transfers` list.
- **No `PageBounds` argument anymore.** Paging is the client's job:
  `recipient_streams` takes `offset`/`limit` directly.

---

## 2. Index Pagination & Continuation Token Design

To prevent transaction exhaustion, unbounded looping, and Soroban ledger entry footprint limit breaches, claim-all enforces pagination aligned with StreamPay's discovery index:

- **Maximum Page Size (`MAX_PAGE_SIZE = 50`)**:
  Callers may request a `limit` up to 50 stream ids from the index.
  `withdraw_many` additionally caps each settling chunk at
  `MAX_WITHDRAW_BATCH = 20`.
- **Continuation Token (`next_offset`)**:
  If the recipient has more streams than the processed window
  (`offset + processed < total`), `WithdrawAllResult.next_offset` returns
  `Some(next_offset)`. If all streams for the recipient have been read,
  `next_offset` returns `None`.
- **Non-Truncation Guarantee**:
  Streams are never silently dropped or truncated. Clients loop using
  `next_offset` until `next_offset == None`.
- **Index Stability**:
  Because `RecipientStreams` is strictly append-only (terminal/depleted streams maintain their index slot), numeric offsets remain completely stable across multiple sequential transactions.

---

## 3. Partial-Failure Decision Table

Per-stream conditions found *before* any tokens move never revert the whole chunk. This ensures that a single unstarted, already-withdrawn, or depleted stream does not block claiming from other valid streams. A refused token transfer is the one exception (see §5).

| Scenario | Condition | State Mutation | Event Emitted | Return Value Entry | Chunk Reverts? |
|---|---|---|---|---|:---:|
| **Unauthorized caller** | Caller does not satisfy `recipient.require_auth()` | None | None | Reverts with host auth error (`NotAuthorized`) | **Yes** (Atomic auth check) |
| **Contract frozen** | Contract maintenance flag is set (`ContractFrozen`) | None | None | Reverts with `StreamError::ContractFrozen` (code 36) | **Yes** (Safety circuit breaker) |
| **Stream not found** | `stream::get_stream(id)` fails | None | None | `ClaimFailure { stream_id, error_code: 1 }` | **No** (Isolated per stream) |
| **Wrong recipient** | `stream.recipient != recipient` | None | None | `ClaimFailure { stream_id, error_code: 12 }` | **No** (Isolated per stream) |
| **Non-active stream** | `stream.status == Cancelled` or `Depleted` | None | None | `ClaimFailure { stream_id, error_code: 5 }` | **No** (Isolated per stream) |
| **Nothing to withdraw** | Accrued balance `<= 0` (unstarted or fully withdrawn) | None | None | `ClaimFailure { stream_id, error_code: 13 }` | **No** (Isolated per stream) |
| **Math overflow** | Accrual arithmetic, `withdrawn + amount`, or the per-stream total would overflow | None | None | `ClaimFailure { stream_id, error_code: 11 }` | **No** (Isolated per stream) |
| **Token transfer failed** | A per-stream `try_transfer` rejects/fails | Discarded by the host | Discarded by the host | Reverts with `StreamError::RecipientPayoutFailed` (code 28) | **Yes** (see §5) |
| **Successful claim** | Stream active, `available > 0`, token transfer succeeds | `s.withdrawn += amount`, marks `Depleted` if drained | `Withdrawn` published per stream | Stream ID in `successful_stream_ids`; amount added to the asset total in `transfers` | **No** (Succeeds) |

---

## 4. Resource Footprint & Ledger Entry Limit Analysis

In Soroban (Stellar Protocol 20+), transactions are bound by two hard resource constraints:
1. **CPU Instruction Budget**: 100,000,000 instructions per transaction.
2. **Ledger Entry Limit**: A transaction may touch at most **64 ledger entries** (read/write combined).

### 4.1 Storage Footprint Breakdown

Each `withdraw_many` chunk transaction touches:
- **Instance Entry**: 1 entry (`ContractFrozen` check).
- **Per-Stream Entries**: 1 persistent entry per stream (`Stream(id)`).
- **Token Contract Entries**: ~2–3 entries per unique asset (token instance, sender balance, recipient balance).

For $N$ streams and $T$ unique tokens (per chunk, $N \le 20$):
$$\text{Ledger Entries} = 1 + N + 3T$$

When $T = 1$ asset:
- $N = 1$: $1 + 1 + 3 = 5$ entries (safe)
- $N = 10$: $1 + 10 + 3 = 14$ entries (safe)
- $N = 20$: $1 + 20 + 3 = 24$ entries (safe, $< 64$)

The 20-stream chunk cap keeps every claim-all transaction far inside the
64-entry cliff; the old 50-stream single call needed 55 entries and was
one asset away from it.

### 4.2 Benchmark Measurements

Measured via [`contracts/streaming-payments/examples/storage_benchmark.rs`](../contracts/streaming-payments/examples/storage_benchmark.rs) on the replacement path (2026-12-10, pinned stellar-cli 28.1.0):

| Stream Count | Execution Strategy | CPU Instructions | Memory (Bytes) | Safe Under 64-Entry Limit? |
|:---:|:---:|---:|:---:|:---:|
| **1 stream** | 1 of 1 | 796,016 | 325,977 | **Yes (Safe)** |
| **10 streams** | 10 of 10 | 6,465,837 | 2,027,248 | **Yes (Safe)** |
| **50 streams** | 3 chunks: 20 + 20 + 10 | 9,326,241 | 3,031,112 | **Yes (Safe, ≤ 24 entries/chunk)** |
| **60 streams** | Page 2: 10 | 9,989,978 | 3,292,864 | **Yes (Safe)** |

Each individual `withdraw_many` call stays far inside the 100M CPU ceiling;
the admin footprint harness asserts a single 20-batch costs at most
20,000,000 CPU. See `docs/FOOTPRINT.md` §7.

---

## 5. Checks-Effects-Interactions (CEI) & Payout Failure

To uphold the protocol's strict CEI security model, each `withdraw_many` chunk:
1. **Checks**: Each stream in the chunk is authorized for the caller and priced with the same accrual path `withdraw_max` uses. Streams that fail a check are recorded as a skipped `WithdrawEntry` and left untouched.
2. **Effects**: For every stream that passes, `withdrawn` is incremented (status becomes `Depleted` if drained), the record is persisted, and `Withdrawn` is published — all *before* any token is called.
3. **Interactions**: Only after every effect is written, the per-stream payouts are executed via `push` (`TokenClient::try_transfer`).
4. **Payout failure reverts the chunk**: If any stream's transfer fails, `withdraw_many` returns `StreamError::RecipientPayoutFailed` and the host discards every effect of that chunk's transaction. Restoring stream state *after* an external call — instead of reverting — would be exactly the reentrancy hazard CEI exists to prevent, and a published `Withdrawn` event cannot be un-published. Chunks that already settled in earlier transactions are unaffected.

---

## 6. Frontend Integration

The dashboard provides a dedicated **⚡ Claim all** button in the "Your streams" card (`frontend/app/page.tsx`, `frontend/lib/claim-all.ts`, `frontend/components/ClaimAllPanel.tsx`):
- **Pre-flight summary** before the first signature: stream count, chunk/transaction count, and estimated claimable per asset (formatted with each asset's decimals, never floats). The user confirms knowing a portfolio over 20 streams needs multiple transactions. A single-stream recipient gets no multi-transaction chrome.
- **Live progress per chunk**: `pending → signing → submitted → confirmed/failed`, with settled/skipped counts and per-stream failures mapped to human-readable reasons from their `StreamError` codes. The retryable subset is identified.
- **Resume**: completed chunks stand. If a signature is rejected, an RPC error occurs, or the page reloads mid-flow, the plan is restored from `localStorage` (`streampay:<network>:<recipient>:claimAll`) and resumes at the first unconfirmed chunk without re-claiming settled streams. In-flight chunks from a reload become retryable `interrupted` failures.
- **Wallet safety**: account switch or disconnect halts before the next signature; resuming requires the same recipient address.
- Pages the recipient index, settles each chunk through the stream-admin
  contract (`NEXT_PUBLIC_STREAM_ADMIN_CONTRACT_ID`), and aggregates
  multi-asset balances, notifying the user with formatted token amounts and
  asset symbols.
- Displays continuation token notices if `nextOffset !== null`, prompting the user to claim subsequent pages.
- Automatically refreshes all updated streams in the UI.
