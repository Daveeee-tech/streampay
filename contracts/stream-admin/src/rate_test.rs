//! Rate renegotiation: propose/accept/cancel, settlement, segment cap, footprint (moved from core `test.rs`, #441).
#![cfg(test)]

use soroban_sdk::testutils::{Address as _, Events as _};
use soroban_sdk::token::Client as TokenClient;
use soroban_sdk::{Address, Event as _};

use crate::fixture::{Fixture, DEPOSIT};
use soroban_sdk::token::StellarAssetClient;
use streampay_contract::{streamed_amount_at_segments, streamed_at};
use streampay_types::{
    PendingRateChange, RateSegment, MAX_RATE_SEGMENTS, RATE_PROPOSAL_TTL_SECONDS,
};
use streampay_types::{StreamError, StreamStatus};

use crate::events::{RateChangeAccepted, RateChangeProposed};

const DAY: u64 = 24 * 60 * 60;
const RENEGOTIATION_DURATION: u64 = 10 * DAY;

/// A stream at `at` seconds into a `duration` window, with no renegotiation
/// yet (moved from core `test.rs`).
fn schedule_fixture(deposit: i128, duration: u64, at: u64) -> (Fixture, u64) {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(deposit, 0, duration, false);
    f.advance_time(at);
    (f, id)
}

/// A window priced at `allocation` tokens over exactly its own length: the
/// shape a renegotiation writes, where accrual has no rounding residue.
fn window(start_time: u64, end_time: u64, allocation: i128) -> RateSegment {
    RateSegment {
        start_time,
        end_time,
        allocation,
        basis_seconds: end_time - start_time,
    }
}

/// A rate increase is priced out of the unaccrued remainder, and the shortfall
/// is pulled from the sender in the same transaction that installs the window.
#[test]
fn rate_increase_pulls_the_exact_shortfall() {
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 3 * DAY);
    let owed = DEPOSIT * 3 / 10; // three of ten days accrued
    let reserved = 20_000i128 * (RENEGOTIATION_DURATION - 3 * DAY) as i128;
    let shortfall = reserved - (DEPOSIT - owed);

    let before_sender = TokenClient::new(&f.env, &f.token).balance(&f.sender);
    let before_contract = TokenClient::new(&f.env, &f.token).balance(&f.core_id);

    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &20_000);
    assert_eq!(
        f.admin.pending_rate_change(&id),
        Some(PendingRateChange {
            stream_id: id,
            proposed_by: f.sender.clone(),
            counterparty: f.recipient.clone(),
            amount_per_second: 20_000,
            expires_at: 3 * DAY + RATE_PROPOSAL_TTL_SECONDS,
        })
    );
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &id);

    let s = f.core.mock_all_auths().get_stream(&id);
    assert_eq!(s.deposit, owed + reserved);
    assert_eq!(s.withdrawn, 0);
    assert_eq!(s.status, StreamStatus::Active);
    assert_eq!(f.core.rate_segments(&id), {
        let mut expected = soroban_sdk::Vec::new(&f.env);
        // The head keeps the original `(deposit, duration)` pair, which is
        // what preserves the accrual computed before the change.
        expected.push_back(RateSegment {
            start_time: 0,
            end_time: 3 * DAY,
            allocation: DEPOSIT,
            basis_seconds: RENEGOTIATION_DURATION,
        });
        expected.push_back(window(3 * DAY, 10 * DAY, reserved));
        expected
    });
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        before_sender - shortfall
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.core_id),
        before_contract + shortfall
    );
    assert!(f.admin.pending_rate_change(&id).is_none());
    assert_eq!(f.core.mock_all_auths().available(&id), owed);
}

/// The "rate increase without funds" case: the pull is the last check before the
/// effects, so a sender who cannot cover the shortfall leaves a stream that
/// looks exactly as if the negotiation never happened — including the offer,
/// which stays open for a retry once the balance is there.
#[test]
fn rate_increase_without_funds_changes_nothing() {
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 3 * DAY);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &DEPOSIT);

    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_rate_change(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::TopUpTransferFailed);

    assert_eq!(f.core.mock_all_auths().get_stream(&id).deposit, DEPOSIT);
    assert_eq!(f.core.rate_segments(&id).len(), 0);
    assert!(f.admin.pending_rate_change(&id).is_some());
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.core_id),
        DEPOSIT
    );
}

/// A decrease frees exactly the escrow the new rate no longer needs. The refund
/// is the last interaction: were it to fail, the whole acceptance would roll
/// back rather than half-apply a schedule.
#[test]
fn rate_decrease_refunds_the_freed_escrow() {
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 3 * DAY);
    let owed = DEPOSIT * 3 / 10;
    let reserved = 5_000i128 * (RENEGOTIATION_DURATION - 3 * DAY) as i128;
    let refund = (DEPOSIT - owed) - reserved;

    let before_sender = TokenClient::new(&f.env, &f.token).balance(&f.sender);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.recipient, &id, &5_000);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.sender, &id);

    assert_eq!(
        f.core.mock_all_auths().get_stream(&id).deposit,
        owed + reserved
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        before_sender + refund
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.core_id),
        owed + reserved
    );
}

/// The funds-bug property, checked against the formula the stream used before
/// the change rather than a second reading of contract state: every timestamp
/// at or before the boundary still prices out of the original
/// `(deposit, duration)` pair, and every timestamp after it prices the new rate
/// with no rounding residue.
#[test]
fn rate_change_never_reprices_the_past() {
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 3 * DAY);
    let boundary = 3 * DAY;
    let owed = DEPOSIT * 3 / 10;
    let new_rate = 20_000i128;
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &new_rate);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &id);

    let s = f.core.mock_all_auths().get_stream(&id);
    let segments = f.core.rate_segments(&id);
    for offset in (0..=boundary).step_by(3_600) {
        assert_eq!(
            streamed_amount_at_segments(&s, offset, &segments),
            streamed_at(DEPOSIT, RENEGOTIATION_DURATION, offset),
            "accrual at {offset} changed retroactively"
        );
    }
    for offset in (boundary..=10 * DAY).step_by(7_331) {
        assert_eq!(
            streamed_amount_at_segments(&s, offset, &segments).unwrap(),
            owed + new_rate * (offset - boundary) as i128,
            "the new rate is not exact at {offset}"
        );
    }
    // The window ends fully funded: the endpoint of the schedule is the deposit
    // acceptance wrote, so nothing is left unstreamable and nothing overdrawn.
    assert_eq!(
        streamed_amount_at_segments(&s, 10 * DAY, &segments).unwrap(),
        s.deposit
    );

    // The on-chain read agrees at the boundary and after a day of the new rate.
    assert_eq!(f.core.mock_all_auths().available(&id), owed);
    f.advance_time(DAY);
    assert_eq!(
        f.core.mock_all_auths().available(&id),
        owed + new_rate * DAY as i128
    );
}

/// Whole-token flooring lives only in the original window. A deposit that does
/// not divide by its duration still leaves `owed` untouched at the boundary,
/// and the rest of the stream prices to the token.
#[test]
fn rate_decrease_mid_second_keeps_the_floor_where_it_belongs() {
    // 3_000_000_000 over 7 seconds: 428_571_428.57 tokens per second.
    let (f, id) = schedule_fixture(3_000_000_000, 7, 3);
    let owed = 3_000_000_000i128 * 3 / 7;
    assert_eq!(f.core.mock_all_auths().available(&id), owed);

    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &1);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &id);

    let s = f.core.mock_all_auths().get_stream(&id);
    assert_eq!(s.deposit, owed + 4);
    assert_eq!(f.core.mock_all_auths().available(&id), owed);
    for second in 1..=4u64 {
        f.advance_time(1);
        assert_eq!(
            f.core.mock_all_auths().available(&id),
            owed + second as i128
        );
    }
    // Cancelled at the endpoint: the recipient's claim is the whole deposit and
    // the sender's refund is zero.
    let before_recipient = TokenClient::new(&f.env, &f.token).balance(&f.recipient);
    f.core.mock_all_auths().cancel_stream(&f.sender, &id);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient) - before_recipient,
        owed + 4
    );
}

#[test]
fn rate_proposal_follows_the_two_step_window() {
    // Twenty days so the seven-day acceptance window closes before the stream
    // does: expiry and elapsed-window are different rejections.
    let (f, id) = schedule_fixture(DEPOSIT, 20 * DAY, 3 * DAY);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &1);

    let stranger = Address::generate(&f.env);
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_rate_change(&stranger, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);

    // Only one offer at a time, and neither party may overwrite the other's.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_rate_change(&f.recipient, &id, &2)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::RateProposalPending);

    // An expired offer is unacceptible but replaceable, and a replacement is
    // cancellable by its own proposer only.
    f.advance_time(RATE_PROPOSAL_TTL_SECONDS);
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_rate_change(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::RateProposalExpired);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &2);
    let err = f
        .admin
        .mock_all_auths()
        .try_cancel_rate_change(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);
    f.admin.mock_all_auths().cancel_rate_change(&f.sender, &id);
    assert!(f.admin.pending_rate_change(&id).is_none());

    // Accepting with no offer stored is its own code, not `NotAuthorized`.
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_rate_change(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NoPendingRateChange);
}

#[test]
fn rate_change_requires_an_active_stream_and_a_window_to_rate() {
    let f = Fixture::setup_quiet();
    let cancelled = f.create_stream(DEPOSIT, 0, RENEGOTIATION_DURATION, true);
    f.core.mock_all_auths().cancel_stream(&f.sender, &cancelled);
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_rate_change(&f.sender, &cancelled, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);

    // A stream whose window closed while it stayed Active has nothing left to
    // re-rate: both halves of the handshake refuse it, and the open offer
    // changes nothing.
    let ended = f.create_stream(DEPOSIT, 0, 4 * DAY, false);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &ended, &1);
    f.advance_time(4 * DAY + 1);
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_rate_change(&f.sender, &ended, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InvalidTimeRange);
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_rate_change(&f.recipient, &ended)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InvalidTimeRange);
    assert_eq!(f.core.mock_all_auths().get_stream(&ended).deposit, DEPOSIT);
    assert_eq!(f.core.rate_segments(&ended).len(), 0);

    // A stranger cannot open an offer at all. Checked on a live stream: the
    // window guard above fires first, and it is not an authorization failure.
    let live = f.create_stream(DEPOSIT, 0, RENEGOTIATION_DURATION, false);
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_rate_change(&Address::generate(&f.env), &live, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);
    assert!(f.admin.pending_rate_change(&live).is_none());
}

/// A role transfer changes the counterparty: the successor inherits the stream,
/// not a deal they never agreed to, and the stale offer still gets cleaned up by
/// whoever made it.
#[test]
fn ownership_transfer_invalidates_a_pending_rate_change() {
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 3 * DAY);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &20_000);

    let heir = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.recipient, &id, &heir);
    f.admin
        .mock_all_auths()
        .accept_ownership_transfer(&heir, &id);

    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_rate_change(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);
    assert_eq!(f.core.mock_all_auths().get_stream(&id).deposit, DEPOSIT);

    // The successor is not bound, but is not blocked either: the original
    // proposer can drop the offer, and a fresh one is accepted normally.
    f.admin.mock_all_auths().cancel_rate_change(&f.sender, &id);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &20_000);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&heir, &id);
    assert_eq!(f.core.rate_segments(&id).len(), 2);
    assert_eq!(f.core.mock_all_auths().get_stream(&id).recipient, heir);
}

/// The read paths must not disagree with the money: `available`, `withdraw_max`
/// and the cancellation split all price the same schedule, and the two payouts
/// still add up to the deposit.
#[test]
fn withdrawals_and_cancellation_honor_the_schedule() {
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 3 * DAY);
    let owed = DEPOSIT * 3 / 10;
    let new_rate = 5_000i128;
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &new_rate);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &id);

    let deposit = f.core.mock_all_auths().get_stream(&id).deposit;
    f.advance_time(DAY); // four of ten days in
    let accrued = owed + new_rate * DAY as i128;
    assert_eq!(f.core.mock_all_auths().available(&id), accrued);
    assert_eq!(f.core.mock_all_auths().withdraw_max(&id), accrued);

    let s = f.core.mock_all_auths().get_stream(&id);
    assert_eq!(s.withdrawn, accrued);
    assert_eq!(s.status, StreamStatus::Active);
    assert_eq!(f.core.mock_all_auths().available(&id), 0);

    let before_sender = TokenClient::new(&f.env, &f.token).balance(&f.sender);
    f.core.mock_all_auths().cancel_stream(&f.sender, &id);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender) - before_sender,
        deposit - accrued,
        "the cancel split must refund exactly the remainder of the schedule"
    );
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.core_id), 0);
}

/// A top-up on a renegotiated stream grows the window being streamed, priced
/// pro-rata exactly as it is on a single-window stream, and leaves every
/// accepted window before it alone.
#[test]
fn top_up_after_a_rate_change_grows_only_the_current_window() {
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 3 * DAY);
    let owed = DEPOSIT * 3 / 10;
    let reserved = 20_000i128 * (RENEGOTIATION_DURATION - 3 * DAY) as i128;
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &20_000);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &id);

    f.advance_time(2 * DAY); // two days of the new window have streamed
    let tail_seconds = RENEGOTIATION_DURATION - 3 * DAY;
    let top_up = 1_000i128;
    let before = f.core.mock_all_auths().available(&id);
    f.core.mock_all_auths().top_up(&id, &top_up);

    let segments = f.core.rate_segments(&id);
    assert_eq!(segments.len(), 2);
    let head = segments.get(0).unwrap();
    let tail = segments.get(1).unwrap();
    assert_eq!(head.allocation, DEPOSIT);
    assert_eq!(head.basis_seconds, RENEGOTIATION_DURATION);
    assert_eq!(tail.allocation, reserved + top_up);
    assert_eq!(tail.basis_seconds, tail_seconds);
    assert_eq!(
        f.core.mock_all_auths().get_stream(&id).deposit,
        owed + reserved + top_up
    );
    // The added funds accrue pro-rata over the window they were added to: two
    // of the seven remaining days, floored to whole tokens.
    assert_eq!(
        f.core.mock_all_auths().available(&id) - before,
        top_up * (2 * DAY as i128) / tail_seconds as i128
    );
}

/// The schedule is bounded so `available`/`withdraw` stay cheap to price: one
/// window more than `MAX_RATE_SEGMENTS` refuses, and the refusal leaves the
/// stream exactly as it was. Renegotiating at the floored original rate keeps
/// every adjustment negative, so no party ever needs new funds here.
#[test]
fn rate_segment_limit_is_enforced() {
    let rate = DEPOSIT / RENEGOTIATION_DURATION as i128;
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 0);
    for _ in 1..MAX_RATE_SEGMENTS {
        f.advance_time(1);
        f.admin
            .mock_all_auths()
            .propose_rate_change(&f.sender, &id, &rate);
        f.admin
            .mock_all_auths_allowing_non_root_auth()
            .accept_rate_change(&f.recipient, &id);
    }
    assert_eq!(f.core.rate_segments(&id).len(), MAX_RATE_SEGMENTS);

    let before = f.core.mock_all_auths().get_stream(&id);
    let escrow = TokenClient::new(&f.env, &f.token).balance(&f.core_id);
    f.advance_time(1);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &rate);
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_rate_change(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::TooManyRateSegments);

    assert_eq!(
        f.core.mock_all_auths().get_stream(&id).deposit,
        before.deposit
    );
    assert_eq!(f.core.rate_segments(&id).len(), MAX_RATE_SEGMENTS);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.core_id),
        escrow
    );
    // The rejected offer is still cancellable: hitting the cap never strands a
    // proposal on the stream.
    f.admin.mock_all_auths().cancel_rate_change(&f.sender, &id);
    assert!(f.admin.pending_rate_change(&id).is_none());
}

#[test]
fn rate_change_events_are_emitted_with_expected_payloads() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, 0, RENEGOTIATION_DURATION, false);
    f.advance_time(3 * DAY);
    let now = f.env.ledger().timestamp();
    let _ = f.env.events().all();

    let new_rate = 20_000i128;
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &new_rate);
    let proposed = RateChangeProposed {
        stream_id: id,
        proposed_by: f.sender.clone(),
        counterparty: f.recipient.clone(),
        amount_per_second: new_rate,
        expires_at: now + RATE_PROPOSAL_TTL_SECONDS,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.admin_id),
        [proposed.to_xdr(&f.env, &f.admin_id)],
    );

    let owed = DEPOSIT * 3 / 10;
    let reserved = new_rate * (RENEGOTIATION_DURATION - 3 * DAY) as i128;
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &id);
    let accepted = RateChangeAccepted {
        stream_id: id,
        accepted_by: f.recipient.clone(),
        new_amount_per_second: new_rate,
        effective_from: now,
        owed_at_change: owed,
        reserved_at_new_rate: reserved,
        adjustment: reserved - (DEPOSIT - owed),
        deposit: owed + reserved,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.admin_id),
        [accepted.to_xdr(&f.env, &f.admin_id)],
    );
}

/// A frozen contract settles nothing: the offer can be neither placed nor
/// accepted, and the stream's schedule is untouched by the attempt.
#[test]
fn rate_change_is_blocked_while_frozen() {
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 3 * DAY);
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);

    // Placing an offer while frozen refuses with `ContractFrozen`, and no
    // proposal is stored.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_rate_change(&f.sender, &id, &20_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    assert!(f.admin.pending_rate_change(&id).is_none());

    // An offer placed before the freeze can be neither accepted nor
    // cancelled while frozen.
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &20_000);
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_rate_change(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    let err = f
        .admin
        .mock_all_auths()
        .try_cancel_rate_change(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    assert!(f.admin.pending_rate_change(&id).is_some());
    assert_eq!(f.core.rate_segments(&id).len(), 0);

    // Unfreezing settles nothing by itself — and the still-pending offer
    // then settles normally.
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    assert_eq!(f.core.rate_segments(&id).len(), 0);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &id);
    assert!(f.admin.pending_rate_change(&id).is_none());
    assert_eq!(f.core.rate_segments(&id).len(), 2);
}

/// `MAX_RATE_SEGMENTS` is a gas bound, not a tidiness rule: pricing a schedule
/// that is at the cap must stay predictable, so the worst case is measured here
/// rather than argued about. The number this asserts is the honest one -- a full
/// 32-window schedule costs a small multiple of the single-window path, and it
/// is what any client has to budget for before accepting a 32nd renegotiation.
#[test]
fn full_schedule_pricing_is_bounded() {
    let rate = DEPOSIT / RENEGOTIATION_DURATION as i128;
    let (f, id) = schedule_fixture(DEPOSIT, RENEGOTIATION_DURATION, 0);
    for _ in 1..MAX_RATE_SEGMENTS {
        f.advance_time(1);
        f.admin
            .mock_all_auths()
            .propose_rate_change(&f.sender, &id, &rate);
        f.admin
            .mock_all_auths_allowing_non_root_auth()
            .accept_rate_change(&f.recipient, &id);
    }
    assert_eq!(f.core.rate_segments(&id).len(), MAX_RATE_SEGMENTS);

    f.advance_time(DAY);
    f.env.cost_estimate().budget().reset_unlimited();
    f.core.mock_all_auths().withdraw(&id, &(DEPOSIT / 50));
    let cpu_full = f.env.cost_estimate().budget().cpu_instruction_cost();
    assert!(
        cpu_full <= 1_000_000,
        "withdraw at the segment cap exceeded budget: {}",
        cpu_full
    );
}

#[test]
fn hot_path_footprint_harness() {
    // Budgets are measured values plus ~1% headroom, not aspirational numbers.
    // Rate renegotiation (#54) keeps its schedule under its own storage key, so
    // every accrual path pays one extra persistent lookup even for a stream that
    // never renegotiated. The cheaper alternative, a "has a schedule" flag,
    // would mean a new `Stream` field: a layout change for every stored stream.
    // Pause/resume (#24) does the same with its `StreamPause` key: one more
    // persistent lookup per accrual read, instead of new `Stream` fields.
    // See docs/FOOTPRINT.md.
    fn measured(label: &str, cpu: u64, mem: u64) {
        std::println!("FOOTPRINT: path={label} cpu={cpu} mem={mem}");
    }

    let f = Fixture::setup();
    let duration = 30 * DAY;

    // 1. create_stream
    f.env.cost_estimate().budget().reset_unlimited();
    let id = f.create_stream(DEPOSIT, DAY, duration, true);
    let cpu_create = f.env.cost_estimate().budget().cpu_instruction_cost();
    let mem_create = f.env.cost_estimate().budget().memory_bytes_cost();
    measured("create_stream", cpu_create, mem_create);
    assert!(
        // 560k on main; the split measures 583,911 on this path (#441).
        cpu_create <= 600_000,
        "create_stream exceeded budget: {}",
        cpu_create
    );

    // 2. withdraw
    f.advance_time(DAY + 5 * DAY);
    f.env.cost_estimate().budget().reset_unlimited();
    f.core.mock_all_auths().withdraw(&id, &(DEPOSIT / 10));
    let cpu_withdraw = f.env.cost_estimate().budget().cpu_instruction_cost();
    let mem_withdraw = f.env.cost_estimate().budget().memory_bytes_cost();
    measured("withdraw", cpu_withdraw, mem_withdraw);
    assert!(
        // 480k on main; the split measures 484,909 on this path (#441).
        cpu_withdraw <= 500_000,
        "withdraw exceeded budget: {}",
        cpu_withdraw
    );

    // 3. cancel_stream
    f.advance_time(5 * DAY);
    f.env.cost_estimate().budget().reset_unlimited();
    f.core.mock_all_auths().cancel_stream(&f.sender, &id);
    let cpu_cancel = f.env.cost_estimate().budget().cpu_instruction_cost();
    let mem_cancel = f.env.cost_estimate().budget().memory_bytes_cost();
    measured("cancel_stream", cpu_cancel, mem_cancel);
    // Resolving the refund target is one more persistent-key read (a stream that
    // never had a role transfer or a refund amendment has no `RefundTarget` key,
    // and a missing key is metered too). The alternative — a `refund_to` field on
    // `Stream` — would break the positional encoding of every already-stored
    // record; see `docs/FOOTPRINT.md` Candidate 6.
    assert!(
        // 540k pre-dispute; the freeze check adds one dispute-key storage lookup,
        // the merged rate-renegotiation code path another ~3K of hot-path
        // instructions through shared validation helpers, and the routed refund
        // one more persistent-key read; the pause side-key check (#24) another;
        // receivables/hooks liquidation checks another; swap unwind checks
        // measured 715,561 on 2026-12-18, budget = measured + ~2% headroom.
        cpu_cancel <= 730_000,
        "cancel_stream exceeded budget: {}",
        cpu_cancel
    );

    // 4. withdraw_max on a fresh stream
    let id2 = f.create_stream(DEPOSIT, DAY, duration, true);
    f.advance_time(DAY + duration);
    f.env.cost_estimate().budget().reset_unlimited();
    f.core.mock_all_auths().withdraw_max(&id2);
    let cpu_withdraw_max = f.env.cost_estimate().budget().cpu_instruction_cost();
    let mem_withdraw_max = f.env.cost_estimate().budget().memory_bytes_cost();
    measured("withdraw_max", cpu_withdraw_max, mem_withdraw_max);
    assert!(
        // 560k before #574; a withdraw_max that *depletes* the stream now
        // also writes both parties' reputation records (two persistent
        // read/write pairs with TTL extension, a refills lookup, and two
        // ReputationUpdated events, ~182k). Non-depleting claims are
        // unaffected: the credit fires only on the depletion transition.
        cpu_withdraw_max <= 750_000,
        "withdraw_max exceeded budget: {}",
        cpu_withdraw_max
    );

    // 5. withdraw on a renegotiated stream: the price of reading one accepted
    //    window instead of the single-window formula.
    StellarAssetClient::new(&f.env, &f.token).mint(&f.sender, &DEPOSIT);
    let id3 = f.create_stream(DEPOSIT, 0, duration, true);
    f.advance_time(5 * DAY);
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id3, &1_000);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &id3);
    f.env.cost_estimate().budget().reset_unlimited();
    f.core.mock_all_auths().withdraw(&id3, &(DEPOSIT / 100));
    let cpu_scheduled_withdraw = f.env.cost_estimate().budget().cpu_instruction_cost();
    assert!(
        cpu_scheduled_withdraw <= 600_000,
        "withdraw on a scheduled stream exceeded budget: {}",
        cpu_scheduled_withdraw
    );

    // 5. set_refund_target on a fresh stream (issue #204). The amendment is a
    // read + overwrite of one key and no transfer, so it is priced next to the
    // cancel that pays the routed address. Its own fixture because the sender's
    // balance above has already been spent by the withdrawal steps.
    let g = Fixture::setup();
    let route_id = g.create_stream(DEPOSIT, DAY, duration, true);
    let routed = Address::generate(&g.env);
    g.env.cost_estimate().budget().reset_unlimited();
    g.core
        .mock_all_auths()
        .set_refund_target(&g.sender, &route_id, &routed);
    let cpu_route = g.env.cost_estimate().budget().cpu_instruction_cost();
    let mem_route = g.env.cost_estimate().budget().memory_bytes_cost();
    measured("set_refund_target", cpu_route, mem_route);
    assert!(
        // 150k on main; the split measures 156,849 on this path (#441).
        cpu_route <= 160_000,
        "set_refund_target exceeded budget: {}",
        cpu_route
    );
}
