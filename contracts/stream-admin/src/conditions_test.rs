//! Tests for conditional streams (#565), moved from the core crate (#441).
//!
//! `register_condition` / `attest_condition` live on the admin contract;
//! `is_release_gated` / `get_condition` are admin views mirroring core.
//! Withdrawal (the gated hot path) stays on the core contract.
#![cfg(test)]

extern crate std;

use soroban_sdk::{testutils::Address as _, Address, Vec};

use crate::fixture::Fixture;
use soroban_sdk::token::Client as TokenClient;
use streampay_contract::MIN_CLAIM_AMOUNT;
use streampay_contract::SWEEP_GRACE_SECONDS;
use streampay_types::{ConditionPredicate, ConditionStatus, StreamError};

const DAY: u64 = 24 * 60 * 60;
const DEPOSIT: i128 = 10_000_000_000;

#[test]
fn test_conditional_stream_quorum_and_release() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    let pub1 = Address::generate(&f.env);
    let pub2 = Address::generate(&f.env);
    let pub3 = Address::generate(&f.env);

    let mut publishers = Vec::new(&f.env);
    publishers.push_back(pub1.clone());
    publishers.push_back(pub2.clone());
    publishers.push_back(pub3.clone());

    let now = f.env.ledger().timestamp();
    let timeout = now + 5 * DAY;

    // Register release condition requiring 2 of 3 publishers
    let cond_id = f.admin.mock_all_auths().register_condition(
        &f.sender,
        &id,
        &ConditionPredicate::Boolean(true),
        &publishers,
        &2, // threshold: 2
        &timeout,
    );
    assert_eq!(cond_id, 1);

    // Condition should be Pending and stream release-gated
    assert!(f.admin.is_release_gated(&id));
    let cond = f.admin.get_condition(&id).expect("condition exists");
    assert_eq!(cond.status, ConditionStatus::Pending);

    // Advance time so accrual occurs
    f.advance_time(2 * DAY);

    // Withdrawal while condition is pending must fail with ConditionNotMet
    let res = f.core.mock_all_auths().try_withdraw(&id, &MIN_CLAIM_AMOUNT);
    assert_eq!(res.unwrap_err().unwrap(), StreamError::ConditionNotMet);

    // Publisher 1 attests
    f.admin
        .mock_all_auths()
        .attest_condition(&pub1, &id, &ConditionPredicate::Boolean(true));

    // 1 of 2 attestations: still release-gated
    assert!(f.admin.is_release_gated(&id));

    // Publisher 2 attests: quorum met!
    f.admin
        .mock_all_auths()
        .attest_condition(&pub2, &id, &ConditionPredicate::Boolean(true));

    // Condition status is now Met
    assert!(!f.admin.is_release_gated(&id));
    let cond_met = f.admin.get_condition(&id).expect("condition exists");
    assert_eq!(cond_met.status, ConditionStatus::Met);

    // Withdrawal now succeeds!
    let withdraw_res = f.core.mock_all_auths().try_withdraw(&id, &MIN_CLAIM_AMOUNT);
    assert!(withdraw_res.is_ok());
}

#[test]
fn test_conditional_stream_conservative_stale_fallback() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    let pub1 = Address::generate(&f.env);
    let mut publishers = Vec::new(&f.env);
    publishers.push_back(pub1.clone());

    let now = f.env.ledger().timestamp();
    let timeout = now + 2 * DAY;

    // Register condition
    f.admin.mock_all_auths().register_condition(
        &f.sender,
        &id,
        &ConditionPredicate::Boolean(true),
        &publishers,
        &1,
        &timeout,
    );

    // Advance time PAST timeout without attestation
    f.advance_time(3 * DAY);

    // Conservative fallback: release is held, never auto-released
    assert!(f.admin.is_release_gated(&id));
    let res = f.core.mock_all_auths().try_withdraw(&id, &MIN_CLAIM_AMOUNT);
    assert_eq!(res.unwrap_err().unwrap(), StreamError::ConditionNotMet);

    // Late attestation fails with ConditionExpired
    let attest_res = f.admin.mock_all_auths().try_attest_condition(
        &pub1,
        &id,
        &ConditionPredicate::Boolean(true),
    );
    assert_eq!(
        attest_res.unwrap_err().unwrap(),
        StreamError::ConditionExpired
    );
}

/// Moves the clock to the first second at which `id` may be swept.
fn to_sweep_time(f: &Fixture, id: u64) {
    let end = f.core.get_stream(&id).end_time;
    f.set_ledger_time(end + SWEEP_GRACE_SECONDS);
}

fn contract_balance(f: &Fixture) -> i128 {
    TokenClient::new(&f.env, &f.token).balance(&f.core_id)
}

/// Asserts the sweep of `id` is refused with `expected` and that it left the
/// stream record, the indexes and the contract's balance exactly as they were.
fn assert_sweep_refused(f: &Fixture, id: u64, expected: StreamError) {
    let before = f.core.get_stream(&id);
    let balance = contract_balance(f);
    assert!(!f.core.is_sweepable(&id));
    let err = f
        .core
        .try_sweep_stream(&id)
        .expect_err("sweep must be refused")
        .expect("contract error");
    assert_eq!(err, expected);
    assert_eq!(f.core.get_stream(&id), before);
    assert!(f.core.sender_streams(&before.sender, &0, &100).contains(id));
    assert!(f
        .core
        .recipient_streams(&before.recipient, &0, &100)
        .contains(id));
    assert_eq!(contract_balance(f), balance);
}

#[test]
fn sweep_refuses_an_unmet_release_condition() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, DAY, true);
    let publishers = Vec::from_array(&f.env, [Address::generate(&f.env)]);
    let now = f.env.ledger().timestamp();
    f.admin.mock_all_auths().register_condition(
        &f.sender,
        &id,
        &ConditionPredicate::Boolean(true),
        &publishers,
        &1,
        &(now + DAY),
    );
    f.core.mock_all_auths().cancel_stream(&f.sender, &id);
    assert!(f.admin.is_release_gated(&id));
    to_sweep_time(&f, id);
    assert_sweep_refused(&f, id, StreamError::StreamNotSweepable);
}
