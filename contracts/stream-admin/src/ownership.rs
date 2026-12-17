//! Ownership and sender-role transfers (moved from core, issue #441).
//!
//! The pending proposals live here, in the admin contract's storage — the
//! hot path never reads them. Only the *apply* step touches core state
//! (the stream's sender/recipient and the discovery index), through the
//! core setters `admin_apply_ownership_transfer` /
//! `admin_apply_sender_transfer`.

use soroban_sdk::{contracttype, Address, Env};

use crate::surface::{self, Branch};
use streampay_types::{
    OwnershipRole, PendingOwnership, PendingSenderTransfer, StreamError, StreamStatus,
    OWNERSHIP_PROPOSAL_TTL_SECONDS,
};

/// TTL maintenance, in ledgers. Matches core's stream entries.
const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OwnershipDataKey {
    PendingOwnership(u64),
    PendingSenderTransfer(u64),
}

pub fn get_pending_ownership(env: &Env, id: u64) -> Option<PendingOwnership> {
    let key = OwnershipDataKey::PendingOwnership(id);
    let pending: Option<PendingOwnership> = env.storage().persistent().get(&key);
    if pending.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    pending
}

pub fn put_pending_ownership(env: &Env, pending: &PendingOwnership) {
    let key = OwnershipDataKey::PendingOwnership(pending.stream_id);
    env.storage().persistent().set(&key, pending);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

pub fn remove_pending_ownership(env: &Env, id: u64) {
    env.storage()
        .persistent()
        .remove(&OwnershipDataKey::PendingOwnership(id));
}

pub fn get_pending_sender_transfer(env: &Env, id: u64) -> Option<PendingSenderTransfer> {
    let key = OwnershipDataKey::PendingSenderTransfer(id);
    let pending: Option<PendingSenderTransfer> = env.storage().persistent().get(&key);
    if pending.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    pending
}

pub fn put_pending_sender_transfer(env: &Env, pending: &PendingSenderTransfer) {
    let key = OwnershipDataKey::PendingSenderTransfer(pending.stream_id);
    env.storage().persistent().set(&key, pending);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

pub fn remove_pending_sender_transfer(env: &Env, id: u64) {
    env.storage()
        .persistent()
        .remove(&OwnershipDataKey::PendingSenderTransfer(id));
}

/// Resolves which role `caller` currently holds on a stream.
pub fn role_of(
    sender: &Address,
    recipient: &Address,
    caller: &Address,
) -> Result<OwnershipRole, StreamError> {
    if caller == sender {
        Ok(OwnershipRole::Sender)
    } else if caller == recipient {
        Ok(OwnershipRole::Recipient)
    } else {
        Err(surface::reject(Branch::ProposeNotAuthorized))
    }
}

/// Proposes handing `caller`'s stream role to `new_owner`. Returns the
/// proposal to record (the caller stores it via `put_pending_ownership`).
/// The stream must be active and the caller must hold a role on it.
pub fn propose_ownership(
    env: &Env,
    stream_id: u64,
    sender: Address,
    recipient: Address,
    status: StreamStatus,
    caller: Address,
    new_owner: Address,
) -> Result<PendingOwnership, StreamError> {
    if status != StreamStatus::Active {
        return Err(surface::reject(Branch::StreamNotActive));
    }
    let role = role_of(&sender, &recipient, &caller)?;
    let current_owner = match role {
        OwnershipRole::Sender => &sender,
        OwnershipRole::Recipient => &recipient,
    };
    if new_owner == *current_owner {
        return Err(surface::reject(Branch::ProposeInvalidTarget));
    }
    let now = env.ledger().timestamp();
    if let Some(existing) = get_pending_ownership(env, stream_id) {
        if now < existing.expires_at {
            return Err(surface::reject(Branch::ProposeAlreadyPending));
        }
        // Stale proposals are cleared lazily so a fresh target can be
        // proposed without a separate cleanup transaction.
        remove_pending_ownership(env, stream_id);
    }
    Ok(PendingOwnership {
        stream_id,
        proposed_by: caller,
        new_owner,
        role,
        expires_at: now.saturating_add(OWNERSHIP_PROPOSAL_TTL_SECONDS),
    })
}

/// Proposes moving the sender role to `new_sender` (the recipient must
/// consent). Returns the proposal to record.
#[allow(clippy::too_many_arguments)]
pub fn propose_sender(
    env: &Env,
    stream_id: u64,
    sender: Address,
    recipient: Address,
    status: StreamStatus,
    caller: Address,
    new_sender: Address,
    nonce: u64,
    transfer_refund_rights: bool,
) -> Result<PendingSenderTransfer, StreamError> {
    if status != StreamStatus::Active {
        return Err(surface::reject(Branch::StreamNotActive));
    }
    if caller != sender {
        return Err(surface::reject(Branch::ProposeNotAuthorized));
    }
    // The recipient stays who they are; handing the payer role to the
    // recipient would collapse both roles onto one address.
    if new_sender == sender || new_sender == recipient {
        return Err(surface::reject(Branch::ProposeInvalidTarget));
    }
    let now = env.ledger().timestamp();
    if let Some(existing) = get_pending_sender_transfer(env, stream_id) {
        if now < existing.expires_at {
            return Err(surface::reject(Branch::SenderTransferPending));
        }
        remove_pending_sender_transfer(env, stream_id);
    }
    Ok(PendingSenderTransfer {
        stream_id,
        sender_from: sender,
        new_sender,
        nonce,
        expires_at: now.saturating_add(OWNERSHIP_PROPOSAL_TTL_SECONDS),
        transfer_refund_rights,
    })
}
