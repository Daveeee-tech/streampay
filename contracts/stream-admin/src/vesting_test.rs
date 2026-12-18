#![cfg(test)]

use crate::fixture::Fixture;
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{vec, Address};
use streampay_types::{StreamError, VestingKind, VestingScheduleDescriptor, VestingTemplate};

#[test]
fn test_cliff_linear_vesting_template() {
    let f = Fixture::setup_quiet();
    let recipient = Address::generate(&f.env);

    // 1000 tokens over 100s, 20s cliff with 25% (2500 bps) cliff unlock
    let template = VestingTemplate {
        id: 1,
        version: 1,
        token: f.token.clone(),
        duration: 100,
        cancelable: true,
        min_deposit: 100_000_000,
        max_deposit: 10_000_000_000,
        schedule: VestingScheduleDescriptor {
            kind: VestingKind::CliffLinear,
            cliff_seconds: 20,
            step_count: 0,
            interval_seconds: 0,
            cliff_weight_bps: 2_500,
            tranche_weights: vec![&f.env],
        },
        created_at: 0,
    };

    f.admin
        .approve_vesting_template(&f.governor, &1, &1, &template);

    let stream_id =
        f.admin
            .instantiate_vesting_template(&1, &1, &f.sender, &recipient, &1_000_000_000, &1_000);

    // Before cliff (t = 1019): 0 available
    f.env.ledger().set_timestamp(1_019);
    assert_eq!(f.core.available(&stream_id), 0);

    // At cliff (t = 1020): 250 available
    f.env.ledger().set_timestamp(1_020);
    assert_eq!(f.core.available(&stream_id), 250_000_000);

    // Mid-linear (t = 1060, halfway through remaining 80s): 250 + 375 = 625
    f.env.ledger().set_timestamp(1_060);
    assert_eq!(f.core.available(&stream_id), 625_000_000);

    // At end (t = 1100): full 1000
    f.env.ledger().set_timestamp(1_100);
    assert_eq!(f.core.available(&stream_id), 1_000_000_000);
}

#[test]
fn test_graded_vesting_remainder_absorption() {
    let f = Fixture::setup_quiet();
    let recipient = Address::generate(&f.env);

    // 100_000_001 base units over 3 steps of 10s each ->
    // 33_333_333, 33_333_333, 33_333_335 (last tranche absorbs remainder)
    let template = VestingTemplate {
        id: 2,
        version: 1,
        token: f.token.clone(),
        duration: 30,
        cancelable: true,
        min_deposit: 10_000_000,
        max_deposit: 1_000_000_000,
        schedule: VestingScheduleDescriptor {
            kind: VestingKind::Graded,
            cliff_seconds: 0,
            step_count: 3,
            interval_seconds: 10,
            cliff_weight_bps: 0,
            tranche_weights: vec![&f.env],
        },
        created_at: 0,
    };

    f.admin
        .approve_vesting_template(&f.governor, &2, &1, &template);

    let stream_id =
        f.admin
            .instantiate_vesting_template(&2, &1, &f.sender, &recipient, &100_000_001, &1_000);

    f.env.ledger().set_timestamp(1_010);
    assert_eq!(f.core.available(&stream_id), 33_333_333);

    f.env.ledger().set_timestamp(1_020);
    assert_eq!(f.core.available(&stream_id), 66_666_666);

    f.env.ledger().set_timestamp(1_030);
    assert_eq!(f.core.available(&stream_id), 100_000_001);
}

#[test]
fn test_stepped_tranche_rejects_invalid_weight_sum() {
    let f = Fixture::setup_quiet();
    let bad_template = VestingTemplate {
        id: 3,
        version: 1,
        token: f.token.clone(),
        duration: 30,
        cancelable: true,
        min_deposit: 10,
        max_deposit: 1_000,
        schedule: VestingScheduleDescriptor {
            kind: VestingKind::SteppedTranche,
            cliff_seconds: 0,
            step_count: 0,
            interval_seconds: 10,
            cliff_weight_bps: 0,
            tranche_weights: vec![&f.env, 3_000, 3_000, 3_000], // sums to 9000 != 10000
        },
        created_at: 0,
    };

    let res = f
        .admin
        .try_approve_vesting_template(&f.governor, &3, &1, &bad_template);
    assert_eq!(res, Err(Ok(StreamError::TemplateValidationFailed)));
}
