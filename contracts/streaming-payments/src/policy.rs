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

pub use streampay_types::StreamPolicy;

use soroban_sdk::{contracttype, Address, Env};

use crate::stream::{TTL_EXTEND_LEDGERS, TTL_THRESHOLD_LEDGERS};
use crate::surface::{self, Branch};
use streampay_types::StreamError;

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
        doc = " Explicit allowlist status for an asset: `true` = allowed, `false` = removed"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (persistent storage). Absent means default allowed."
    )]
    Asset(Address),
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Stream policy for a specific asset (persistent storage)."
    )]
    StreamPolicy(Address),
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Default global stream policy (instance storage)."
    )]
    GlobalStreamPolicy,
}

/// Checks if an asset is allowed for creating new streams.
///
/// If the policy module is not initialized, all assets are allowed (opt-in).
/// If initialized, an asset with no explicit record is allowed by default.
pub fn is_asset_allowed(env: &Env, asset: &Address) -> bool {
    // No explicit record means allowed (the queue lives in the admin
    // contract now; an uninitialized policy has no records at all).
    let key = PolicyDataKey::Asset(asset.clone());
    let allowed: Option<bool> = env.storage().persistent().get(&key);
    allowed.unwrap_or(true)
}

/// Sets the explicit allowlist status for `asset` (the apply step of a
/// timelocked queue change; the queue itself lives in the admin contract).
pub fn set_asset_allowed(env: &Env, asset: &Address, allowed: bool) {
    let key = PolicyDataKey::Asset(asset.clone());
    env.storage().persistent().set(&key, &allowed);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Validates that `asset` is allowed before opening a new stream.
///
/// Reverts with [`StreamError::PolicyAssetNotAllowed`] if explicitly removed.
pub fn check_asset_allowed(env: &Env, asset: &Address) -> Result<(), StreamError> {
    if !is_asset_allowed(env, asset) {
        return Err(surface::reject(Branch::PolicyAssetNotAllowed));
    }
    Ok(())
}

/// Loads the effective stream policy for `token`, falling back to global policy.
pub fn get_stream_policy(env: &Env, token: Option<Address>) -> Option<StreamPolicy> {
    if let Some(token_addr) = token {
        let key = PolicyDataKey::StreamPolicy(token_addr);
        if let Some(policy) = env.storage().persistent().get::<_, StreamPolicy>(&key) {
            env.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
            return Some(policy);
        }
    }
    env.storage()
        .instance()
        .get(&PolicyDataKey::GlobalStreamPolicy)
}

/// Sets the stream policy for `token` (or default global policy if `token` is None).
pub fn set_stream_policy(
    env: &Env,
    token: Option<Address>,
    new_policy: StreamPolicy,
) -> Result<(), StreamError> {
    let old_policy = get_stream_policy(env, token.clone());
    if let Some(ref token_addr) = token {
        let key = PolicyDataKey::StreamPolicy(token_addr.clone());
        env.storage().persistent().set(&key, &new_policy);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    } else {
        env.storage()
            .instance()
            .set(&PolicyDataKey::GlobalStreamPolicy, &new_policy);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }

    crate::events::StreamPolicySet {
        token,
        old_policy,
        new_policy,
    }
    .publish(env);

    Ok(())
}

/// Pure validation of stream creation arguments against policy floors and ceilings.
///
/// Returns typed append-only errors ([`StreamError::PolicyDepositBelowFloor`],
/// [`StreamError::PolicyDurationBelowFloor`], [`StreamError::PolicyDurationAboveCeiling`],
/// [`StreamError::PolicyRateBelowFloor`], [`StreamError::PolicyRateAboveCeiling`]).
pub fn validate_stream_args(
    policy: Option<&StreamPolicy>,
    deposit: i128,
    duration: u64,
) -> Result<(), StreamError> {
    if let Some(p) = policy {
        if p.min_deposit > 0 && deposit < p.min_deposit {
            return Err(surface::reject(Branch::PolicyDepositBelowFloor));
        }
        if p.min_duration > 0 && duration < p.min_duration {
            return Err(surface::reject(Branch::PolicyDurationBelowFloor));
        }
        if p.max_duration > 0 && duration > p.max_duration {
            return Err(surface::reject(Branch::PolicyDurationAboveCeiling));
        }
        let rate = deposit / (duration.max(1) as i128);
        if p.min_rate > 0 && rate < p.min_rate {
            return Err(surface::reject(Branch::PolicyRateBelowFloor));
        }
        if p.max_rate > 0 && rate > p.max_rate {
            return Err(surface::reject(Branch::PolicyRateAboveCeiling));
        }
    }
    Ok(())
}

/// Grandfather-aware validation for stream top-ups.
///
/// Existing streams grandfather: policy changes to duration do not block top-ups
/// on already-running streams. Only mutations that would cause the stream itself
/// to violate deposit or rate limits (e.g. rate ceiling exceeded or rate below floor)
/// are rejected.
pub fn validate_top_up_args(
    policy: Option<&StreamPolicy>,
    new_deposit: i128,
    duration: u64,
) -> Result<(), StreamError> {
    if let Some(p) = policy {
        if p.min_deposit > 0 && new_deposit < p.min_deposit {
            return Err(surface::reject(Branch::PolicyDepositBelowFloor));
        }
        let rate = new_deposit / (duration.max(1) as i128);
        if p.min_rate > 0 && rate < p.min_rate {
            return Err(surface::reject(Branch::PolicyRateBelowFloor));
        }
        if p.max_rate > 0 && rate > p.max_rate {
            return Err(surface::reject(Branch::PolicyRateAboveCeiling));
        }
    }
    Ok(())
}

/// Validation of an explicitly negotiated rate against the policy rate bounds.
///
/// A renegotiation states its rate directly (`amount_per_second`), so there is no
/// deposit/duration quotient to derive it from, and the stream's window is
/// unchanged, so the duration bounds are not re-checked. Only the rate floor and
/// ceiling bind.
pub fn validate_rate_args(
    policy: Option<&StreamPolicy>,
    amount_per_second: i128,
) -> Result<(), StreamError> {
    if let Some(p) = policy {
        if p.min_rate > 0 && amount_per_second < p.min_rate {
            return Err(surface::reject(Branch::RatePolicyBelowFloor));
        }
        if p.max_rate > 0 && amount_per_second > p.max_rate {
            return Err(surface::reject(Branch::RatePolicyAboveCeiling));
        }
    }
    Ok(())
}
