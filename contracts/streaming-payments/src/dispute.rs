//! Recipient-initiated disputes with an economically bounded timelock.
//!
//! The recipient of an active stream can flag it as disputed (wrong
//! address, coerced creation) by posting a bond. While a dispute is open
//! the stream's principal and lifecycle are frozen — `cancel_stream` and
//! `top_up` revert with [`StreamError::DisputeActive`] — until the sender
//! resolves it or the timelock expires and the stream resumes normally.
//!
//! Policy (see `docs/ARCHITECTURE.md` for the full reasoning):
//!
//! * Accrual keeps running and accrued funds stay withdrawable during a
//!   dispute. A dispute freezes *mutations to the stream*, never payments
//!   the recipient has already earned.
//! * The dispute is a separate storage entry; the `Stream` record itself is
//!   untouched. Presence of a `Dispute` entry is the single source of truth
//!   for "this stream is disputed".
//! * Anti-griefing: raising costs a bond — 5% of the deposit, multiplied by
//!   the dispute round for that stream — that is slashed to the sender on a
//!   bad-faith rejection, and split 50/50 (sender rounds up) on expiry.
//!   Blocking a stream for another week always costs the recipient, and the
//!   cost escalates with every round.

pub use streampay_types::{
    bond_shares, required_bond, Dispute, DISPUTE_BOND_BPS, DISPUTE_TIMEOUT_SECONDS,
    MIN_DISPUTE_BOND,
};

use soroban_sdk::{contracttype, Env};

use streampay_types::StreamError;

/// TTL maintenance, in ledgers (~5 seconds per ledger on Stellar mainnet).
/// Matches the stream entries: an open dispute is actively worked on, and
/// the count stays hot alongside it.
const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Storage keys for dispute state, kept separate from the stream keys so"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " existing stream serialization never changes."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DisputeKey {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The open dispute of the given stream, if any."
    )]
    Active(u64),
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Number of disputes ever raised on the given stream (persists across"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " resolution/expiry; drives the escalating bond)."
    )]
    Count(u64),
}

/// Loads the open dispute of a stream, or returns
/// [`StreamError::DisputeNotFound`].
pub fn get_dispute(env: &Env, stream_id: u64) -> Result<Dispute, StreamError> {
    get_dispute_opt(env, stream_id)
        .ok_or_else(|| crate::surface::reject(crate::surface::Branch::DisputeNotOpen))
}

/// Returns the open dispute of a stream, or `None` when it is undisputed.
pub fn get_dispute_opt(env: &Env, stream_id: u64) -> Option<Dispute> {
    env.storage()
        .persistent()
        .get(&DisputeKey::Active(stream_id))
}

/// Stores the open dispute and extends its TTL.
pub fn put_dispute(env: &Env, dispute: &Dispute) {
    let key = DisputeKey::Active(dispute.stream_id);
    env.storage().persistent().set(&key, dispute);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Removes the open dispute entry (resolution or expiry).
pub fn delete_dispute(env: &Env, stream_id: u64) {
    env.storage()
        .persistent()
        .remove(&DisputeKey::Active(stream_id));
}

/// Number of disputes previously raised on this stream (drives the next
/// bond round). Absent key means zero.
pub fn dispute_count(env: &Env, stream_id: u64) -> u32 {
    env.storage()
        .persistent()
        .get(&DisputeKey::Count(stream_id))
        .unwrap_or(0)
}

/// Records a newly raised dispute round and returns the updated count.
pub fn bump_dispute_count(env: &Env, stream_id: u64) -> u32 {
    let key = DisputeKey::Count(stream_id);
    let prior: u32 = env.storage().persistent().get(&key).unwrap_or(0);
    let count = prior.saturating_add(1);
    env.storage().persistent().set(&key, &count);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    count
}
