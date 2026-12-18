//! Two-party stream rate swaps (issue #568).
//!
//! Links two compatible sibling streams of the same token via a two-phase
//! commit (`propose_swap` -> `accept_swap`) mirroring the amendment consent
//! model. During an active swap, settlement computes the net difference over
//! each interval and pays each recipient their swapped entitlement
//! (recipient A earns leg B's accrual and vice versa), crediting any gross
//! withdrawal already taken during the interval against that entitlement.
//! The whole interval accrual is marked withdrawn on both legs, so the
//! netted offset can never be withdrawn a second time and no offset funds
//! are left locked in the contract. Unwinding (explicit, on expiry, or on cancellation of
//! either leg) settles up to the current timestamp and restores each stream's
//! original routing while preserving the pair conservation invariant:
//! `combined_deposit == withdrawn + refundable + remaining_streamable`.

use soroban_sdk::{token, Address, Env, Symbol};
use streampay_types::{
    Stream, StreamError, StreamStatus, StreamSwap, SwapStatus, SWAP_PROPOSAL_TTL_SECONDS,
};

use crate::dispute;
use crate::events::{SwapExecuted, SwapProposed, SwapUnwound};
use crate::stream::{self, DataKey, TTL_EXTEND_LEDGERS, TTL_THRESHOLD_LEDGERS};

fn next_swap_id(env: &Env) -> Result<u64, StreamError> {
    let current: u64 = env
        .storage()
        .instance()
        .get(&DataKey::NextSwapId)
        .unwrap_or(0);
    let next = current.checked_add(1).ok_or(StreamError::MathOverflow)?;
    env.storage().instance().set(&DataKey::NextSwapId, &next);
    Ok(next)
}

pub fn get_swap(env: &Env, swap_id: u64) -> Option<StreamSwap> {
    let key = DataKey::Swap(swap_id);
    let swap = env.storage().persistent().get::<DataKey, StreamSwap>(&key);
    if swap.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    swap
}

pub fn put_swap(env: &Env, swap: &StreamSwap) {
    let key = DataKey::Swap(swap.id);
    env.storage().persistent().set(&key, swap);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

pub fn get_stream_swap_id(env: &Env, stream_id: u64) -> Option<u64> {
    let key = DataKey::StreamSwap(stream_id);
    let id = env.storage().persistent().get::<DataKey, u64>(&key);
    if id.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    id
}

fn set_stream_swap_id(env: &Env, stream_id: u64, swap_id: u64) {
    let key = DataKey::StreamSwap(stream_id);
    env.storage().persistent().set(&key, &swap_id);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

fn clear_stream_swap_id(env: &Env, stream_id: u64) {
    env.storage()
        .persistent()
        .remove(&DataKey::StreamSwap(stream_id));
}

/// Checks that the swap pair conservation invariant holds at `now`:
/// `combined_deposit == combined_withdrawn + combined_refundable + combined_remaining_streamable`
/// and `0 <= withdrawn <= streamed <= deposit` for each leg.
pub fn check_pair_conservation(
    env: &Env,
    stream_a: &Stream,
    stream_b: &Stream,
    now: u64,
) -> Result<(), StreamError> {
    let streamed_a = stream::streamed_amount_with_plan(env, stream_a, now)?;
    let streamed_b = stream::streamed_amount_with_plan(env, stream_b, now)?;

    if stream_a.withdrawn < 0
        || stream_a.withdrawn > streamed_a
        || streamed_a > stream_a.deposit
        || stream_b.withdrawn < 0
        || stream_b.withdrawn > streamed_b
        || streamed_b > stream_b.deposit
    {
        return Err(StreamError::SwapInvariantViolation);
    }

    let combined_deposit = stream_a
        .deposit
        .checked_add(stream_b.deposit)
        .ok_or(StreamError::MathOverflow)?;
    let combined_withdrawn = stream_a
        .withdrawn
        .checked_add(stream_b.withdrawn)
        .ok_or(StreamError::MathOverflow)?;
    let refundable_a = streamed_a
        .checked_sub(stream_a.withdrawn)
        .ok_or(StreamError::SwapInvariantViolation)?;
    let refundable_b = streamed_b
        .checked_sub(stream_b.withdrawn)
        .ok_or(StreamError::SwapInvariantViolation)?;
    let combined_refundable = refundable_a
        .checked_add(refundable_b)
        .ok_or(StreamError::MathOverflow)?;
    let remaining_a = stream_a
        .deposit
        .checked_sub(streamed_a)
        .ok_or(StreamError::SwapInvariantViolation)?;
    let remaining_b = stream_b
        .deposit
        .checked_sub(streamed_b)
        .ok_or(StreamError::SwapInvariantViolation)?;
    let combined_remaining = remaining_a
        .checked_add(remaining_b)
        .ok_or(StreamError::MathOverflow)?;

    let accounted = combined_withdrawn
        .checked_add(combined_refundable)
        .and_then(|v| v.checked_add(combined_remaining))
        .ok_or(StreamError::MathOverflow)?;

    if combined_deposit != accounted {
        return Err(StreamError::SwapInvariantViolation);
    }
    Ok(())
}

/// Computes `(net_to_b, net_to_a, offset)` from the interval accrual deltas.
/// Never produces non-zero values for both directions simultaneously.
pub fn compute_net_settlement(
    delta_a: i128,
    delta_b: i128,
) -> Result<(i128, i128, i128), StreamError> {
    if delta_a < 0 || delta_b < 0 {
        return Err(StreamError::SwapInvariantViolation);
    }
    if delta_a >= delta_b {
        let net = delta_a
            .checked_sub(delta_b)
            .ok_or(StreamError::MathOverflow)?;
        Ok((net, 0, delta_b))
    } else {
        let net = delta_b
            .checked_sub(delta_a)
            .ok_or(StreamError::MathOverflow)?;
        Ok((0, net, delta_a))
    }
}

fn ensure_stream_swappable(env: &Env, stream: &Stream, now: u64) -> Result<(), StreamError> {
    if stream.status != StreamStatus::Active {
        return Err(StreamError::SwapIncompatibleStreams);
    }
    if stream::get_paused_at(env, stream.id).is_some()
        || dispute::get_dispute_opt(env, stream.id).is_some()
    {
        return Err(StreamError::SwapIncompatibleStreams);
    }
    if let Some(existing_id) = get_stream_swap_id(env, stream.id) {
        if let Some(mut existing) = get_swap(env, existing_id) {
            if existing.status == SwapStatus::Proposed && now >= existing.expires_at {
                existing.status = SwapStatus::Unwound;
                put_swap(env, &existing);
                clear_stream_swap_id(env, existing.leg_a_id);
                clear_stream_swap_id(env, existing.leg_b_id);
            } else if existing.status != SwapStatus::Unwound {
                return Err(StreamError::SwapAlreadyActive);
            }
        }
    }
    Ok(())
}

pub fn propose_swap(
    env: &Env,
    caller: &Address,
    leg_a_id: u64,
    leg_b_id: u64,
) -> Result<u64, StreamError> {
    caller.require_auth();
    if leg_a_id == leg_b_id {
        return Err(StreamError::SwapIncompatibleStreams);
    }

    let now = env.ledger().timestamp();
    let stream_a = stream::get_stream(env, leg_a_id)?;
    let stream_b = stream::get_stream(env, leg_b_id)?;

    if stream_a.token != stream_b.token {
        return Err(StreamError::SwapIncompatibleStreams);
    }
    ensure_stream_swappable(env, &stream_a, now)?;
    ensure_stream_swappable(env, &stream_b, now)?;
    check_pair_conservation(env, &stream_a, &stream_b, now)?;

    let counterparty = if *caller == stream_a.sender {
        stream_b.sender.clone()
    } else if *caller == stream_b.sender {
        stream_a.sender.clone()
    } else {
        return Err(StreamError::NotAuthorized);
    };

    let swap_id = next_swap_id(env)?;
    let expires_at = now.saturating_add(SWAP_PROPOSAL_TTL_SECONDS);
    let swap = StreamSwap {
        id: swap_id,
        leg_a_id,
        leg_b_id,
        token: stream_a.token.clone(),
        proposed_by: caller.clone(),
        counterparty: counterparty.clone(),
        status: SwapStatus::Proposed,
        proposed_at: now,
        expires_at,
        executed_at: 0,
        last_settled_at: 0,
        last_streamed_a: 0,
        last_streamed_b: 0,
        last_withdrawn_a: 0,
        last_withdrawn_b: 0,
        netted_a: 0,
        netted_b: 0,
        total_net_to_b: 0,
        total_net_to_a: 0,
    };

    put_swap(env, &swap);
    set_stream_swap_id(env, leg_a_id, swap_id);
    set_stream_swap_id(env, leg_b_id, swap_id);

    SwapProposed {
        swap_id,
        leg_a_id,
        leg_b_id,
        proposed_by: caller.clone(),
        counterparty,
        expires_at,
    }
    .publish(env);

    Ok(swap_id)
}

pub fn accept_swap(env: &Env, caller: &Address, swap_id: u64) -> Result<(), StreamError> {
    caller.require_auth();
    let now = env.ledger().timestamp();

    let mut swap = get_swap(env, swap_id).ok_or(StreamError::SwapNotFound)?;
    if swap.status != SwapStatus::Proposed {
        return Err(StreamError::SwapNotProposed);
    }
    if *caller != swap.counterparty {
        return Err(StreamError::SwapNotCounterparty);
    }
    if now >= swap.expires_at {
        return Err(StreamError::SwapProposalExpired);
    }

    let stream_a = stream::get_stream(env, swap.leg_a_id)?;
    let stream_b = stream::get_stream(env, swap.leg_b_id)?;
    if stream_a.status != StreamStatus::Active
        || stream_b.status != StreamStatus::Active
        || stream_a.token != stream_b.token
        || stream::get_paused_at(env, stream_a.id).is_some()
        || stream::get_paused_at(env, stream_b.id).is_some()
        || dispute::get_dispute_opt(env, stream_a.id).is_some()
        || dispute::get_dispute_opt(env, stream_b.id).is_some()
    {
        return Err(StreamError::SwapIncompatibleStreams);
    }

    check_pair_conservation(env, &stream_a, &stream_b, now)?;
    let streamed_a = stream::streamed_amount_with_plan(env, &stream_a, now)?;
    let streamed_b = stream::streamed_amount_with_plan(env, &stream_b, now)?;

    swap.status = SwapStatus::Active;
    swap.executed_at = now;
    swap.last_settled_at = now;
    swap.last_streamed_a = streamed_a;
    swap.last_streamed_b = streamed_b;
    swap.last_withdrawn_a = stream_a.withdrawn;
    swap.last_withdrawn_b = stream_b.withdrawn;
    put_swap(env, &swap);

    SwapExecuted {
        swap_id: swap.id,
        leg_a_id: swap.leg_a_id,
        leg_b_id: swap.leg_b_id,
        executed_by: caller.clone(),
        executed_at: now,
    }
    .publish(env);

    Ok(())
}

pub fn cancel_swap_proposal(env: &Env, caller: &Address, swap_id: u64) -> Result<(), StreamError> {
    caller.require_auth();
    let mut swap = get_swap(env, swap_id).ok_or(StreamError::SwapNotFound)?;
    if swap.status != SwapStatus::Proposed {
        return Err(StreamError::SwapNotProposed);
    }
    if *caller != swap.proposed_by && *caller != swap.counterparty {
        return Err(StreamError::NotAuthorized);
    }

    swap.status = SwapStatus::Unwound;
    put_swap(env, &swap);
    clear_stream_swap_id(env, swap.leg_a_id);
    clear_stream_swap_id(env, swap.leg_b_id);

    SwapUnwound {
        swap_id: swap.id,
        leg_a_id: swap.leg_a_id,
        leg_b_id: swap.leg_b_id,
        reason: Symbol::new(env, "proposal_cancelled"),
        total_net_to_b: swap.total_net_to_b,
        total_net_to_a: swap.total_net_to_a,
    }
    .publish(env);

    Ok(())
}

fn settle_swap_internal(
    env: &Env,
    swap: &mut StreamSwap,
    now: u64,
) -> Result<(i128, i128), StreamError> {
    let mut stream_a = stream::get_stream(env, swap.leg_a_id)?;
    let mut stream_b = stream::get_stream(env, swap.leg_b_id)?;

    check_pair_conservation(env, &stream_a, &stream_b, now)?;

    let cur_a = stream::streamed_amount_with_plan(env, &stream_a, now)?;
    let cur_b = stream::streamed_amount_with_plan(env, &stream_b, now)?;

    let delta_a = cur_a
        .checked_sub(swap.last_streamed_a)
        .ok_or(StreamError::SwapInvariantViolation)?;
    let delta_b = cur_b
        .checked_sub(swap.last_streamed_b)
        .ok_or(StreamError::SwapInvariantViolation)?;

    let (net_to_b, net_to_a, offset) = compute_net_settlement(delta_a, delta_b)?;

    // Gross withdrawals taken during the interval were paid at the original
    // rates. Credit them against the swapped entitlement instead of paying
    // the net difference on top (double-withdraw) or marking `withdrawn`
    // past `streamed` (invariant revert that also blocked cancellation).
    // Withdrawals of pre-swap accrual (up to `last_streamed_*`) are not
    // interval payments and stay untouched.
    let paid_a = stream_a
        .withdrawn
        .checked_sub(swap.last_streamed_a.max(swap.last_withdrawn_a))
        .unwrap_or(0)
        .max(0);
    let paid_b = stream_b
        .withdrawn
        .checked_sub(swap.last_streamed_b.max(swap.last_withdrawn_b))
        .unwrap_or(0)
        .max(0);

    // Swapped entitlements for the interval, minus what was already paid.
    // An overpayment (gross withdrawal above the swapped entitlement) is
    // not clawed back; the other leg is capped at the interval cash still
    // held by the contract so pre-swap accrual is never spent here.
    let interval_cash = delta_a
        .checked_sub(paid_a)
        .and_then(|v| v.checked_add(delta_b))
        .and_then(|v| v.checked_sub(paid_b))
        .ok_or(StreamError::MathOverflow)?
        .max(0);
    let due_a = delta_b
        .checked_sub(paid_a)
        .ok_or(StreamError::MathOverflow)?;
    let due_b = delta_a
        .checked_sub(paid_b)
        .ok_or(StreamError::MathOverflow)?;
    let pay_a = due_a.clamp(0, interval_cash);
    let pay_b = due_b.clamp(
        0,
        interval_cash
            .checked_sub(pay_a)
            .ok_or(StreamError::MathOverflow)?,
    );

    // Effects first (CEI). Mark the full interval accrual consumed on both
    // legs: the netted offset is settled here and is not re-withdrawable,
    // while any pre-swap unwithdrawn balance remains available.
    swap.last_settled_at = now;
    swap.last_streamed_a = cur_a;
    swap.last_streamed_b = cur_b;
    swap.netted_a = swap
        .netted_a
        .checked_add(offset)
        .ok_or(StreamError::MathOverflow)?;
    swap.netted_b = swap
        .netted_b
        .checked_add(offset)
        .ok_or(StreamError::MathOverflow)?;
    swap.total_net_to_b = swap
        .total_net_to_b
        .checked_add(net_to_b)
        .ok_or(StreamError::MathOverflow)?;
    swap.total_net_to_a = swap
        .total_net_to_a
        .checked_add(net_to_a)
        .ok_or(StreamError::MathOverflow)?;

    stream_a.withdrawn = stream_a
        .withdrawn
        .checked_add(
            delta_a
                .checked_sub(paid_a)
                .ok_or(StreamError::MathOverflow)?,
        )
        .ok_or(StreamError::MathOverflow)?;
    stream_b.withdrawn = stream_b
        .withdrawn
        .checked_add(
            delta_b
                .checked_sub(paid_b)
                .ok_or(StreamError::MathOverflow)?,
        )
        .ok_or(StreamError::MathOverflow)?;
    swap.last_withdrawn_a = stream_a.withdrawn;
    swap.last_withdrawn_b = stream_b.withdrawn;
    stream::put_stream(env, &stream_a);
    stream::put_stream(env, &stream_b);
    put_swap(env, swap);
    check_pair_conservation(env, &stream_a, &stream_b, now)?;

    // Interactions: pay each recipient the unpaid part of their swapped
    // entitlement (net difference plus the offset, settled once here).
    let contract_addr = env.current_contract_address();
    let client = token::Client::new(env, &swap.token);
    if pay_b > 0 {
        client
            .try_transfer(&contract_addr, &stream_b.recipient, &pay_b)
            .map_err(|_| StreamError::RecipientPayoutFailed)?
            .map_err(|_| StreamError::RecipientPayoutFailed)?;
    }
    if pay_a > 0 {
        client
            .try_transfer(&contract_addr, &stream_a.recipient, &pay_a)
            .map_err(|_| StreamError::RecipientPayoutFailed)?
            .map_err(|_| StreamError::RecipientPayoutFailed)?;
    }

    Ok((net_to_b, net_to_a))
}

pub fn settle_swap(env: &Env, caller: &Address, swap_id: u64) -> Result<(i128, i128), StreamError> {
    caller.require_auth();
    let now = env.ledger().timestamp();
    let mut swap = get_swap(env, swap_id).ok_or(StreamError::SwapNotFound)?;
    if swap.status != SwapStatus::Active {
        return Err(StreamError::SwapAlreadyUnwound);
    }
    settle_swap_internal(env, &mut swap, now)
}

pub fn unwind_swap(env: &Env, caller: &Address, swap_id: u64) -> Result<(), StreamError> {
    caller.require_auth();
    let now = env.ledger().timestamp();
    let mut swap = get_swap(env, swap_id).ok_or(StreamError::SwapNotFound)?;
    if swap.status == SwapStatus::Unwound {
        return Err(StreamError::SwapAlreadyUnwound);
    }
    if swap.status == SwapStatus::Proposed {
        return cancel_swap_proposal(env, caller, swap_id);
    }

    let stream_a = stream::get_stream(env, swap.leg_a_id)?;
    let stream_b = stream::get_stream(env, swap.leg_b_id)?;
    let expired = now >= stream_a.end_time || now >= stream_b.end_time;
    if !expired && *caller != swap.proposed_by && *caller != swap.counterparty {
        return Err(StreamError::NotAuthorized);
    }

    settle_swap_internal(env, &mut swap, now)?;
    swap.status = SwapStatus::Unwound;
    put_swap(env, &swap);
    clear_stream_swap_id(env, swap.leg_a_id);
    clear_stream_swap_id(env, swap.leg_b_id);

    let reason = if expired {
        Symbol::new(env, "expired")
    } else {
        Symbol::new(env, "unwound")
    };

    SwapUnwound {
        swap_id: swap.id,
        leg_a_id: swap.leg_a_id,
        leg_b_id: swap.leg_b_id,
        reason,
        total_net_to_b: swap.total_net_to_b,
        total_net_to_a: swap.total_net_to_a,
    }
    .publish(env);

    Ok(())
}

/// Unwinds any linked swap when one of its legs is cancelled, restoring the
/// surviving leg's original routing with no value loss.
pub fn unwind_on_cancel(env: &Env, stream_id: u64, now: u64) -> Result<(), StreamError> {
    let Some(swap_id) = get_stream_swap_id(env, stream_id) else {
        return Ok(());
    };
    let Some(mut swap) = get_swap(env, swap_id) else {
        clear_stream_swap_id(env, stream_id);
        return Ok(());
    };
    if swap.status == SwapStatus::Unwound {
        clear_stream_swap_id(env, stream_id);
        return Ok(());
    }
    if swap.status == SwapStatus::Active {
        // A swap settlement failure must not revert the whole cancellation:
        // unwind the link and let the cancel split proceed on the legs'
        // recorded `withdrawn`. A token payout failure still propagates,
        // because settlement state was already written (CEI) and silently
        // continuing would lock the unpaid amount.
        match settle_swap_internal(env, &mut swap, now) {
            Ok(_) => {}
            Err(StreamError::RecipientPayoutFailed) => {
                return Err(StreamError::RecipientPayoutFailed);
            }
            Err(_) => {}
        }
    }

    swap.status = SwapStatus::Unwound;
    put_swap(env, &swap);
    clear_stream_swap_id(env, swap.leg_a_id);
    clear_stream_swap_id(env, swap.leg_b_id);

    SwapUnwound {
        swap_id: swap.id,
        leg_a_id: swap.leg_a_id,
        leg_b_id: swap.leg_b_id,
        reason: Symbol::new(env, "leg_cancelled"),
        total_net_to_b: swap.total_net_to_b,
        total_net_to_a: swap.total_net_to_a,
    }
    .publish(env);

    Ok(())
}
