//! Scheduled stream intents: sender-authorized, keeper-executable stream
//! creation.
//!
//! Moved here from the core contract (issue #441): the intent state and
//! validation live in the admin contract, so the core stays under the wasm
//! size limit. The intent escrow is still held by the core contract —
//! `schedule_stream` transfers it from the sender straight to the core
//! address, and `execute_scheduled` / `cancel_scheduled` ask the core to
//! materialize the stream (`admin_persist_stream`) or refund the escrow
//! (`admin_refund_intent`) through its privileged entrypoints.

use soroban_sdk::{contracttype, Address, Bytes, BytesN, Env, Vec};

use streampay_types::{ScheduledIntent, StreamError};

use crate::surface::{reject, Branch};

/// Maximum number of occurrences a single recurring intent may schedule.
pub const MAX_OCCURRENCES: u32 = 1000;

/// Maximum stream duration in seconds (100 years), mirroring core's
/// `stream::MAX_DURATION_SECONDS`.
pub const MAX_DURATION_SECONDS: u64 = 3_155_760_000;

/// Minimum stream deposit, mirroring core's `dust::MIN_STREAM_DEPOSIT`
/// (`10 * MIN_CLAIM_AMOUNT`).
pub const MIN_STREAM_DEPOSIT: i128 = 10_000_000;

/// TTL maintenance for intent entries, mirroring streams.
const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

/// Storage keys for the intent state held by this contract.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ScheduleDataKey {
    NextIntentId,
    Intent(u64),
    SenderIntents(Address),
}

/// Appends `id` to the persistent index stored under `key`.
fn push_to_index(env: &Env, key: &ScheduleDataKey, id: u64) {
    let mut ids: Vec<u64> = env
        .storage()
        .persistent()
        .get(key)
        .unwrap_or_else(|| Vec::new(env));
    ids.push_back(id);
    env.storage().persistent().set(key, &ids);
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Validates that a deposit cannot overflow the per-second rate math for a
/// stream of the given duration. Mirrors core's `stream::validate_capacity`.
fn validate_capacity(deposit: i128, duration: u64) -> Result<(), StreamError> {
    let cap = u128::MAX / (duration.max(1) as u128);
    if (deposit as u128) > cap {
        return Err(reject(Branch::CapacityOverflow));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
/// Computes the SHA-256 commitment over the immutable scheduling parameters.
pub fn params_hash(
    env: &Env,
    sender: &Address,
    recipient: &Address,
    token: &Address,
    deposit: i128,
    start_time: u64,
    end_time: u64,
    cancelable: bool,
    interval: u64,
    occurrences: u32,
    fee_budget: i128,
    execute_after: u64,
    expires_at: u64,
) -> BytesN<32> {
    let mut buf = Bytes::new(env);
    buf.append(&sender.to_string().to_bytes());
    buf.append(&recipient.to_string().to_bytes());
    buf.append(&token.to_string().to_bytes());
    buf.extend_from_slice(&deposit.to_be_bytes());
    buf.extend_from_slice(&start_time.to_be_bytes());
    buf.extend_from_slice(&end_time.to_be_bytes());
    buf.extend_from_slice(&[cancelable as u8]);
    buf.extend_from_slice(&interval.to_be_bytes());
    buf.extend_from_slice(&occurrences.to_be_bytes());
    buf.extend_from_slice(&fee_budget.to_be_bytes());
    buf.extend_from_slice(&execute_after.to_be_bytes());
    buf.extend_from_slice(&expires_at.to_be_bytes());
    env.crypto().sha256(&buf).to_bytes()
}

/// Recomputes the commitment from a stored intent; used as a defensive
/// integrity check at execution time.
pub fn intent_params_hash(env: &Env, intent: &ScheduledIntent) -> BytesN<32> {
    params_hash(
        env,
        &intent.sender,
        &intent.recipient,
        &intent.token,
        intent.deposit,
        intent.start_time,
        intent.end_time,
        intent.cancelable,
        intent.interval,
        intent.occurrences_total,
        intent.fee_budget,
        intent.execute_after,
        intent.expires_at,
    )
}

#[allow(clippy::too_many_arguments)]
/// Validates a scheduling request, mirroring the stream-creation checks plus
/// the scheduling constraints. Returns the total escrow to pull on success.
pub fn validate_schedule(
    env: &Env,
    deposit: i128,
    start_time: u64,
    end_time: u64,
    interval: u64,
    occurrences: u32,
    fee_budget: i128,
    execute_after: u64,
    expires_at: u64,
) -> Result<i128, StreamError> {
    if deposit <= 0 {
        return Err(StreamError::ZeroAmount);
    }
    if deposit < MIN_STREAM_DEPOSIT {
        return Err(reject(Branch::ScheduleDepositBelowMinimum));
    }
    if end_time <= start_time {
        return Err(StreamError::InvalidTimeRange);
    }
    let duration = end_time - start_time;
    if duration > MAX_DURATION_SECONDS {
        return Err(StreamError::DurationTooLong);
    }
    validate_capacity(deposit, duration)?;

    if fee_budget < 0 {
        return Err(reject(Branch::ScheduleInvalidParameters));
    }
    if occurrences == 0 || occurrences > MAX_OCCURRENCES {
        return Err(reject(Branch::ScheduleInvalidParameters));
    }
    if occurrences == 1 {
        if interval != 0 {
            return Err(reject(Branch::ScheduleInvalidParameters));
        }
    } else if interval == 0 {
        return Err(reject(Branch::ScheduleInvalidParameters));
    }

    let now = env.ledger().timestamp();
    if start_time <= now {
        return Err(StreamError::StartTimeInPast);
    }
    if execute_after < now {
        return Err(reject(Branch::ScheduleInvalidParameters));
    }
    if execute_after > start_time {
        return Err(reject(Branch::ScheduleInvalidParameters));
    }
    if expires_at <= execute_after {
        return Err(reject(Branch::ScheduleInvalidParameters));
    }

    // The whole recurrence window must fit in u64.
    let last_shift = interval
        .checked_mul((occurrences - 1) as u64)
        .ok_or_else(|| reject(Branch::ScheduleInvalidParameters))?;
    end_time
        .checked_add(last_shift)
        .ok_or_else(|| reject(Branch::ScheduleInvalidParameters))?;

    // The full up-front escrow must fit in i128.
    let per = deposit
        .checked_add(fee_budget)
        .ok_or(StreamError::MathOverflow)?;
    per.checked_mul(occurrences as i128)
        .ok_or(StreamError::MathOverflow)
}

/// Hands out the next intent id (1-based) and stores the incremented counter.
pub fn next_intent_id(env: &Env) -> u64 {
    let key = ScheduleDataKey::NextIntentId;
    let id: u64 = env.storage().persistent().get(&key).unwrap_or(1);
    env.storage().persistent().set(&key, &id.saturating_add(1));
    id
}

/// Loads an intent, or returns [`StreamError::IntentNotFound`].
pub fn get_intent(env: &Env, id: u64) -> Result<ScheduledIntent, StreamError> {
    env.storage()
        .persistent()
        .get(&ScheduleDataKey::Intent(id))
        .ok_or_else(|| reject(Branch::IntentNotFound))
}

/// Persists an intent and extends its storage TTL.
pub fn put_intent(env: &Env, intent: &ScheduledIntent) {
    let key = ScheduleDataKey::Intent(intent.id);
    env.storage().persistent().set(&key, intent);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Appends an intent's id to its sender's intent index.
pub fn index_intent(env: &Env, intent: &ScheduledIntent) {
    push_to_index(
        env,
        &ScheduleDataKey::SenderIntents(intent.sender.clone()),
        intent.id,
    );
}

/// Loads a sender's intent ids (creation order), paginated.
pub fn sender_intents(env: &Env, sender: &Address, offset: u32, limit: u32) -> Vec<u64> {
    let ids: Vec<u64> = env
        .storage()
        .persistent()
        .get(&ScheduleDataKey::SenderIntents(sender.clone()))
        .unwrap_or_else(|| Vec::new(env));
    let start = offset as usize;
    let end = (start + limit as usize).min(ids.len() as usize);
    if start >= ids.len() as usize {
        return Vec::new(env);
    }
    let mut out = Vec::new(env);
    for i in start..end {
        out.push_back(ids.get(i as u32).unwrap());
    }
    out
}

/// Ensures the next handed-out intent id is greater than `id`, so an
/// imported legacy intent can never collide with a newly scheduled one.
pub fn bump_next_intent_id(env: &Env, id: u64) {
    let key = ScheduleDataKey::NextIntentId;
    let current: u64 = env.storage().persistent().get(&key).unwrap_or(1);
    let floor = id.saturating_add(1);
    if floor > current {
        env.storage().persistent().set(&key, &floor);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
}
