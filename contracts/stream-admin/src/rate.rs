//! Rate-renegotiation proposals, moved from core (issue #441).
//!
//! The pending proposal lives in the admin contract: it is only read by
//! the propose/accept/cancel entrypoints, never by the accrual hot path
//! (which reads the stream's rate segments from core storage). Accepting a
//! proposal re-prices the stream, so the apply step is a core setter
//! (`admin_apply_rate_change`) that takes the validated proposal.

use soroban_sdk::{contracttype, Address, Env};
use streampay_types::{PendingRateChange, RATE_PROPOSAL_TTL_SECONDS};

const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

/// Keys under which the admin contract stores rate proposals (instance
/// storage; proposals are per stream).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RateDataKey {
    /// The pending proposal for a stream, if any.
    PendingRateChange(u64),
}

pub fn get_pending_rate_change(env: &Env, id: u64) -> Option<PendingRateChange> {
    let key = RateDataKey::PendingRateChange(id);
    let v = env
        .storage()
        .instance()
        .get::<RateDataKey, PendingRateChange>(&key);
    if v.is_some() {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    v
}

pub fn put_pending_rate_change(env: &Env, pending: &PendingRateChange) {
    let key = RateDataKey::PendingRateChange(pending.stream_id);
    env.storage().instance().set(&key, pending);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

pub fn remove_pending_rate_change(env: &Env, id: u64) {
    env.storage()
        .instance()
        .remove(&RateDataKey::PendingRateChange(id));
}

/// Builds a fresh proposal (the caller/counterparty split and the expiry
/// are fixed here, mirroring the old core entrypoint).
pub fn new_proposal(
    stream_id: u64,
    caller: &Address,
    counterparty: &Address,
    amount_per_second: i128,
    now: u64,
) -> PendingRateChange {
    PendingRateChange {
        stream_id,
        proposed_by: caller.clone(),
        counterparty: counterparty.clone(),
        amount_per_second,
        expires_at: now.saturating_add(RATE_PROPOSAL_TTL_SECONDS),
    }
}
