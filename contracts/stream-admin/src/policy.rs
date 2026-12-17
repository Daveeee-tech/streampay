//! Asset allowlist policy and governance module.
//!
//! An optional, strictly-governed policy module that restricts which assets
//! may be used to create *new* streams, while guaranteeing existing streams of
//! a removed asset remain fully withdrawable and refundable (the anti-brick
//! invariant).
//!
//! # Governance model
//!
//! - **Two-step handoff**: The active admin proposes a new admin via
//!   [`StreamingPayments::policy_propose_handoff`]. The proposed admin must
//!   explicitly accept via [`StreamingPayments::policy_accept_handoff`] before
//!   taking control. A pending handoff can be cancelled at any time by the
//!   current admin via [`StreamingPayments::policy_cancel_handoff`].
//! - **Timelock on allowlist mutations**: Any allowlist change (adding or
//!   removing an asset) is queued via
//!   [`StreamingPayments::policy_propose_asset`] and timestamped. It can only
//!   be executed after a configurable timelock delay has elapsed, giving users
//!   advance notice and time to act. The delay is readable on-chain via
//!   [`StreamingPayments::policy_timelock_delay`].
//! - **Permissionless execution**: Once the timelock delay has elapsed, anyone
//!   may call [`StreamingPayments::policy_execute_asset`] to apply the queued
//!   change. Permissionless execution ensures that a policy change cannot be
//!   delayed, withheld, or held hostage by an unavailable or compromised admin
//!   once approved and matured.
//! - **Opt-in & Anti-brick**: An uninitialized policy module allows all assets
//!   by default. Even when initialized, any asset without an explicit policy
//!   record is allowed. Existing streams are never checked against the allowlist
//!   during `withdraw` or `cancel_stream` (refund), ensuring tokens already locked
//!   in active streams can always be fully settled.

use soroban_sdk::{contracttype, Address, Env};

use crate::events::{
    PolicyAssetExecuted, PolicyAssetQueued, PolicyHandoffAccepted, PolicyHandoffCancelled,
    PolicyHandoffProposed, PolicyInitialized,
};
use crate::surface::{self, Branch};
use streampay_types::{QueuedAssetChange, StreamError};

/// TTL maintenance, in ledgers. Matches core's stream entries.
const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

/// Default timelock delay: 2 days (172,800 seconds).
pub const DEFAULT_TIMELOCK_DELAY: u64 = 172_800;

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Storage keys for the policy module."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Distinct enum ensures no collision with existing `DataKey` keys."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PolicyDataKey {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Active admin address (instance storage)."
    )]
    Admin,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Proposed admin address awaiting acceptance (instance storage)."
    )]
    PendingAdmin,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Configured timelock delay in seconds (instance storage)."
    )]
    TimelockDelay,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Queued allowlist change for an asset (persistent storage)."
    )]
    QueuedAsset(Address),
}

/// Checks if the policy module has been initialized.
pub fn is_initialized(env: &Env) -> bool {
    env.storage().instance().has(&PolicyDataKey::Admin)
}

/// Returns the current admin address, if initialized.
pub fn admin(env: &Env) -> Option<Address> {
    env.storage().instance().get(&PolicyDataKey::Admin)
}

/// Returns the proposed new admin address, if a handoff is pending.
pub fn pending_admin(env: &Env) -> Option<Address> {
    env.storage().instance().get(&PolicyDataKey::PendingAdmin)
}

/// Returns the configured timelock delay in seconds.
pub fn timelock_delay(env: &Env) -> u64 {
    env.storage()
        .instance()
        .get(&PolicyDataKey::TimelockDelay)
        .unwrap_or(DEFAULT_TIMELOCK_DELAY)
}

/// Verifies that the caller is the current admin and consumes their authorization.
pub fn require_admin(env: &Env) -> Result<Address, StreamError> {
    let current_admin: Address = env
        .storage()
        .instance()
        .get(&PolicyDataKey::Admin)
        .ok_or_else(|| surface::reject(Branch::PolicyNotInitialized))?;
    current_admin.require_auth();
    Ok(current_admin)
}

/// Initializes the policy module with an initial admin.
///
/// Panics if called more than once.
pub fn init(env: &Env, initial_admin: &Address) {
    if is_initialized(env) {
        panic!("policy already initialized");
    }
    initial_admin.require_auth();

    env.storage()
        .instance()
        .set(&PolicyDataKey::Admin, initial_admin);
    env.storage()
        .instance()
        .set(&PolicyDataKey::TimelockDelay, &DEFAULT_TIMELOCK_DELAY);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    PolicyInitialized {
        admin: initial_admin.clone(),
    }
    .publish(env);
}

/// Sets a new timelock delay (admin-only).
pub fn set_timelock_delay(env: &Env, delay: u64) -> Result<(), StreamError> {
    require_admin(env)?;
    env.storage()
        .instance()
        .set(&PolicyDataKey::TimelockDelay, &delay);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    Ok(())
}

/// Queues an allowlist mutation for `asset` with a timelock delay.
pub fn propose_asset(env: &Env, asset: Address, allowed: bool) -> Result<(), StreamError> {
    require_admin(env)?;
    let now = env.ledger().timestamp();
    let delay = timelock_delay(env);
    let executable_after = now.saturating_add(delay);

    let queued = QueuedAssetChange {
        allowed,
        queued_at: now,
        executable_after,
    };

    let key = PolicyDataKey::QueuedAsset(asset.clone());
    env.storage().persistent().set(&key, &queued);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    PolicyAssetQueued {
        asset,
        allowed,
        executable_after,
    }
    .publish(env);

    Ok(())
}

/// Loads a queued change for `asset`, if any.
pub fn get_queued_asset(env: &Env, asset: &Address) -> Option<QueuedAssetChange> {
    let key = PolicyDataKey::QueuedAsset(asset.clone());
    let queued: Option<QueuedAssetChange> = env.storage().persistent().get(&key);
    if queued.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    queued
}

/// Executes a queued change after its timelock has elapsed (permissionless).
/// Executes a queued change after its timelock has elapsed (permissionless).
///
/// The allowlist itself lives in the core contract, so applying the change
/// calls the core's `admin_policy_apply_asset` setter (issue #441). The
/// queued record is removed here only after the core confirms the apply.
pub fn execute_asset(env: &Env, core: &Address, asset: Address) -> Result<(), StreamError> {
    if !is_initialized(env) {
        return Err(surface::reject(Branch::PolicyNotInitialized));
    }
    let queued = get_queued_asset(env, &asset)
        .ok_or_else(|| surface::reject(Branch::PolicyNoQueuedChange))?;

    let now = env.ledger().timestamp();
    if now < queued.executable_after {
        return Err(surface::reject(Branch::PolicyTimelockNotElapsed));
    }

    // Apply the allowlist change in the core contract first; if that fails
    // the queued record stays put and the change can be retried.
    let admin_address = env.current_contract_address();
    match crate::CoreClient::new(env, core).try_admin_policy_apply_asset(
        &admin_address,
        &asset,
        &queued.allowed,
    ) {
        Ok(Ok(())) => (),
        Ok(Err(_)) => panic!("core admin_policy_apply_asset return conversion failed"),
        Err(Ok(e)) => return Err(e),
        Err(Err(_)) => panic!("core admin_policy_apply_asset invocation failed"),
    }

    // Effects: remove the queued record.
    let queue_key = PolicyDataKey::QueuedAsset(asset.clone());
    env.storage().persistent().remove(&queue_key);

    PolicyAssetExecuted {
        asset,
        allowed: queued.allowed,
    }
    .publish(env);

    Ok(())
}

/// Proposes a new admin for the two-step handoff (admin-only).
pub fn propose_handoff(env: &Env, new_admin: Address) -> Result<(), StreamError> {
    let current_admin = require_admin(env)?;
    env.storage()
        .instance()
        .set(&PolicyDataKey::PendingAdmin, &new_admin);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    PolicyHandoffProposed {
        current_admin,
        proposed_admin: new_admin,
    }
    .publish(env);

    Ok(())
}

/// Accepts a pending admin handoff (only callable by the proposed new admin).
pub fn accept_handoff(env: &Env) -> Result<(), StreamError> {
    if !is_initialized(env) {
        return Err(surface::reject(Branch::PolicyNotInitialized));
    }
    let pending: Address =
        pending_admin(env).ok_or_else(|| surface::reject(Branch::PolicyNoPendingHandoff))?;
    pending.require_auth();

    env.storage()
        .instance()
        .set(&PolicyDataKey::Admin, &pending);
    env.storage()
        .instance()
        .remove(&PolicyDataKey::PendingAdmin);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    PolicyHandoffAccepted { new_admin: pending }.publish(env);

    Ok(())
}

/// Cancels a pending admin handoff (admin-only).
pub fn cancel_handoff(env: &Env) -> Result<(), StreamError> {
    let _admin = require_admin(env)?;
    let pending: Address =
        pending_admin(env).ok_or_else(|| surface::reject(Branch::PolicyNoPendingHandoff))?;

    env.storage()
        .instance()
        .remove(&PolicyDataKey::PendingAdmin);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    PolicyHandoffCancelled {
        proposed_admin: pending,
    }
    .publish(env);

    Ok(())
}
