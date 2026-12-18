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

    token_admin_client.mint(&sender_a, &10_000);
    token_admin_client.mint(&sender_b, &10_000);

    let contract_id = env.register(StreamingPayments, (&governor,));
    let client = StreamingPaymentsClient::new(env, &contract_id);

    // Stream A: 1000 tokens over 100s -> 10/s
    let leg_a = client.create_stream(&sender_a, &recipient_a, &token_id, &1_000, &1_000, &1_100, &true);
    // Stream B: 400 tokens over 100s -> 4/s
    let leg_b = client.create_stream(&sender_b, &recipient_b, &token_id, &400, &1_000, &1_100, &true);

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
    let (client, sender_a, recipient_a, sender_b, recipient_b, _token_id, token_client, leg_a, leg_b) =
        setup_two_streams(&env);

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
    // Net difference = 150 routed to recipient_b (no gross double-transfer).
    env.ledger().set_timestamp(1_025);
    let (net_to_b, net_to_a) = client.settle_swap(&sender_a, &swap_id);
    assert_eq!(net_to_b, 150);
    assert_eq!(net_to_a, 0);
    assert_eq!(token_client.balance(&recipient_b), 150);
    assert_eq!(token_client.balance(&recipient_a), 0);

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
    let (client, sender_a, recipient_a, sender_b, recipient_b, _token_id, token_client, leg_a, leg_b) =
        setup_two_streams(&env);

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

    // recipient_b received the 300 net settlement; leg_b remains active and pays recipient_b at expiry
    assert_eq!(token_client.balance(&recipient_b), 300);
    env.ledger().set_timestamp(1_100);
    let withdrawn_b = client.withdraw_max(&leg_b);
    assert_eq!(withdrawn_b, 400);
    assert_eq!(token_client.balance(&recipient_b), 700);
    let _ = recipient_a;
}

#[test]
fn test_swap_rejects_incompatible_tokens_and_wrong_counterparty() {
    let env = Env::default();
    let (client, sender_a, _recipient_a, sender_b, _recipient_b, _token_id, _token_client, leg_a, leg_b) =
        setup_two_streams(&env);

    let swap_id = client.propose_swap(&sender_a, &leg_a, &leg_b);
    // sender_a cannot accept their own proposal
    let res = client.try_accept_swap(&sender_a, &swap_id);
    assert_eq!(res, Err(Ok(StreamError::SwapNotCounterparty)));

    // Same stream id rejected
    let res_same = client.try_propose_swap(&sender_a, &leg_a, &leg_a);
    assert_eq!(res_same, Err(Ok(StreamError::SwapIncompatibleStreams)));
}
