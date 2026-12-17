//! Ownership and sender transfers, refund routing (moved from core `test.rs`, #441).
#![cfg(test)]

use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _};
use soroban_sdk::token::Client as TokenClient;
use soroban_sdk::{Address, Event as _};

use crate::fixture::{Fixture, DEPOSIT};
use soroban_sdk::contracttype;
use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
use soroban_sdk::token::StellarAssetClient;
use soroban_sdk::IntoVal;
use std::format;
use streampay_types::{OwnershipRole, OWNERSHIP_PROPOSAL_TTL_SECONDS};
use streampay_types::{StreamError, StreamStatus};

const DAY: u64 = 24 * 60 * 60;

/// Proposes `new_sender` for `id` as the stream's sender (moved from core
/// `test.rs`).
fn propose_transfer(f: &Fixture, id: u64, new_sender: &Address, nonce: u64, rights: bool) {
    f.admin
        .mock_all_auths()
        .propose_sender_transfer(&f.sender, &id, new_sender, &nonce, &rights);
}

/// Routes the refund claim of `id` to `target` as `caller` (moved from core
/// `test.rs`).
fn route_refund(f: &Fixture, caller: &Address, id: u64, target: &Address) {
    f.core
        .mock_all_auths()
        .set_refund_target(caller, &id, target);
}

/// Fixed-seed xorshift RNG for the deterministic transfer fuzz sequences
/// (moved verbatim from core `test.rs`).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
}

/// Expected proposal state the fuzz harness checks against (moved verbatim
/// from core `test.rs`).
#[derive(Clone)]
struct ExpectedProposal {
    target: Address,
    nonce: u64,
    rights: bool,
    expires_at: u64,
}

/// Mirror of the core contract's `DataKey::SenderStreams` storage key and its
/// TTL constants (core `stream.rs`, #441): the discovery index still lives in
/// the core contract, and a `#[contracttype]` enum encodes a variant by name
/// + payload, so this single-variant enum addresses the same entry. The TTL
/// test reads it through the CORE contract id, not the admin's.
#[contracttype]
enum CoreSenderStreamsKey {
    SenderStreams(Address),
}

const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

fn run_transfer_fuzz(seed: u64, steps: usize) {
    let f = Fixture::setup_quiet();
    let mut rng = Rng(seed | 1);
    let holders: std::vec::Vec<Address> = std::vec![
        f.sender.clone(),
        Address::generate(&f.env),
        Address::generate(&f.env),
        Address::generate(&f.env),
    ];
    let streams: std::vec::Vec<u64> = std::vec![
        f.create_stream(DEPOSIT, DAY, 200 * DAY, false),
        f.create_stream(DEPOSIT, DAY, 200 * DAY, false),
    ];
    // Expected state per stream, derived from the model and never from storage:
    // who holds the role, how many hops the log should carry, where the refund
    // claim sits, and which proposal occupies the slot.
    let mut sender_of = std::vec![f.sender.clone(), f.sender.clone()];
    let mut hops = std::vec![0u32; streams.len()];
    let mut claim_of = std::vec![f.sender.clone(), f.sender.clone()];
    let mut pending: std::vec::Vec<Option<ExpectedProposal>> = std::vec![None; streams.len()];
    let mut nonce = 0u64;

    for step in 0..steps {
        let ctx = format!("seed {seed:#x} step {step}");
        nonce += 1;
        let si = rng.below(streams.len() as u64) as usize;
        let id = streams[si];
        let now = f.env.ledger().timestamp();
        let client = f.admin.mock_all_auths();

        match rng.below(5) {
            // Propose a hop: refused on an invalid target or a live slot, and
            // otherwise stored with a fresh window.
            0 => {
                let target = holders[rng.below(holders.len() as u64) as usize].clone();
                let rights = rng.below(2) == 1;
                let current = sender_of[si].clone();
                let live = pending[si].as_ref().is_some_and(|p| now < p.expires_at);
                if target == current || target == f.recipient {
                    let err = client
                        .try_propose_sender_transfer(&current, &id, &target, &nonce, &rights)
                        .unwrap_err()
                        .unwrap();
                    assert_eq!(
                        err,
                        StreamError::InvalidTransferTarget,
                        "{ctx}: a role collapse is refused"
                    );
                } else if live {
                    let err = client
                        .try_propose_sender_transfer(&current, &id, &target, &nonce, &rights)
                        .unwrap_err()
                        .unwrap();
                    assert_eq!(
                        err,
                        StreamError::SenderTransferPending,
                        "{ctx}: a live proposal must not be replaced"
                    );
                } else {
                    client.propose_sender_transfer(&current, &id, &target, &nonce, &rights);
                    pending[si] = Some(ExpectedProposal {
                        target,
                        nonce,
                        rights,
                        expires_at: now + OWNERSHIP_PROPOSAL_TTL_SECONDS,
                    });
                }
            }
            // Consent with exactly the stored nonce.
            1 => {
                let Some(proposal) = pending[si].clone() else {
                    let err = client
                        .try_accept_sender_transfer(&f.recipient, &id, &nonce)
                        .unwrap_err()
                        .unwrap();
                    assert_eq!(
                        err,
                        StreamError::SenderTransferNotFound,
                        "{ctx}: consenting to nothing"
                    );
                    continue;
                };
                if now >= proposal.expires_at {
                    let err = client
                        .try_accept_sender_transfer(&f.recipient, &id, &proposal.nonce)
                        .unwrap_err()
                        .unwrap();
                    assert_eq!(
                        err,
                        StreamError::SenderTransferExpired,
                        "{ctx}: an elapsed window never executes"
                    );
                    continue;
                }
                client.accept_sender_transfer(&f.recipient, &id, &proposal.nonce);
                sender_of[si] = proposal.target.clone();
                hops[si] += 1;
                if proposal.rights {
                    claim_of[si] = proposal.target;
                }
                pending[si] = None;
            }
            // Consent with a nonce that is not the stored one. The mismatch
            // outranks the elapsed window: consent has to name a proposal.
            2 => {
                let stale = nonce + 1_000;
                let err = client
                    .try_accept_sender_transfer(&f.recipient, &id, &stale)
                    .unwrap_err()
                    .unwrap();
                match pending[si].clone() {
                    None => assert_eq!(
                        err,
                        StreamError::SenderTransferNotFound,
                        "{ctx}: nothing to consent to"
                    ),
                    Some(_) => assert_eq!(
                        err,
                        StreamError::SenderTransferNonceMismatch,
                        "{ctx}: a stale nonce cannot execute the stored proposal"
                    ),
                }
            }
            // Reclaim the slot. Permissionless, but only once the window ends.
            3 => match pending[si].clone() {
                None => {
                    let err = client.try_expire_sender_transfer(&id).unwrap_err().unwrap();
                    assert_eq!(
                        err,
                        StreamError::SenderTransferNotFound,
                        "{ctx}: an empty slot cannot be reclaimed"
                    );
                }
                Some(proposal) if now < proposal.expires_at => {
                    let err = client.try_expire_sender_transfer(&id).unwrap_err().unwrap();
                    assert_eq!(
                        err,
                        StreamError::SenderTransferNotExpired,
                        "{ctx}: a live proposal is still the recipient's option"
                    );
                }
                Some(proposal) => {
                    assert_eq!(
                        client.expire_sender_transfer(&id),
                        proposal.nonce,
                        "{ctx}: the reclaim reports the proposal it removed"
                    );
                    pending[si] = None;
                }
            },
            // Age the clock, half a window or a whole one.
            _ => {
                let half = OWNERSHIP_PROPOSAL_TTL_SECONDS / 2;
                f.advance_time(if rng.below(2) == 0 { half } else { half * 2 });
            }
        }

        // Consistency after every step: the proposal slot, the role, the log,
        // the claim, the escrow and the discovery indexes all agree with the
        // model — for every stream, not just the one this step touched.
        for (model_index, id) in streams.iter().enumerate() {
            match pending[model_index].clone() {
                Some(proposal) => {
                    let stored = f.admin.pending_sender_transfer(id).unwrap();
                    assert_eq!(stored.stream_id, *id, "{ctx}: proposal names the stream");
                    assert_eq!(stored.new_sender, proposal.target, "{ctx}: proposal target");
                    assert_eq!(stored.nonce, proposal.nonce, "{ctx}: proposal nonce");
                    assert_eq!(
                        stored.transfer_refund_rights, proposal.rights,
                        "{ctx}: proposal refund flag"
                    );
                    assert_eq!(
                        stored.expires_at, proposal.expires_at,
                        "{ctx}: proposal window"
                    );
                    assert_eq!(
                        stored.sender_from, sender_of[model_index],
                        "{ctx}: the proposer is the sender of record"
                    );
                }
                None => assert!(
                    f.admin.pending_sender_transfer(id).is_none(),
                    "{ctx}: the slot must be empty"
                ),
            }

            let stream = f.core.get_stream(id);
            assert_eq!(stream.sender, sender_of[model_index], "{ctx}: role");
            let history = f.core.sender_history(id);
            assert_eq!(
                history.sender_at_creation, f.sender,
                "{ctx}: creation attribution is immutable"
            );
            assert_eq!(
                history.transfers.len(),
                hops[model_index],
                "{ctx}: log length"
            );
            assert_eq!(
                f.core.refund_target(id),
                claim_of[model_index],
                "{ctx}: claim"
            );

            // A hop moves roles, never funds.
            assert_eq!(stream.withdrawn, 0, "{ctx}: nothing was withdrawn");
            assert_eq!(
                TokenClient::new(&f.env, &f.token).balance(&f.core_id),
                DEPOSIT * streams.len() as i128,
                "{ctx}: the escrow is untouched by hops"
            );
        }

        // The advisory index of every candidate holder is exactly the set of
        // streams that model says they pay.
        for holder in holders.iter() {
            let listed = f.core.sender_streams(holder, &0, &50);
            let mut actual: std::vec::Vec<u64> = (0..listed.len())
                .map(|index| listed.get(index).unwrap())
                .collect();
            let mut expected: std::vec::Vec<u64> = streams
                .iter()
                .enumerate()
                .filter(|(index, _)| sender_of[*index] == *holder)
                .map(|(_, id)| *id)
                .collect();
            actual.sort_unstable();
            expected.sort_unstable();
            assert_eq!(actual, expected, "{ctx}: index of {holder:?}");
        }
    }
}

fn run_routing_fuzz(seed: u64, steps: usize) {
    let f = Fixture::setup_quiet();
    let mut rng = Rng(seed | 1);
    let holders: std::vec::Vec<Address> = std::vec![
        f.sender.clone(),
        Address::generate(&f.env),
        Address::generate(&f.env),
        Address::generate(&f.env),
    ];
    let streams: std::vec::Vec<u64> = std::vec![
        f.create_stream(DEPOSIT, DAY, 200 * DAY, false),
        f.create_stream(DEPOSIT, DAY, 200 * DAY, false),
    ];
    // The model, kept independent of contract storage: who holds the role, who
    // holds the refund claim, how much the contract still escrows per stream,
    // and every leg it has ever paid out.
    let mut role_of = std::vec![f.sender.clone(), f.sender.clone()];
    let mut claim_of = std::vec![f.sender.clone(), f.sender.clone()];
    let mut escrow = std::vec![DEPOSIT, DEPOSIT];
    let mut refunded = std::vec![0i128, 0i128];
    let mut live = std::vec![true, true];
    let mut paid_recipient = 0i128;
    let mut paid_claimants: std::vec::Vec<(Address, i128)> = std::vec::Vec::new();
    let mut nonce = 0u64;

    for step in 0..steps {
        let ctx = format!("seed {seed:#x} step {step}");
        nonce += 1;
        let si = rng.below(streams.len() as u64) as usize;
        let id = streams[si];
        let client = f.admin.mock_all_auths();
        let core = f.core.mock_all_auths();

        match rng.below(6) {
            // Re-route as the role holder. A no-op target and a terminal stream
            // are both refused; anything else pins the claim.
            0 => {
                let target = holders[rng.below(holders.len() as u64) as usize].clone();
                let current = role_of[si].clone();
                if !live[si] {
                    assert_eq!(
                        core.try_set_refund_target(&current, &id, &target)
                            .unwrap_err()
                            .unwrap(),
                        StreamError::StreamNotActive,
                        "{ctx}: a finished stream has nothing to route"
                    );
                } else if target == claim_of[si] {
                    assert_eq!(
                        core.try_set_refund_target(&current, &id, &target)
                            .unwrap_err()
                            .unwrap(),
                        StreamError::RefundTargetUnchanged,
                        "{ctx}: restating the live claim changes nothing"
                    );
                } else {
                    core.set_refund_target(&current, &id, &target);
                    claim_of[si] = target;
                }
            }
            // Re-route as someone who does not hold the role. Any address that
            // is not the sender is refused — including the current claim holder.
            1 => {
                let stranger = holders
                    .iter()
                    .find(|holder| **holder != role_of[si] && **holder != f.recipient)
                    .cloned()
                    .unwrap_or_else(|| Address::generate(&f.env));
                let target = holders[rng.below(holders.len() as u64) as usize].clone();
                let err = f
                    .core
                    .mock_all_auths()
                    .try_set_refund_target(&stranger, &id, &target)
                    .unwrap_err()
                    .unwrap();
                if live[si] {
                    assert_eq!(err, StreamError::RefundTargetNotSender, "{ctx}: role only");
                } else {
                    assert_eq!(
                        err,
                        StreamError::StreamNotActive,
                        "{ctx}: the status check outranks the role check"
                    );
                }
                assert_eq!(
                    f.core.refund_target(&id),
                    claim_of[si],
                    "{ctx}: a refused routing changed nothing"
                );
            }
            // Consent a hop, with or without the claim.
            2 => {
                let target = holders[rng.below(holders.len() as u64) as usize].clone();
                let rights = rng.below(2) == 1;
                let current = role_of[si].clone();
                if !live[si] {
                    assert_eq!(
                        client
                            .try_propose_sender_transfer(&current, &id, &target, &nonce, &rights)
                            .unwrap_err()
                            .unwrap(),
                        StreamError::StreamNotActive,
                        "{ctx}: a finished stream cannot hop"
                    );
                } else if target == current || target == f.recipient {
                    assert_eq!(
                        client
                            .try_propose_sender_transfer(&current, &id, &target, &nonce, &rights)
                            .unwrap_err()
                            .unwrap(),
                        StreamError::InvalidTransferTarget,
                        "{ctx}: a role collapse is refused"
                    );
                } else {
                    client.propose_sender_transfer(&current, &id, &target, &nonce, &rights);
                    client.accept_sender_transfer(&f.recipient, &id, &nonce);
                    role_of[si] = target.clone();
                    if rights {
                        claim_of[si] = target;
                    }
                }
            }
            // Claim accrued funds. The destination of a refund has no say here.
            3 => {
                let available = f.core.available(&id);
                if !live[si] {
                    assert_eq!(
                        f.core
                            .mock_all_auths()
                            .try_withdraw_max(&id)
                            .unwrap_err()
                            .unwrap(),
                        StreamError::StreamNotActive,
                        "{ctx}: a finished stream pays nothing"
                    );
                } else if available == 0 {
                    assert_eq!(
                        f.core
                            .mock_all_auths()
                            .try_withdraw_max(&id)
                            .unwrap_err()
                            .unwrap(),
                        StreamError::NothingToWithdraw,
                        "{ctx}: nothing has accrued yet"
                    );
                } else {
                    assert_eq!(f.core.mock_all_auths().withdraw_max(&id), available);
                    escrow[si] -= available;
                    paid_recipient += available;
                    // Claiming everything left turns the stream Depleted, and a
                    // depleted stream has no remainder to route or cancel.
                    live[si] = f.core.get_stream(&id).status == StreamStatus::Active;
                }
            }
            // Cancel as the role holder: the remainder pays the claim of record.
            4 => {
                let current = role_of[si].clone();
                if !live[si] {
                    assert_eq!(
                        f.core
                            .mock_all_auths()
                            .try_cancel_stream(&current, &id)
                            .unwrap_err()
                            .unwrap(),
                        StreamError::StreamNotActive,
                        "{ctx}: cancelling twice is refused"
                    );
                } else {
                    let accrued = f.core.available(&id);
                    let claim = claim_of[si].clone();
                    let remainder = escrow[si] - accrued;
                    f.core.mock_all_auths().cancel_stream(&current, &id);
                    paid_recipient += accrued;
                    escrow[si] = 0;
                    refunded[si] += remainder;
                    paid_claimants.push((claim.clone(), remainder));
                    live[si] = false;
                }
            }
            // Age the clock.
            _ => {
                f.advance_time(rng.below(30 * DAY) + 1);
            }
        }

        for (model_index, id) in streams.iter().enumerate() {
            let stream = f.core.get_stream(id);
            assert_eq!(
                f.core.refund_target(id),
                claim_of[model_index],
                "{ctx}: claim of record"
            );
            assert_eq!(stream.sender, role_of[model_index], "{ctx}: role");
            assert_eq!(
                stream.deposit, DEPOSIT,
                "{ctx}: routing never funds or drains a stream"
            );
            // `withdrawn` counts only what left toward the recipient, so the
            // record's remainder is what the contract still holds plus whatever
            // it has already paid the claim.
            assert_eq!(
                stream.deposit - stream.withdrawn,
                escrow[model_index] + refunded[model_index],
                "{ctx}: ledger vs escrow"
            );
        }

        // Conservation, per address rather than in aggregate: the contract
        // holds exactly the escrow the model expects, the recipient is owed
        // exactly the accrued legs, and every refund went to its claim and
        // nowhere else.
        let token = TokenClient::new(&f.env, &f.token);
        // What the model says the contract owes `holder` in refunds.
        let owed_to = |holder: &Address| -> i128 {
            paid_claimants
                .iter()
                .filter(|(to, _)| to == holder)
                .map(|(_, amount)| *amount)
                .sum()
        };
        assert_eq!(
            token.balance(&f.core_id),
            escrow.iter().sum::<i128>(),
            "{ctx}: escrow"
        );
        assert_eq!(
            token.balance(&f.recipient),
            paid_recipient,
            "{ctx}: recipient"
        );
        for holder in holders.iter() {
            assert_eq!(
                token.balance(holder),
                owed_to(holder),
                "{ctx}: refunds to {holder:?}"
            );
        }
    }
}

#[test]
fn recipient_transfer_mid_accrual_redirects_claims_and_keeps_indexes_consistent() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
    f.advance_time(3 * DAY); // 2 of 10 days elapsed
    let available = DEPOSIT / 5;

    let new_recipient = Address::generate(&f.env);
    let now = f.env.ledger().timestamp();
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.recipient, &id, &new_recipient);

    let pending = f.admin.pending_ownership_transfer(&id).unwrap();
    assert_eq!(pending.stream_id, id);
    assert_eq!(pending.proposed_by, f.recipient);
    assert_eq!(pending.new_owner, new_recipient);
    assert_eq!(pending.role, OwnershipRole::Recipient);
    assert_eq!(pending.expires_at, now + OWNERSHIP_PROPOSAL_TTL_SECONDS);

    // A proposal alone changes nothing: the old recipient still owns claims
    // and the stream's accounting is untouched.
    let before = f.core.get_stream(&id);
    assert_eq!(before.recipient, f.recipient);
    assert_eq!(f.core.available(&id), available);

    f.admin
        .mock_all_auths()
        .accept_ownership_transfer(&new_recipient, &id);
    let after = f.core.get_stream(&id);
    assert_eq!(after.recipient, new_recipient);
    assert_eq!(after.sender, f.sender);
    assert_eq!(after.deposit, before.deposit);
    assert_eq!(after.withdrawn, before.withdrawn);
    assert_eq!(after.start_time, before.start_time);
    assert_eq!(after.end_time, before.end_time);
    assert_eq!(after.use_oracle, before.use_oracle);
    assert_eq!(f.core.available(&id), available);
    assert!(f.admin.pending_ownership_transfer(&id).is_none());

    // The old recipient's signature no longer satisfies the contract's
    // required auth; the new recipient can claim the full accrued balance.
    f.env.mock_auths(&[MockAuth {
        address: &f.recipient,
        invoke: &MockAuthInvoke {
            contract: &f.core_id,
            fn_name: "withdraw",
            args: (id, available).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    // No `mock_all_auths()` here: the explicit `MockAuth` above (old
    // recipient only) must govern, so the withdraw fails for the new
    // recipient's missing authorization — exactly as on main (#441).
    assert!(f.core.try_withdraw(&id, &available).is_err());
    f.env.mock_all_auths();

    f.core.mock_all_auths().withdraw(&id, &available);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.recipient), 0);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&new_recipient),
        available
    );

    // Append-only indexes: the old recipient keeps its historical id and the
    // new recipient is appended on acceptance. Readers must consult
    // `get_stream` to learn the current role holder.
    assert_eq!(
        f.core.recipient_streams(&f.recipient, &0, &10),
        soroban_sdk::Vec::from_slice(&f.env, &[id]),
    );
    assert_eq!(
        f.core.recipient_streams(&new_recipient, &0, &10),
        soroban_sdk::Vec::from_slice(&f.env, &[id]),
    );
    assert_eq!(
        f.core.sender_streams(&f.sender, &0, &10),
        soroban_sdk::Vec::from_slice(&f.env, &[id]),
    );
}

#[test]
fn sender_transfer_mid_stream_moves_payer_rights_without_touching_accounting() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(3 * DAY); // 2 of 10 days elapsed
    let new_payer = f.fund_payer();

    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &new_payer);
    f.admin
        .mock_all_auths()
        .accept_ownership_transfer(&new_payer, &id);

    let s = f.core.get_stream(&id);
    assert_eq!(s.sender, new_payer);
    assert_eq!(s.recipient, f.recipient);
    assert_eq!(s.deposit, DEPOSIT);
    assert_eq!(s.withdrawn, 0);
    assert_eq!(f.core.available(&id), DEPOSIT / 5);

    // The new payer can top up, and the deposit grows pro-rata as usual.
    let top_up = DEPOSIT / 2;
    f.core.mock_all_auths().top_up(&id, &top_up);
    let new_deposit = DEPOSIT + top_up;
    assert_eq!(f.core.get_stream(&id).deposit, new_deposit);
    assert_eq!(f.core.available(&id), new_deposit * 2 / 10);

    // The old payer is no longer an authorized canceller.
    let err = f
        .core
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);

    // The new payer cancels: accrued goes to the recipient, the unaccrued
    // remainder is refunded to the new payer, and the contract drains exactly.
    let streamed = new_deposit * 2 / 10;
    f.core.mock_all_auths().cancel_stream(&new_payer, &id);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        streamed
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&new_payer),
        DEPOSIT - top_up + (new_deposit - streamed)
    );
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.core_id), 0);
    // The previous payer's funds are untouched by the handoff.
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT
    );

    // Both payers' append-only indexes contain the stream id.
    assert_eq!(
        f.core.sender_streams(&f.sender, &0, &10),
        soroban_sdk::Vec::from_slice(&f.env, &[id]),
    );
    assert_eq!(
        f.core.sender_streams(&new_payer, &0, &10),
        soroban_sdk::Vec::from_slice(&f.env, &[id]),
    );
}

#[test]
fn propose_then_cancel_clears_pending_proposal_and_allows_reproposal() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let first = Address::generate(&f.env);
    let second = Address::generate(&f.env);

    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &first);
    assert!(f.admin.pending_ownership_transfer(&id).is_some());

    f.admin
        .mock_all_auths()
        .cancel_ownership_transfer(&f.sender, &id);
    assert!(f.admin.pending_ownership_transfer(&id).is_none());

    let err = f
        .admin
        .mock_all_auths()
        .try_accept_ownership_transfer(&first, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NoPendingOwnership);
    assert_eq!(f.core.get_stream(&id).sender, f.sender);

    // A cancelled proposal does not poison the stream: a fresh target works.
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &second);
    f.admin
        .mock_all_auths()
        .accept_ownership_transfer(&second, &id);
    assert_eq!(f.core.get_stream(&id).sender, second);
}

#[test]
fn expired_proposal_cannot_be_accepted() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let target = Address::generate(&f.env);

    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &target);
    // The acceptance window is half-open: at exactly `expires_at` it is stale.
    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS);

    let err = f
        .admin
        .mock_all_auths()
        .try_accept_ownership_transfer(&target, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::OwnershipProposalExpired);
    // A failed call rolls back its writes, so the stale proposal remains
    // stored (and harmless) until propose replaces it or cancel removes it.
    assert!(f.admin.pending_ownership_transfer(&id).is_some());
    assert_eq!(f.core.get_stream(&id).sender, f.sender);
}

#[test]
fn expired_proposal_may_be_replaced_or_cancelled() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let stale = Address::generate(&f.env);
    let fresh = Address::generate(&f.env);

    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &stale);
    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS + 1);

    // Stale proposals are cleared lazily by propose: no "pending" error.
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &fresh);
    assert_eq!(
        f.admin.pending_ownership_transfer(&id).unwrap().new_owner,
        fresh
    );

    // An expired proposal can also still be cancelled explicitly.
    f.admin
        .mock_all_auths()
        .cancel_ownership_transfer(&f.sender, &id);
    assert!(f.admin.pending_ownership_transfer(&id).is_none());
}

#[test]
fn second_proposal_while_one_is_pending_reverts() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let first = Address::generate(&f.env);
    let second = Address::generate(&f.env);

    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &first);

    let err = f
        .admin
        .mock_all_auths()
        .try_propose_ownership_transfer(&f.sender, &id, &second)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::OwnershipProposalPending);

    // The single proposal slot is per stream, not per role: the recipient
    // cannot overwrite the sender's pending proposal either.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_ownership_transfer(&f.recipient, &id, &second)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::OwnershipProposalPending);

    assert_eq!(
        f.admin.pending_ownership_transfer(&id).unwrap().new_owner,
        first
    );
}

#[test]
fn only_current_role_holders_can_propose() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_ownership_transfer(&Address::generate(&f.env), &id, &Address::generate(&f.env))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);
    assert!(f.admin.pending_ownership_transfer(&id).is_none());
}

#[test]
fn only_named_target_can_accept() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let target = Address::generate(&f.env);

    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &target);
    let err = f
        .admin
        .mock_all_auths()
        .try_accept_ownership_transfer(&Address::generate(&f.env), &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);
    // A failed acceptance leaves the proposal intact.
    assert!(f.admin.pending_ownership_transfer(&id).is_some());

    f.admin
        .mock_all_auths()
        .accept_ownership_transfer(&target, &id);
    assert_eq!(f.core.get_stream(&id).sender, target);
}

#[test]
fn only_proposer_can_cancel_proposal() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
    let target = Address::generate(&f.env);

    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &target);

    // Neither the counterparty nor the named target may cancel.
    for caller in [&f.recipient, &target] {
        let err = f
            .admin
            .mock_all_auths()
            .try_cancel_ownership_transfer(caller, &id)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, StreamError::NotAuthorized);
    }
    assert!(f.admin.pending_ownership_transfer(&id).is_some());

    f.admin
        .mock_all_auths()
        .cancel_ownership_transfer(&f.sender, &id);
    assert!(f.admin.pending_ownership_transfer(&id).is_none());
}

#[test]
fn cannot_propose_transfer_to_current_holder() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    let err = f
        .admin
        .mock_all_auths()
        .try_propose_ownership_transfer(&f.sender, &id, &f.sender)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InvalidTransferTarget);

    let err = f
        .admin
        .mock_all_auths()
        .try_propose_ownership_transfer(&f.recipient, &id, &f.recipient)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InvalidTransferTarget);
    assert!(f.admin.pending_ownership_transfer(&id).is_none());
}

#[test]
fn ownership_cannot_be_proposed_on_terminal_streams() {
    let f = Fixture::setup();
    let target = Address::generate(&f.env);

    let cancelled = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.core.mock_all_auths().cancel_stream(&f.sender, &cancelled);
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_ownership_transfer(&f.sender, &cancelled, &target)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);

    let depleted = f.create_stream(DEPOSIT, 0, 2 * DAY, false);
    f.advance_time(3 * DAY);
    f.core.mock_all_auths().withdraw(&depleted, &DEPOSIT);
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_ownership_transfer(&f.recipient, &depleted, &target)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
}

#[test]
fn accepting_after_stream_terminates_reverts_and_clears_proposal() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
    let target = Address::generate(&f.env);

    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.recipient, &id, &target);
    f.core.mock_all_auths().cancel_stream(&f.sender, &id);

    let err = f
        .admin
        .mock_all_auths()
        .try_accept_ownership_transfer(&target, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
    // Reverting rolls back the lazy cleanup: the proposal stays stored, but
    // it can never move a terminal stream's role.
    assert!(f.admin.pending_ownership_transfer(&id).is_some());
    assert_eq!(f.core.get_stream(&id).recipient, f.recipient);
}

#[test]
fn pending_view_on_unknown_stream_is_none_and_never_touches_ttl() {
    // `extend_ttl` fails on a key that was never written, so the read path must
    // check existence first. An unknown id must simply return `None`.
    let f = Fixture::setup();
    assert!(f.admin.pending_ownership_transfer(&999).is_none());

    let target = Address::generate(&f.env);
    let err = f
        .admin
        .mock_all_auths()
        .try_accept_ownership_transfer(&target, &999)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NoPendingOwnership);
}

#[test]
fn ownership_events_are_emitted_with_expected_payloads() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let now = f.env.ledger().timestamp();
    // Drain StreamCreated so each assertion covers one transfer event.
    let _ = f.env.events().all();

    let target = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &target);
    let proposed = crate::events::OwnershipProposed {
        stream_id: id,
        current_owner: f.sender.clone(),
        new_owner: target.clone(),
        role: OwnershipRole::Sender,
        expires_at: now + OWNERSHIP_PROPOSAL_TTL_SECONDS,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.admin_id),
        [proposed.to_xdr(&f.env, &f.admin_id)],
    );

    f.admin
        .mock_all_auths()
        .accept_ownership_transfer(&target, &id);
    let accepted = crate::events::OwnershipAccepted {
        stream_id: id,
        previous_owner: f.sender.clone(),
        new_owner: target.clone(),
        role: OwnershipRole::Sender,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.admin_id),
        [accepted.to_xdr(&f.env, &f.admin_id)],
    );
}

#[test]
fn recipient_consent_moves_the_sender_role_and_leaves_the_money_alone() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let before = f.core.get_stream(&id);
    let new_sender = Address::generate(&f.env);

    propose_transfer(&f, id, &new_sender, 7, false);
    assert_eq!(
        f.core.get_stream(&id).sender,
        f.sender,
        "the role has not moved until the recipient consents"
    );

    f.advance_time(2 * DAY);
    let available_before = f.core.available(&id);
    let escrow_before = TokenClient::new(&f.env, &f.token).balance(&f.core_id);
    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &7);

    let after = f.core.get_stream(&id);
    assert_eq!(after.sender, new_sender);
    // Only the role address moved: window, token, deposit and withdrawals — and
    // therefore the accrual curve — are untouched.
    assert_eq!(after.recipient, before.recipient);
    assert_eq!(after.token, before.token);
    assert_eq!(after.deposit, before.deposit);
    assert_eq!(after.withdrawn, before.withdrawn);
    assert_eq!(after.start_time, before.start_time);
    assert_eq!(after.end_time, before.end_time);
    assert_eq!(after.status, before.status);
    assert_eq!(
        f.core.available(&id),
        available_before,
        "accrual does not depend on who pays"
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.core_id),
        escrow_before,
        "a role change moves no tokens"
    );
    assert!(f.admin.pending_sender_transfer(&id).is_none());
}

#[test]
fn only_the_recipient_can_execute_a_sender_transfer() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let new_sender = Address::generate(&f.env);
    propose_transfer(&f, id, &new_sender, 1, false);

    // The incoming sender consents to nothing; the outgoing sender already
    // agreed by proposing; a stranger is irrelevant.
    for caller in [
        new_sender.clone(),
        f.sender.clone(),
        Address::generate(&f.env),
    ] {
        let err = f
            .admin
            .mock_all_auths()
            .try_accept_sender_transfer(&caller, &id, &1)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, StreamError::SenderTransferNotConsenter);
    }
    assert_eq!(f.core.get_stream(&id).sender, f.sender);
    // The proposal survives a refused consent, so the recipient can still act.
    assert_eq!(f.admin.pending_sender_transfer(&id).unwrap().nonce, 1);
}

#[test]
fn the_nonce_a_consent_presents_must_be_the_proposals() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let new_sender = Address::generate(&f.env);
    propose_transfer(&f, id, &new_sender, 41, false);

    for wrong in [40u64, 42, u64::MAX] {
        let err = f
            .admin
            .mock_all_auths()
            .try_accept_sender_transfer(&f.recipient, &id, &wrong)
            .unwrap_err()
            .unwrap();
        assert_eq!(
            err,
            StreamError::SenderTransferNonceMismatch,
            "nonce {wrong}"
        );
    }
    assert_eq!(f.core.get_stream(&id).sender, f.sender);

    // A replaced proposal carries its own nonce, never the previous one: the
    // stale nonce cannot execute whatever is stored now.
    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS);
    propose_transfer(&f, id, &new_sender, 42, false);
    let err = f
        .admin
        .mock_all_auths()
        .try_accept_sender_transfer(&f.recipient, &id, &41)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderTransferNonceMismatch);

    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &42);
    assert_eq!(f.core.get_stream(&id).sender, new_sender);
}

#[test]
fn an_expired_transfer_cannot_be_accepted_and_is_cleanly_reclaimable() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let new_sender = Address::generate(&f.env);
    propose_transfer(&f, id, &new_sender, 5, false);

    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS);
    let err = f
        .admin
        .mock_all_auths()
        .try_accept_sender_transfer(&f.recipient, &id, &5)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderTransferExpired);
    assert_eq!(f.core.get_stream(&id).sender, f.sender);

    // Reclaiming is permissionless and reports which proposal it removed.
    assert_eq!(f.admin.mock_all_auths().expire_sender_transfer(&id), 5);
    assert!(f.admin.pending_sender_transfer(&id).is_none());
    let err = f
        .admin
        .mock_all_auths()
        .try_expire_sender_transfer(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderTransferNotFound);

    // A live proposal is not reclaimable — the window is what ends it.
    propose_transfer(&f, id, &new_sender, 6, false);
    let err = f
        .admin
        .mock_all_auths()
        .try_expire_sender_transfer(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderTransferNotExpired);
    assert_eq!(f.admin.pending_sender_transfer(&id).unwrap().nonce, 6);
}

#[test]
fn proposing_again_is_refused_while_a_proposal_is_live_and_allowed_afterwards() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let first = Address::generate(&f.env);
    let second = Address::generate(&f.env);

    propose_transfer(&f, id, &first, 1, false);
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_sender_transfer(&f.sender, &id, &second, &2, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderTransferPending);

    // The window ending frees the slot without any cleanup call.
    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS);
    propose_transfer(&f, id, &second, 2, false);
    let pending = f.admin.pending_sender_transfer(&id).unwrap();
    assert_eq!(pending.new_sender, second);
    assert_eq!(pending.nonce, 2);
}

#[test]
fn proposal_targets_and_proposers_are_validated() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let stranger = Address::generate(&f.env);

    // Only the current sender proposes their own role away.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_sender_transfer(&stranger, &id, &Address::generate(&f.env), &1, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);

    // Handing the role to the current sender (a no-op) or to the recipient
    // (both roles on one address) is refused.
    for target in [f.sender.clone(), f.recipient.clone()] {
        let err = f
            .admin
            .mock_all_auths()
            .try_propose_sender_transfer(&f.sender, &id, &target, &1, &false)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, StreamError::InvalidTransferTarget);
    }

    // Unknown stream.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_sender_transfer(&f.sender, &999, &stranger, &1, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotFound);

    // ...and a stream that is no longer active.
    let ended = f.create_stream(DEPOSIT, 0, DAY, true);
    f.advance_time(2 * DAY);
    assert_eq!(f.core.mock_all_auths().withdraw_max(&ended), DEPOSIT);
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_sender_transfer(&f.sender, &ended, &stranger, &1, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
    let err = f
        .admin
        .mock_all_auths()
        .try_accept_sender_transfer(&f.recipient, &999, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderTransferNotFound);
    let err = f
        .admin
        .mock_all_auths()
        .try_expire_sender_transfer(&999)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderTransferNotFound);
}

#[test]
fn a_sender_transfer_repoints_both_discovery_indexes() {
    let f = Fixture::setup();
    let kept = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let new_sender = Address::generate(&f.env);

    assert_eq!(
        f.core.sender_streams(&f.sender, &0, &50),
        soroban_sdk::Vec::from_slice(&f.env, &[kept, id]),
    );
    propose_transfer(&f, id, &new_sender, 1, false);
    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &1);

    // The old sender's listing stops offering the stream they no longer control
    // and keeps the rest in creation order; the new sender's listing starts.
    assert_eq!(
        f.core.sender_streams(&f.sender, &0, &50),
        soroban_sdk::Vec::from_slice(&f.env, &[kept]),
    );
    assert_eq!(
        f.core.sender_streams(&new_sender, &0, &50),
        soroban_sdk::Vec::from_slice(&f.env, &[id]),
    );
    // The recipient's index is a discovery index of *their* streams; a payer
    // change must not disturb it.
    assert_eq!(
        f.core.recipient_streams(&f.recipient, &0, &50),
        soroban_sdk::Vec::from_slice(&f.env, &[kept, id]),
    );
    // Paging agrees with the full page on both sides of the hop.
    assert_eq!(
        f.core.sender_streams(&f.sender, &0, &1),
        soroban_sdk::Vec::from_slice(&f.env, &[kept]),
    );
    assert!(f.core.sender_streams(&f.sender, &1, &1).is_empty());
    assert_eq!(
        f.core.sender_streams(&new_sender, &0, &1),
        soroban_sdk::Vec::from_slice(&f.env, &[id]),
    );
    assert!(f.core.sender_streams(&new_sender, &1, &1).is_empty());
}

#[test]
fn a_sender_transfer_extends_the_ttl_of_both_index_pages() {
    use soroban_sdk::testutils::storage::Persistent as _;

    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let new_sender = Address::generate(&f.env);
    propose_transfer(&f, id, &new_sender, 1, false);

    let ttl = |addr: &Address| {
        let key = CoreSenderStreamsKey::SenderStreams(addr.clone());
        f.env
            .as_contract(&f.core_id, || f.env.storage().persistent().get_ttl(&key))
    };
    // Push the page below the extension threshold — past the horizon the
    // creation write bought it — so a transfer that touches it has to extend
    // rather than rest on that older write.
    f.env
        .ledger()
        .with_mut(|li| li.sequence_number += TTL_EXTEND_LEDGERS - TTL_THRESHOLD_LEDGERS + 1);
    assert!(
        ttl(&f.sender) < TTL_THRESHOLD_LEDGERS,
        "the setup must leave the page near expiry"
    );

    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &1);

    // Both the pruned page and the appended page are extended to the same
    // horizon, so neither side of the hop goes cold on discovery.
    assert_eq!(ttl(&f.sender), TTL_EXTEND_LEDGERS);
    assert_eq!(ttl(&new_sender), TTL_EXTEND_LEDGERS);
}

#[test]
fn the_refund_claim_stays_with_the_original_sender_unless_the_amendment_moves_it() {
    for rights in [false, true] {
        let f = Fixture::setup();
        let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
        let new_sender = Address::generate(&f.env);
        let claimant_before = TokenClient::new(&f.env, &f.token).balance(&f.sender);
        let incoming_before = TokenClient::new(&f.env, &f.token).balance(&new_sender);

        propose_transfer(&f, id, &new_sender, 1, rights);
        f.admin
            .mock_all_auths()
            .accept_sender_transfer(&f.recipient, &id, &1);
        assert_eq!(
            f.core.refund_target(&id),
            if rights {
                new_sender.clone()
            } else {
                f.sender.clone()
            },
            "the claim follows the explicit flag, never the role"
        );

        // The new sender may now cancel, and the remainder goes to whoever the
        // deposit's claim belongs to — not automatically to the role holder.
        f.advance_time(2 * DAY);
        f.core.mock_all_auths().cancel_stream(&new_sender, &id);

        let claimant_after = TokenClient::new(&f.env, &f.token).balance(&f.sender);
        let incoming_after = TokenClient::new(&f.env, &f.token).balance(&new_sender);
        if rights {
            assert!(
                incoming_after > incoming_before,
                "a moved claim must pay the incoming sender"
            );
            assert_eq!(claimant_after, claimant_before, "the old claim moved away");
        } else {
            assert!(
                claimant_after > claimant_before,
                "a kept claim must pay the original sender"
            );
            assert_eq!(
                incoming_after, incoming_before,
                "a role change is not a refund"
            );
        }
        assert_eq!(
            TokenClient::new(&f.env, &f.token).balance(&f.core_id),
            0,
            "cancellation drains the escrow exactly"
        );
    }
}

#[test]
fn top_up_and_cancellation_authority_follow_the_role_while_the_claim_does_not() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let new_sender = Address::generate(&f.env);
    propose_transfer(&f, id, &new_sender, 1, false);
    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &1);

    // Losing the role loses the authority to cancel.
    let err = f
        .core
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);

    // Funding follows the role too: `top_up` pulls from the stream's sender, so
    // it is the incoming address whose allowance is spent.
    let sac = StellarAssetClient::new(&f.env, &f.token);
    sac.mint(&new_sender, &DEPOSIT);
    sac.approve(&new_sender, &f.core_id, &DEPOSIT, &1_000_000u32);
    f.core.mock_all_auths().top_up(&id, &DEPOSIT);
    assert_eq!(
        f.core.get_stream(&id).deposit,
        DEPOSIT * 2,
        "the incoming sender funds the stream"
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&new_sender),
        0,
        "the new role holder paid"
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT,
        "the outgoing sender's balance is untouched by the top-up"
    );

    // The claim, the log's creation entry and the escrow all still say who
    // originally funded the deposit.
    assert_eq!(f.core.refund_target(&id), f.sender);
    assert_eq!(f.core.sender_history(&id).sender_at_creation, f.sender);
}

#[test]
fn the_sender_log_is_append_only_across_hops() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let second = Address::generate(&f.env);
    let third = Address::generate(&f.env);

    // Nothing has moved yet: the log reports the current sender as its creation
    // entry and no hops.
    let fresh = f.core.sender_history(&id);
    assert_eq!(fresh.stream_id, id);
    assert_eq!(fresh.sender_at_creation, f.sender);
    assert_eq!(fresh.transfers.len(), 0);

    propose_transfer(&f, id, &second, 1, false);
    let first_at = f.env.ledger().timestamp();
    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &1);

    // A second hop, this one moving the refund claim as well. The first hop's
    // record is copied through unchanged.
    f.advance_time(DAY);
    f.admin
        .mock_all_auths()
        .propose_sender_transfer(&second, &id, &third, &2, &true);
    let second_at = f.env.ledger().timestamp();
    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &2);

    let history = f.core.sender_history(&id);
    assert_eq!(
        history.sender_at_creation, f.sender,
        "creation attribution never changes"
    );
    assert_eq!(history.transfers.len(), 2);
    let first = history.transfers.get(0).unwrap();
    assert_eq!(first.sender_from, f.sender);
    assert_eq!(first.sender_to, second);
    assert_eq!(first.nonce, 1);
    assert!(!first.refund_rights_transferred);
    assert_eq!(first.at, first_at);
    let last = history.transfers.get(1).unwrap();
    assert_eq!(last.sender_from, second, "hops chain through the log");
    assert_eq!(last.sender_to, third);
    assert_eq!(last.nonce, 2);
    assert!(last.refund_rights_transferred);
    assert_eq!(last.at, second_at);
    // And the claim followed the explicit amendment only.
    assert_eq!(f.core.refund_target(&id), third);
}

#[test]
fn sender_transfer_views_reject_an_unknown_stream_and_read_after_a_frozen_one() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    assert!(f.admin.pending_sender_transfer(&999).is_none());
    let err = f
        .core
        .mock_all_auths()
        .try_sender_history(&999)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotFound);
    let err = f
        .core
        .mock_all_auths()
        .try_refund_target(&999)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotFound);
    assert_eq!(f.core.refund_target(&id), f.sender);

    // Reads stay available while mutations are frozen.
    propose_transfer(&f, id, &Address::generate(&f.env), 1, false);
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    assert_eq!(f.core.sender_history(&id).transfers.len(), 0);
    assert!(f.admin.pending_sender_transfer(&id).is_some());
    assert_eq!(f.core.refund_target(&id), f.sender);

    // Mutations refuse while frozen — the pending proposal is neither
    // replaceable, acceptable nor expirable until the freeze lifts.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_sender_transfer(&f.sender, &id, &Address::generate(&f.env), &2, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    let err = f
        .admin
        .mock_all_auths()
        .try_accept_sender_transfer(&f.recipient, &id, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    let err = f
        .admin
        .mock_all_auths()
        .try_expire_sender_transfer(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    assert!(f.admin.pending_sender_transfer(&id).is_some());

    // Unfreezing settles nothing — the proposal is still live and then
    // settles normally.
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &1);
    assert!(f.admin.pending_sender_transfer(&id).is_none());
    assert_ne!(f.core.get_stream(&id).sender, f.sender);
    let err = f
        .admin
        .mock_all_auths()
        .try_expire_sender_transfer(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderTransferNotFound);
}

#[test]
fn sender_transfer_events_are_emitted_with_expected_payloads() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let now = f.env.ledger().timestamp();
    let _ = f.env.events().all();

    let new_sender = Address::generate(&f.env);
    propose_transfer(&f, id, &new_sender, 9, true);
    let proposed = crate::events::SenderTransferProposed {
        stream_id: id,
        sender_from: f.sender.clone(),
        new_sender: new_sender.clone(),
        nonce: 9,
        expires_at: now + OWNERSHIP_PROPOSAL_TTL_SECONDS,
        transfer_refund_rights: true,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.admin_id),
        [proposed.to_xdr(&f.env, &f.admin_id)],
    );

    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &9);
    let executed = crate::events::SenderTransferred {
        stream_id: id,
        sender_from: f.sender.clone(),
        sender_to: new_sender.clone(),
        nonce: 9,
        refund_rights_transferred: true,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.admin_id),
        [executed.to_xdr(&f.env, &f.admin_id)],
    );

    // A reclaimed proposal reports exactly what it removed.
    let other = Address::generate(&f.env);
    f.advance_time(DAY);
    f.admin
        .mock_all_auths()
        .propose_sender_transfer(&new_sender, &id, &other, &10, &false);
    let _ = f.env.events().all();
    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS);
    assert_eq!(f.admin.mock_all_auths().expire_sender_transfer(&id), 10);
    let reclaimed = crate::events::SenderTransferExpired {
        stream_id: id,
        sender_from: new_sender.clone(),
        new_sender: other,
        nonce: 10,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.admin_id),
        [reclaimed.to_xdr(&f.env, &f.admin_id)],
    );
}

#[test]
fn only_the_current_sender_can_re_route_the_refund() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let vault = Address::generate(&f.env);
    let stranger = Address::generate(&f.env);
    let client = f.core.mock_all_auths();

    // The recipient owns the accrual claim, not the deposit claim.
    assert_eq!(
        client
            .try_set_refund_target(&f.recipient, &id, &vault)
            .unwrap_err()
            .unwrap(),
        StreamError::RefundTargetNotSender
    );
    assert_eq!(
        client
            .try_set_refund_target(&stranger, &id, &vault)
            .unwrap_err()
            .unwrap(),
        StreamError::RefundTargetNotSender
    );

    route_refund(&f, &f.sender, id, &vault);
    // Not even the address the claim currently points at may move it: routing
    // is the funder's decision, and a payee cannot opt themselves in.
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_set_refund_target(&vault, &id, &stranger)
            .unwrap_err()
            .unwrap(),
        StreamError::RefundTargetNotSender
    );
    assert_eq!(f.core.refund_target(&id), vault);

    // Authority follows the role: after a consented hop the outgoing sender
    // loses the routing decision and the incoming one gains it, while the
    // pinned claim itself stays put until someone with authority moves it.
    let new_sender = Address::generate(&f.env);
    propose_transfer(&f, id, &new_sender, 1, false);
    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &1);
    assert_eq!(f.core.refund_target(&id), vault, "a hop is not a re-route");
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_set_refund_target(&f.sender, &id, &stranger)
            .unwrap_err()
            .unwrap(),
        StreamError::RefundTargetNotSender
    );
    let second_vault = Address::generate(&f.env);
    route_refund(&f, &new_sender, id, &second_vault);
    assert_eq!(f.core.refund_target(&id), second_vault);
}

#[test]
fn routing_and_sender_transfers_compose_in_the_order_they_happen() {
    // (route first, transfer with refund rights) -> expected claim index.
    for (routed_first, rights) in [(false, false), (false, true), (true, false), (true, true)] {
        let f = Fixture::setup();
        let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
        let vault = Address::generate(&f.env);
        let new_sender = Address::generate(&f.env);

        if routed_first {
            route_refund(&f, &f.sender, id, &vault);
        }
        propose_transfer(&f, id, &new_sender, 7, rights);
        f.admin
            .mock_all_auths()
            .accept_sender_transfer(&f.recipient, &id, &7);

        // Rights move only on the explicit flag; a routing that already existed
        // survives a hop that did not ask for the claim.
        let expected = if rights {
            new_sender.clone()
        } else if routed_first {
            vault.clone()
        } else {
            f.sender.clone()
        };
        assert_eq!(
            f.core.refund_target(&id),
            expected,
            "route_first {routed_first} / rights {rights}"
        );

        f.advance_time(2 * DAY);
        let accrued = f.core.available(&id);
        let token = TokenClient::new(&f.env, &f.token);
        let before = token.balance(&expected);

        // The role holder — not the claim holder — cancels.
        f.core.mock_all_auths().cancel_stream(&new_sender, &id);
        assert_eq!(
            token.balance(&expected) - before,
            DEPOSIT - accrued,
            "the remainder pays the claim of record"
        );
        assert_eq!(token.balance(&f.core_id), 0);
    }
}

#[test]
fn refund_routing_events_name_both_targets() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let vault = Address::generate(&f.env);
    let second = Address::generate(&f.env);

    // Creation routing: the previous target is the sender, by definition.
    let id = f.core.mock_all_auths().create_stream_with_refund(
        &f.sender,
        &f.recipient,
        &f.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + 11 * DAY),
        &false,
        &vault,
    );
    let routed_at_creation = streampay_contract::StreamRefundTargetChanged {
        stream_id: id,
        previous_target: f.sender.clone(),
        new_target: vault.clone(),
        at_creation: true,
    };
    let created = f.env.events().all().filter_by_contract(&f.core_id);
    assert!(
        created
            .events()
            .contains(&routed_at_creation.to_xdr(&f.env, &f.core_id)),
        "the creation routing is announced: {created:?}"
    );

    // An amendment reports the target it replaced, not the sender.
    let _ = f.env.events().all();
    route_refund(&f, &f.sender, id, &second);
    let amended = streampay_contract::StreamRefundTargetChanged {
        stream_id: id,
        previous_target: vault.clone(),
        new_target: second.clone(),
        at_creation: false,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.core_id),
        [amended.to_xdr(&f.env, &f.core_id)],
    );

    // A hop that leaves the claim where it is writes the same value back and
    // emits no routing event — the log records changes, not restatements.
    propose_transfer(&f, id, &vault, 3, false);
    let _ = f.env.events().all();
    f.admin
        .mock_all_auths()
        .accept_sender_transfer(&f.recipient, &id, &3);
    // SPLIT ADAPTATION (#441): the hop itself is announced by the admin
    // contract (`SenderTransferred`); the core emits nothing for it.
    let after_hop = f.env.events().all().filter_by_contract(&f.admin_id);
    assert_eq!(
        after_hop.events().len(),
        1,
        "only the hop itself is announced"
    );
    assert!(
        after_hop.events().contains(
            &crate::events::SenderTransferred {
                stream_id: id,
                sender_from: f.sender.clone(),
                sender_to: vault.clone(),
                nonce: 3,
                refund_rights_transferred: false,
            }
            .to_xdr(&f.env, &f.admin_id)
        ),
        "the hop itself is announced"
    );
    assert!(
        !f.env
            .events()
            .all()
            .filter_by_contract(&f.core_id)
            .events()
            .contains(
                &streampay_contract::StreamRefundTargetChanged {
                    stream_id: id,
                    previous_target: second.clone(),
                    new_target: second,
                    at_creation: false,
                }
                .to_xdr(&f.env, &f.core_id)
            ),
        "a hop that restates the claim emits no routing event"
    );
}

/// Random hop sequences must never let the advisory indexes, the append-only
/// log or the refund claim disagree with the stream records they describe.
#[test]
fn random_sender_transfer_hops_keep_indexes_history_and_claims_consistent() {
    for seed in [0x5EED_5F01, 0x5EED_5F02, 0x5EED_5F03, 0x5EED_5F04] {
        run_transfer_fuzz(seed, 50);
    }
}

/// Random routing, hop and cancellation sequences must never let the claim of
/// record, the authority to change it, or the escrow's conservation drift.
#[test]
fn random_refund_routing_keeps_claims_authority_and_the_escrow_consistent() {
    for seed in [0x5EED_5F04, 0x5EED_5F05, 0x5EED_5F06, 0x5EED_5F07] {
        run_routing_fuzz(seed, 60);
    }
}

/// A frozen contract settles no transfer: neither an ownership nor a sender
/// transfer can be proposed, accepted, cancelled or expired while frozen,
/// and the roles are untouched by the attempts. On main all of these
/// refused with `ContractFrozen` (issue #441).
#[test]
fn transfers_are_blocked_while_frozen() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, DAY, 200 * DAY, false);
    let target = Address::generate(&f.env);
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);

    // Ownership transfer: proposing while frozen refuses.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_ownership_transfer(&f.sender, &id, &target)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    assert!(f.admin.pending_ownership_transfer(&id).is_none());

    // Sender transfer: proposing while frozen refuses.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_sender_transfer(&f.sender, &id, &target, &1, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    assert!(f.admin.pending_sender_transfer(&id).is_none());

    // Proposals placed before the freeze can be neither accepted nor
    // cancelled while frozen.
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    f.admin
        .mock_all_auths()
        .propose_ownership_transfer(&f.sender, &id, &target);
    propose_transfer(&f, id, &target, 1, false);
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);

    let err = f
        .admin
        .mock_all_auths()
        .try_accept_ownership_transfer(&target, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    let err = f
        .admin
        .mock_all_auths()
        .try_cancel_ownership_transfer(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    let err = f
        .admin
        .mock_all_auths()
        .try_accept_sender_transfer(&f.recipient, &id, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    assert!(f.admin.pending_ownership_transfer(&id).is_some());
    assert!(f.admin.pending_sender_transfer(&id).is_some());

    // Expiry is refused while frozen too, even once the window has passed.
    f.advance_time(OWNERSHIP_PROPOSAL_TTL_SECONDS + 1);
    let err = f
        .admin
        .mock_all_auths()
        .try_expire_sender_transfer(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    assert!(f.admin.pending_sender_transfer(&id).is_some());

    // Unfreezing settles nothing by itself, and the proposals are still
    // live to be expired normally.
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    assert!(f.admin.pending_ownership_transfer(&id).is_some());
    assert!(f.admin.pending_sender_transfer(&id).is_some());
    assert_eq!(
        f.admin.expire_sender_transfer(&id),
        1,
        "the expired sender proposal reclaims once unfrozen"
    );
    assert!(f.admin.pending_sender_transfer(&id).is_none());
}
