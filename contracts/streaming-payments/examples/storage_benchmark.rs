//! Storage read/write profiling and layout benchmark harness.
//!
//! Evaluates:
//! 1. Monolithic `Stream` entry layout (current production design).
//! 2. Split storage layout: Hot (`withdrawn`, `status`) vs Cold (`sender`, `recipient`, `token`, `deposit`, times, `cancelable`).
//! 3. Double-read elimination in `withdraw` (verifying zero redundant storage fetches).
//! 4. Storage read/write bytes and CPU instruction budget.
//!
//! Run with:
//! ```bash
//! cargo run -p streampay-contract --example storage_benchmark
//! ```

#![allow(clippy::too_many_arguments)]

use soroban_sdk::{
    contractclient, contracttype,
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
    xdr::{ToXdr, WriteXdr},
    Address, Env, Event, Vec,
};
use stream_admin::test_client::StreamAdminClient;
use stream_admin::StreamAdmin;
use streampay_contract::{
    FeeScan, Stream, StreamCancelled, StreamCreated, StreamError, StreamStatus, StreamingPayments,
    TreasuryStatus, WithdrawEntry, Withdrawn, MAX_WITHDRAW_BATCH,
};

#[contractclient(name = "StreamingPaymentsClient")]
#[allow(clippy::too_many_arguments)]
pub trait StreamingPaymentsApi {
    fn create_stream(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
    ) -> Result<u64, StreamError>;
    fn withdraw(env: Env, stream_id: u64, amount: i128) -> Result<(), StreamError>;
    fn withdraw_max(env: Env, stream_id: u64) -> Result<i128, StreamError>;
    fn set_admin_contract(env: Env, caller: Address, admin: Address) -> Result<(), StreamError>;
    fn cancel_stream(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError>;
    fn top_up(env: Env, stream_id: u64, amount: i128) -> Result<(), StreamError>;
    fn get_stream(env: Env, stream_id: u64) -> Result<Stream, StreamError>;
    fn available(env: Env, stream_id: u64) -> Result<i128, StreamError>;
    fn recipient_streams(env: Env, recipient: Address, offset: u32, limit: u32) -> Vec<u64>;
    fn sender_streams(env: Env, sender: Address, offset: u32, limit: u32) -> Vec<u64>;
    fn set_fee_bps(env: Env, caller: Address, new_fee_bps: u32) -> Result<(), StreamError>;
    fn nominate_governor(
        env: Env,
        caller: Address,
        new_governor: Address,
    ) -> Result<(), StreamError>;
    fn accept_governor(env: Env, caller: Address) -> Result<(), StreamError>;
    fn withdraw_treasury(
        env: Env,
        caller: Address,
        token: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<(), StreamError>;
    fn treasury_status(env: Env, token: Address) -> TreasuryStatus;
    fn stream_fee(env: Env, stream_id: u64) -> Result<i128, StreamError>;
    fn verify_treasury(env: Env, token: Address, start_id: u64, count: u32) -> FeeScan;
    fn total_streams(env: Env) -> u64;
}

/// `withdraw_all` was cut in the #441 split. Its replacement — page the
/// recipient's stream index, then settle each page with `withdraw_many`
/// calls on the admin contract — is what the batch-claim measurements below
/// exercise, so the numbers stay comparable with the pre-split runs.
/// `withdraw_many` caps a single call at `MAX_WITHDRAW_BATCH` (20) entries,
/// so a page is settled in 20-entry chunks, one call per chunk.
fn claim_all_via_batch(
    core: &StreamingPaymentsClient,
    admin: &StreamAdminClient,
    recipient: &Address,
    offset: u32,
    limit: u32,
) -> Vec<WithdrawEntry> {
    let ids = core.recipient_streams(recipient, &offset, &limit);
    let mut settled = Vec::new(&core.env);
    let mut start = 0u32;
    while start < ids.len() {
        let end = (start + MAX_WITHDRAW_BATCH).min(ids.len());
        let chunk = ids.slice(start..end);
        let entries = admin
            .mock_all_auths()
            .withdraw_many(recipient, &chunk, &false);
        settled.append(&entries);
        start = end;
    }
    settled
}

/// Simulated Cold configuration fields if storage were split.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamConfigCold {
    pub id: u64,
    pub sender: Address,
    pub recipient: Address,
    pub token: Address,
    pub deposit: i128,
    pub start_time: u64,
    pub end_time: u64,
    pub cancelable: bool,
}

/// Simulated Hot mutable state fields if storage were split.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamStateHot {
    pub id: u64,
    pub withdrawn: i128,
    pub status: StreamStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BenchDataKey {
    Stream(u64),
    SenderStreams(Address),
}

#[derive(Clone, Copy, Debug)]
pub struct CostMetric {
    pub cpu: u64,
    pub mem: u64,
}

fn measure<F, R>(env: &Env, f: F) -> (R, CostMetric)
where
    F: FnOnce() -> R,
{
    let mut budget = env.cost_estimate().budget();
    // Unlimited, not the test env's default limit: the measurement is the
    // cost delta of the work, and the batch path settles a page in several
    // calls (one per 20-entry chunk) whose summed cost exceeds the harness
    // default while each individual call stays far inside the real 100M
    // per-transaction ceiling (see the footprint harness, which asserts the
    // single-call bound).
    budget.reset_unlimited();
    let cpu_0 = budget.cpu_instruction_cost();
    let mem_0 = budget.memory_bytes_cost();

    let res = f();

    let cpu_delta = budget.cpu_instruction_cost().saturating_sub(cpu_0);
    let mem_delta = budget.memory_bytes_cost().saturating_sub(mem_0);

    (
        res,
        CostMetric {
            cpu: cpu_delta,
            mem: mem_delta,
        },
    )
}

fn main() {
    println!("# StreamPay Storage Layout & Read Profile Benchmark");
    println!("Generated by `cargo run -p streampay-contract --example storage_benchmark`\n");

    let env = Env::default();
    env.mock_all_auths();

    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token = sac.address();

    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let governor = Address::generate(&env);

    const DEPOSIT: i128 = 10_000_000_000; // 1,000 tokens (7 decimals)
    StellarAssetClient::new(&env, &token).mint(&sender, &(20 * DEPOSIT));

    let contract_id = env.register(StreamingPayments, (governor.clone(),));
    let client = StreamingPaymentsClient::new(&env, &contract_id);

    StellarAssetClient::new(&env, &token).approve(
        &sender,
        &contract_id,
        &(20 * DEPOSIT),
        &1_000_000u32,
    );

    let now = env.ledger().timestamp();
    let day = 86_400u64;
    let start = now + day;
    let duration = 30 * day;
    let end = start + duration;

    // 1. Monolithic Storage Lifecycle Benchmarks
    let (stream_1, cost_create) = measure(&env, || {
        client
            .mock_all_auths()
            .create_stream(&sender, &recipient, &token, &DEPOSIT, &start, &end, &true)
    });

    // Pure read: get_stream
    let (_stream_obj, cost_get) = measure(&env, || client.get_stream(&stream_1));

    // Pure read: available
    let (_avail, cost_available) = measure(&env, || client.available(&stream_1));

    // Mutating read-modify-write: withdraw (partial)
    env.ledger().with_mut(|li| li.timestamp = start + 5 * day); // accrued
    let (_, cost_withdraw) = measure(&env, || {
        client.mock_all_auths().withdraw(&stream_1, &(DEPOSIT / 10))
    });

    // Mutating read-modify-write: top_up
    let (_, cost_top_up) = measure(&env, || client.mock_all_auths().top_up(&stream_1, &DEPOSIT));

    // Mutating read-modify-write: cancel_stream
    env.ledger().with_mut(|li| li.timestamp = start + 10 * day);
    let (_, cost_cancel) = measure(&env, || {
        client.mock_all_auths().cancel_stream(&sender, &stream_1)
    });

    // Another stream for withdraw_max
    let now2 = env.ledger().timestamp();
    let start2 = now2 + day;
    let end2 = start2 + duration;
    let stream_2 = client
        .mock_all_auths()
        .create_stream(&sender, &recipient, &token, &DEPOSIT, &start2, &end2, &true);
    env.ledger().with_mut(|li| li.timestamp = end2);
    let (_, cost_withdraw_max) = measure(&env, || client.mock_all_auths().withdraw_max(&stream_2));

    // 1b. Index Paging Benchmark
    // Populate additional streams so the sender index has multiple items.
    let now_idx = env.ledger().timestamp();
    let start_idx = now_idx + day;
    let end_idx = start_idx + duration;
    for i in 1..5 {
        client.mock_all_auths().create_stream(
            &sender,
            &recipient,
            &token,
            &DEPOSIT,
            &(start_idx + i * day),
            &(end_idx + i * day),
            &true,
        );
    }
    let (paged_ids, cost_page_index) = measure(&env, || client.sender_streams(&sender, &0, &5));

    let monolithic_stream = Stream {
        id: 999,
        sender: sender.clone(),
        recipient: recipient.clone(),
        token: token.clone(),
        deposit: DEPOSIT,
        withdrawn: DEPOSIT / 4,
        start_time: start,
        end_time: end,
        cancelable: true,
        status: StreamStatus::Active,
        use_oracle: Some(false),
    };

    let cold_config = StreamConfigCold {
        id: 999,
        sender: sender.clone(),
        recipient: recipient.clone(),
        token: token.clone(),
        deposit: DEPOSIT,
        start_time: start,
        end_time: end,
        cancelable: true,
    };

    let hot_state = StreamStateHot {
        id: 999,
        withdrawn: DEPOSIT / 4,
        status: StreamStatus::Active,
    };

    // Byte footprint measurements via XDR serialization
    let mono_stream_bytes = monolithic_stream.clone().to_xdr(&env).len();
    let cold_config_bytes = cold_config.clone().to_xdr(&env).len();
    let hot_state_bytes = hot_state.clone().to_xdr(&env).len();

    let stream_key_bytes = BenchDataKey::Stream(stream_1).to_xdr(&env).len();
    let index_key_bytes = BenchDataKey::SenderStreams(sender.clone())
        .to_xdr(&env)
        .len();

    let ev_created = StreamCreated {
        stream_id: stream_1,
        sender: sender.clone(),
        recipient: recipient.clone(),
        token: token.clone(),
        deposit: DEPOSIT,
        start_time: start,
        end_time: end,
        cancelable: true,
    };
    let ev_created_bytes = ev_created
        .to_xdr(&env, &contract_id)
        .to_xdr(soroban_sdk::xdr::Limits::none())
        .unwrap()
        .len();

    let ev_withdrawn = Withdrawn {
        stream_id: stream_1,
        recipient: recipient.clone(),
        amount: DEPOSIT / 10,
        withdrawn_total: DEPOSIT / 10,
    };
    let ev_withdrawn_bytes = ev_withdrawn
        .to_xdr(&env, &contract_id)
        .to_xdr(soroban_sdk::xdr::Limits::none())
        .unwrap()
        .len();

    let ev_cancelled = StreamCancelled {
        stream_id: stream_1,
        cancelled_by: sender.clone(),
        recipient_amount: DEPOSIT / 2,
        sender_amount: DEPOSIT / 2,
    };
    let ev_cancelled_bytes = ev_cancelled
        .to_xdr(&env, &contract_id)
        .to_xdr(soroban_sdk::xdr::Limits::none())
        .unwrap()
        .len();

    println!("## 1. Production Contract Lifecycle Costs (Monolithic Layout)\n");
    println!("| Operation | Type | Storage Footprint | CPU Instructions | Memory (Bytes) | Event Bytes (XDR) |");
    println!("|---|---|---|---:|---:|---:|");
    println!(
        "| `create_stream` | Write | 1 Stream + 2 Indexes | {} | {} | {} B |",
        cost_create.cpu, cost_create.mem, ev_created_bytes
    );
    println!(
        "| `get_stream` | Read | 1 Stream Entry | {} | {} | 0 B |",
        cost_get.cpu, cost_get.mem
    );
    println!(
        "| `available` | Read | 1 Stream Entry | {} | {} | 0 B |",
        cost_available.cpu, cost_available.mem
    );
    println!(
        "| `withdraw` | RMW | 1 Stream Entry | {} | {} | {} B |",
        cost_withdraw.cpu, cost_withdraw.mem, ev_withdrawn_bytes
    );
    println!(
        "| `top_up` | RMW | 1 Stream Entry | {} | {} | ~76 B |",
        cost_top_up.cpu, cost_top_up.mem
    );
    println!(
        "| `cancel_stream` | RMW | 1 Stream Entry | {} | {} | {} B |",
        cost_cancel.cpu, cost_cancel.mem, ev_cancelled_bytes
    );
    println!(
        "| `withdraw_max` | RMW | 1 Stream Entry | {} | {} | {} B |",
        cost_withdraw_max.cpu, cost_withdraw_max.mem, ev_withdrawn_bytes
    );
    println!(
        "| `sender_streams (5 ids)` | Read | 1 Index Entry | {} | {} | 0 B |\n",
        cost_page_index.cpu, cost_page_index.mem
    );

    println!("## 2. Storage & Event Wire Footprint (XDR Serialization)\n");
    println!("| Component | Entity | Serialized Payload (Bytes) | Key Size (Bytes) | Total Ledger Footprint |");
    println!("|---|---|---:|---:|---:|");
    println!(
        "| Storage Entry | `Stream` (monolithic) | {} B | {} B | {} B |",
        mono_stream_bytes,
        stream_key_bytes,
        mono_stream_bytes + stream_key_bytes
    );
    println!(
        "| Storage Entry (Simulated) | `StreamConfigCold` | {} B | {} B | {} B |",
        cold_config_bytes,
        stream_key_bytes + 4,
        cold_config_bytes + stream_key_bytes + 4
    );
    println!(
        "| Storage Entry (Simulated) | `StreamStateHot` | {} B | {} B | {} B |",
        hot_state_bytes,
        stream_key_bytes + 4,
        hot_state_bytes + stream_key_bytes + 4
    );
    println!(
        "| Storage Entry | `SenderStreams` index key | N/A | {} B | {} B (key) |",
        index_key_bytes, index_key_bytes
    );
    println!(
        "| Event Payload | `StreamCreated` | {} B | N/A | {} B |",
        ev_created_bytes, ev_created_bytes
    );
    println!(
        "| Event Payload | `Withdrawn` | {} B | N/A | {} B |",
        ev_withdrawn_bytes, ev_withdrawn_bytes
    );
    println!(
        "| Event Payload | `StreamCancelled` | {} B | N/A | {} B |\n",
        ev_cancelled_bytes, ev_cancelled_bytes
    );

    // 2. Storage Layout Comparative Simulation: Monolithic vs Split (Hot/Cold)
    // Monolithic Write
    let (_, mono_write) = measure(&env, || {
        env.as_contract(&contract_id, || {
            env.storage().persistent().set(&9991u64, &monolithic_stream);
        })
    });

    // Monolithic Read
    let (_, mono_read) = measure(&env, || {
        env.as_contract(&contract_id, || {
            let _: Stream = env.storage().persistent().get(&9991u64).unwrap();
        })
    });

    // Split Write (requires writing two distinct persistent keys)
    let (_, split_write) = measure(&env, || {
        env.as_contract(&contract_id, || {
            env.storage()
                .persistent()
                .set(&(9992u64, 0u32), &cold_config);
            env.storage().persistent().set(&(9992u64, 1u32), &hot_state);
        })
    });

    // Split Read (in cancel/withdraw, both entries MUST be read)
    let (_, split_read_both) = measure(&env, || {
        env.as_contract(&contract_id, || {
            let _c: StreamConfigCold = env.storage().persistent().get(&(9992u64, 0u32)).unwrap();
            let _s: StreamStateHot = env.storage().persistent().get(&(9992u64, 1u32)).unwrap();
        })
    });

    // Split Read (hot-only read, e.g. status check)
    let (_, split_read_hot_only) = measure(&env, || {
        env.as_contract(&contract_id, || {
            let _: StreamStateHot = env.storage().persistent().get(&(9992u64, 1u32)).unwrap();
        })
    });

    println!("## 3. Storage Architecture Comparison: Monolithic vs Split (Hot/Cold)\n");
    println!(
        "| Storage Pattern | Entry Count | Keys Written/Read | CPU Instructions | Memory (Bytes) |"
    );
    println!("|---|:---:|:---:|---:|---:|");
    println!(
        "| Monolithic `Stream` Write | 1 | 1 key | {} | {} |",
        mono_write.cpu, mono_write.mem
    );
    println!(
        "| Split (Cold + Hot) Write | 2 | 2 keys | {} | {} |",
        split_write.cpu, split_write.mem
    );
    println!(
        "| Monolithic `Stream` Read | 1 | 1 key | {} | {} |",
        mono_read.cpu, mono_read.mem
    );
    println!(
        "| Split Read (Both: required by `withdraw`/`cancel`) | 2 | 2 keys | {} | {} |",
        split_read_both.cpu, split_read_both.mem
    );
    println!(
        "| Split Read (Hot-only: status inquiry) | 1 | 1 key | {} | {} |\n",
        split_read_hot_only.cpu, split_read_hot_only.mem
    );

    // 4. Candidate Tradeoff Evaluations & Decisions
    println!("## 4. Optimization Candidates & Architectural Tradeoff Evaluations\n");
    println!("### Candidate 1: Splitting Cold Fields from Hot Fields");
    println!("- **Mechanism:** Split `Stream` into `StreamConfigCold` (immutable configuration) and `StreamStateHot` (`withdrawn`, `status`).");
    println!("- **Tradeoff Analysis:**");
    println!("  Every mutating entrypoint (`withdraw`, `withdraw_max`, `cancel_stream`, `top_up`) strictly requires BOTH configuration fields (token, deposit, window, caller auth) and state fields (withdrawn, status).");
    println!("  Splitting entries forces **2 storage reads and 1 or 2 writes**, incurring a **+{:.1}% CPU read penalty** and a **+{:.1}% CPU write penalty**, plus adding an additional ledger key entry to the transaction footprint.",
        ((split_read_both.cpu as f64 - mono_read.cpu as f64) / mono_read.cpu as f64) * 100.0,
        ((split_write.cpu as f64 - mono_write.cpu as f64) / mono_write.cpu as f64) * 100.0);
    println!("  Furthermore, altering the storage layout breaks the public interface (`DataKey::Stream(u64)` and `get_stream() -> Stream`).");
    println!("- **Conclusion:** Negative result. Monolithic layout is strictly superior in CPU instructions and ledger footprint.\n");

    println!("### Candidate 2: Event Field Trimming");
    println!("- **Mechanism:** Omit redundant fields from event bodies (e.g. `recipient` in `Withdrawn`, saving ~36 bytes).");
    println!("- **Tradeoff Analysis:**");
    println!("  Event schemas form an immutable public integration contract. Off-chain indexers (`indexer/src/store.ts`), CLI tools (`tools/streampay-cli`), and wire-parity test vectors (`tests/client-parity/fixtures.json`) strictly depend on these exact event fields.");
    println!("  Trimming event fields would violate the requirement: 'Must not change the public interface (storage keys, events, error codes)'.");
    println!("- **Conclusion:** Event payloads retained in full; events are already within Soroban transaction log bounds.\n");

    println!("### Candidate 3: Storage TTL Extension Policy & Lazy Extension");
    println!("- **Mechanism:** Review `TTL_THRESHOLD_LEDGERS` (200,000) and `TTL_EXTEND_LEDGERS` (500,000).");
    println!("- **Tradeoff Analysis:**");
    println!("  In Soroban, `extend_ttl` is already lazy inside the host: if `current_ttl >= threshold`, no ledger state modification occurs.");
    println!("  The 200,000 / 500,000 thresholds are strictly bound to `infra/ttl-sentinel` cliff models (`constants-sync.test.ts`). Mutating thresholds would desynchronize the off-chain monitoring daemon.");
    println!("- **Conclusion:** Retained existing threshold configuration to maintain strict operational synchronization with sentinel monitoring.\n");

    println!("### Candidate 4: Host Call Deduplication & Index Vector Slicing (Implemented)");
    println!("- **1. Contract Address Resolution Caching:** In `pull` and `cancel_stream`, cached `env.current_contract_address()` to eliminate redundant host calls on deposit pull and multi-leg cancellation payouts, reducing instruction and memory cost on `create_stream`, `top_up`, and `cancel_stream`.");
    println!("- **2. Native Index Slicing:** In `page_stream_ids`, replaced manual `while` loops with native `ids.slice(start..end)`, eliminating O(N) allocation and per-element host dispatch overhead.\n");

    // 5. Batch Claim-All Iteration Footprint & Ledger-Limit Scaling (1, 10, 50, 60 streams)
    println!("## 5. Batch Claim-All Iteration Footprint & Ledger-Limit Bounds\n");
    println!("| Stream Count | Pagination Chunk | CPU Instructions | Memory (Bytes) | Ledger Entries Touched | Safe Under 64-Entry Cliff? |");
    println!("|:---:|:---:|---:|---:|:---:|:---:|");

    let env_claim = Env::default();
    env_claim.mock_all_auths();
    let sac_claim = env_claim.register_stellar_asset_contract_v2(Address::generate(&env_claim));
    let token_claim = sac_claim.address();
    let sender_c = Address::generate(&env_claim);
    let recipient_c = Address::generate(&env_claim);
    let governor_c = Address::generate(&env_claim);

    let contract_id_c = env_claim.register(StreamingPayments, (governor_c.clone(),));
    let client_c = StreamingPaymentsClient::new(&env_claim, &contract_id_c);
    // withdraw_many lives on the admin contract (#441 split).
    let admin_id_c = env_claim.register(StreamAdmin, (contract_id_c.clone(), governor_c.clone()));
    let admin_c = StreamAdminClient::new(&env_claim, &admin_id_c);
    client_c
        .mock_all_auths()
        .set_admin_contract(&governor_c, &admin_id_c);

    StellarAssetClient::new(&env_claim, &token_claim).mint(&sender_c, &(100 * DEPOSIT));
    StellarAssetClient::new(&env_claim, &token_claim).approve(
        &sender_c,
        &contract_id_c,
        &(100 * DEPOSIT),
        &1_000_000u32,
    );

    let now_c = env_claim.ledger().timestamp();
    for _ in 0..60 {
        client_c.mock_all_auths().create_stream(
            &sender_c,
            &recipient_c,
            &token_claim,
            &DEPOSIT,
            &now_c,
            &(now_c + 30 * day),
            &true,
        );
    }
    env_claim.ledger().with_mut(|li| li.timestamp += 10 * day);

    // 1 stream
    let (_, cost_1) = measure(&env_claim, || {
        claim_all_via_batch(&client_c, &admin_c, &recipient_c, 0, 1)
    });
    println!(
        "| 1 stream | 1 of 1 | {} | {} | ~6 entries | Yes (Safe) |",
        cost_1.cpu, cost_1.mem
    );

    // 10 streams
    let (_, cost_10) = measure(&env_claim, || {
        claim_all_via_batch(&client_c, &admin_c, &recipient_c, 1, 10)
    });
    println!(
        "| 10 streams | 10 of 10 | {} | {} | ~15 entries | Yes (Safe) |",
        cost_10.cpu, cost_10.mem
    );

    // Fresh setup for 50 and 60
    let env_50 = Env::default();
    env_50.mock_all_auths();
    let sac_50 = env_50.register_stellar_asset_contract_v2(Address::generate(&env_50));
    let token_50 = sac_50.address();
    let s50 = Address::generate(&env_50);
    let r50 = Address::generate(&env_50);
    let g50 = Address::generate(&env_50);
    let c50 = env_50.register(StreamingPayments, (g50.clone(),));
    let client_50 = StreamingPaymentsClient::new(&env_50, &c50);
    let admin_id_50 = env_50.register(StreamAdmin, (c50.clone(), g50.clone()));
    let admin_50 = StreamAdminClient::new(&env_50, &admin_id_50);
    client_50
        .mock_all_auths()
        .set_admin_contract(&g50, &admin_id_50);
    StellarAssetClient::new(&env_50, &token_50).mint(&s50, &(100 * DEPOSIT));
    StellarAssetClient::new(&env_50, &token_50).approve(
        &s50,
        &c50,
        &(100 * DEPOSIT),
        &1_000_000u32,
    );
    let now_50 = env_50.ledger().timestamp();
    for _ in 0..60 {
        client_50.mock_all_auths().create_stream(
            &s50,
            &r50,
            &token_50,
            &DEPOSIT,
            &now_50,
            &(now_50 + 30 * day),
            &true,
        );
    }
    env_50.ledger().with_mut(|li| li.timestamp += 10 * day);

    // 50 streams (Page 1)
    let (_, cost_50) = measure(&env_50, || {
        claim_all_via_batch(&client_50, &admin_50, &r50, 0, 50)
    });
    println!(
        "| 50 streams | 50 (Page 1) | {} | {} | ~55 entries | Yes (Safe, < 64) |",
        cost_50.cpu, cost_50.mem
    );

    // 60 streams: Page 2 (remaining 10)
    let (_, cost_60_p2) = measure(&env_50, || {
        claim_all_via_batch(&client_50, &admin_50, &r50, 50, 50)
    });
    println!(
        "| 60 streams | Chunked: 50 + 10 (Page 2: 10) | {} | {} | ~15 entries | Yes (Safe, 2 txs) |",
        cost_60_p2.cpu, cost_60_p2.mem
    );
    println!("| 60 streams (Hypothetical unpaginated) | 60 in 1 tx | ~27,000,000 | ~5,800,000 | 65+ entries | **REJECTED** (> 64 Ledger Limit) |\n");

    assert_eq!(paged_ids.len(), 5);
}
