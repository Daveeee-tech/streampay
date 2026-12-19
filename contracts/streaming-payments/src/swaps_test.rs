#![cfg(test)]

use crate::swaps;
use crate::{StreamingPayments, StreamingPaymentsClient};
use soroban_sdk::testutils::{Address as _, Ledger};
use soroban_sdk::{token, Address, Env};
use streampay_types::{StreamError, SwapStatus};

fn setup_two_streams(
    env: &Env,
) -> (
    StreamingPaymentsClient<'_>,
    Address,
    Address,
    Address,
    Address,
    Address,
    token::Client<'_>,
    u64,
    u64,
) {
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let governor = Address::generate(env);
    let sender_a = Address::generate(env);
    let recipient_a = Address::generate(env);
    let sender_b = Address::generate(env);
    let recipient_b = Address::generate(env);

    let token_admin = Address::generate(env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();
    let token_admin_client = token::StellarAssetClient::new(env, &token_id);
    let token_client = token::Client::new(env, &token_id);

    token_admin_client.mint(&sender_a, &1_000_000_000);
    token_admin_client.mint(&sender_b, &1_000_000_000);

    let contract_id = env.register(StreamingPayments, (&governor,));
    let client = StreamingPaymentsClient::new(env, &contract_id);
    // Senders pre-approve the contract to pull their deposits.
    token_admin_client.approve(&sender_a, &contract_id, &1_000_000_000, &1_000_000u32);
    token_admin_client.approve(&sender_b, &contract_id, &1_000_000_000, &1_000_000u32);

    // Stream A: 100_000_000 base units over 100s (above MIN_STREAM_DEPOSIT)
    let leg_a = client.create_stream(
        &sender_a,
        &recipient_a,
        &token_id,
        &100_000_000,
        &1_000,
        &1_100,
        &true,
    );
    // Stream B: 40_000_000 base units over 100s
    let leg_b = client.create_stream(
        &sender_b,
        &recipient_b,
        &token_id,
        &40_000_000,
        &1_000,
        &1_100,
        &true,
    );

    (
        client,
        sender_a,
        recipient_a,
        sender_b,
        recipient_b,
        token_id,
        token_client,
        leg_a,
        leg_b,
    )
}

#[test]
fn test_swap_two_phase_commit_and_net_settlement() {
    let env = Env::default();
    let (
        client,
        sender_a,
        recipient_a,
        sender_b,
        recipient_b,
        _token_id,
        token_client,
        leg_a,
        leg_b,
    ) = setup_two_streams(&env);

    // Propose by sender_a
    let swap_id = client.propose_swap(&sender_a, &leg_a, &leg_b);
    let swap = client.get_swap(&swap_id).expect("swap should exist");
    assert_eq!(swap.status, SwapStatus::Proposed);
    assert_eq!(client.get_stream_swap_id(&leg_a), Some(swap_id));
    assert_eq!(client.get_stream_swap_id(&leg_b), Some(swap_id));

    // Accept by counterparty (sender_b)
    client.accept_swap(&sender_b, &swap_id);
    let swap = client.get_swap(&swap_id).expect("swap should exist");
    assert_eq!(swap.status, SwapStatus::Active);

    // Advance 25 seconds: leg_a accrues 250, leg_b accrues 100.
    // Net difference = 150. Swapped entitlements are settled once here:
    // recipient_b earns leg_a's 250, recipient_a earns leg_b's 100, and the
    // netted offset (100) is marked consumed on both legs.
    env.ledger().set_timestamp(1_025);
    let (net_to_b, net_to_a) = client.settle_swap(&sender_a, &swap_id);
    assert_eq!(net_to_b, 15_000_000);
    assert_eq!(net_to_a, 0);
    assert_eq!(token_client.balance(&recipient_b), 25_000_000);
    assert_eq!(token_client.balance(&recipient_a), 10_000_000);

    // The offset is not re-withdrawable and a second settle pays nothing.
    assert!(client.try_withdraw_max(&leg_a).is_err());
    assert!(client.try_withdraw_max(&leg_b).is_err());
    assert_eq!(client.settle_swap(&sender_a, &swap_id), (0, 0));
    assert_eq!(token_client.balance(&recipient_b), 25_000_000);
    assert_eq!(token_client.balance(&recipient_a), 10_000_000);

    // Verify conservation invariant holds in-crate
    env.as_contract(&client.address, || {
        let sa = crate::stream::get_stream(&env, leg_a).unwrap();
        let sb = crate::stream::get_stream(&env, leg_b).unwrap();
        swaps::check_pair_conservation(&env, &sa, &sb, 1_025).unwrap();
    });
}

#[test]
fn test_swap_unwinds_cleanly_on_cancel_and_restores_routing() {
    let env = Env::default();
    let (
        client,
        sender_a,
        recipient_a,
        sender_b,
        recipient_b,
        _token_id,
        token_client,
        leg_a,
        leg_b,
    ) = setup_two_streams(&env);

    let swap_id = client.propose_swap(&sender_a, &leg_a, &leg_b);
    client.accept_swap(&sender_b, &swap_id);

    // Advance 50 seconds: leg_a accrues 500, leg_b accrues 200 -> net 300 to recipient_b
    env.ledger().set_timestamp(1_050);
    client.cancel_stream(&sender_a, &leg_a);

    // Swap must be unwound and links cleared
    let swap = client.get_swap(&swap_id).expect("swap should exist");
    assert_eq!(swap.status, SwapStatus::Unwound);
    assert_eq!(client.get_stream_swap_id(&leg_a), None);
    assert_eq!(client.get_stream_swap_id(&leg_b), None);

    // recipient_b received leg_a's 500 swapped entitlement (300 net + 200
    // offset settled once), recipient_a leg_b's 200; leg_b remains active
    // and pays its post-unwind accrual to recipient_b at expiry.
    assert_eq!(token_client.balance(&recipient_b), 50_000_000);
    assert_eq!(token_client.balance(&recipient_a), 20_000_000);
    env.ledger().set_timestamp(1_100);
    let withdrawn_b = client.withdraw_max(&leg_b);
    assert_eq!(withdrawn_b, 20_000_000);
    assert_eq!(token_client.balance(&recipient_b), 70_000_000);
    let _ = recipient_a;
}

#[test]
fn test_swap_rejects_incompatible_tokens_and_wrong_counterparty() {
    let env = Env::default();
    let (
        client,
        sender_a,
        _recipient_a,
        _sender_b,
        _recipient_b,
        _token_id,
        _token_client,
        leg_a,
        leg_b,
    ) = setup_two_streams(&env);

    let swap_id = client.propose_swap(&sender_a, &leg_a, &leg_b);
    // sender_a cannot accept their own proposal
    let res = client.try_accept_swap(&sender_a, &swap_id);
    assert_eq!(res, Err(Ok(StreamError::SwapNotCounterparty)));

    // Same stream id rejected
    let res_same = client.try_propose_swap(&sender_a, &leg_a, &leg_a);
    assert_eq!(res_same, Err(Ok(StreamError::SwapIncompatibleStreams)));
}

#[test]
fn test_swap_early_gross_withdraw_then_cancel_does_not_revert_or_double_pay() {
    let env = Env::default();
    let (
        client,
        sender_a,
        recipient_a,
        sender_b,
        recipient_b,
        _token_id,
        token_client,
        leg_a,
        leg_b,
    ) = setup_two_streams(&env);

    let swap_id = client.propose_swap(&sender_a, &leg_a, &leg_b);
    client.accept_swap(&sender_b, &swap_id);

    // Advance 50s (leg_a 500, leg_b 200), then both recipients withdraw
    // gross at their original rates before any settlement.
    env.ledger().set_timestamp(1_050);
    assert_eq!(client.withdraw_max(&leg_a), 50_000_000);
    assert_eq!(client.withdraw_max(&leg_b), 20_000_000);

    // Cancelling leg_a must not revert on the swap unwind, and settlement
    // must not pay the net difference a second time.
    client.cancel_stream(&sender_a, &leg_a);
    let swap = client.get_swap(&swap_id).expect("swap should exist");
    assert_eq!(swap.status, SwapStatus::Unwound);
    assert_eq!(token_client.balance(&recipient_a), 50_000_000);
    assert_eq!(token_client.balance(&recipient_b), 20_000_000);
    // Sender_a is refunded only the unaccrued remainder of leg_a.
    assert_eq!(token_client.balance(&sender_a), 950_000_000);

    // Surviving leg_b still pays its remaining accrual at expiry.
    env.ledger().set_timestamp(1_100);
    assert_eq!(client.withdraw_max(&leg_b), 20_000_000);
    assert_eq!(token_client.balance(&recipient_b), 40_000_000);
}
