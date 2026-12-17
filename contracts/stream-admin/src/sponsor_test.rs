//! Gas sponsorship: relayed claims with real ed25519 signatures, budget accounting, allowance conservation (moved from core, #441).
#![cfg(test)]

use std::format;
use std::vec::Vec as StdVec;

use ed25519_dalek::{Signer, SigningKey};
use proptest::prelude::*;
use proptest::test_runner::{Config as ProptestConfig, RngSeed, TestCaseError, TestRunner};
use soroban_sdk::testutils::{Address as _, Events as _};
use soroban_sdk::{token::Client as TokenClient, Address, BytesN, Env, Event as _, String};

use crate::events::SponsorClaim;
use crate::fixture::Fixture;
use crate::sponsor;
use streampay_types::{StreamError, StreamStatus};

const DAY: u64 = 24 * 60 * 60;
const DEPOSIT: i128 = 10_000_000_000;

/// An out-of-band ed25519 signer: secret key to sign claims, public key to
/// register/enroll.
pub(crate) struct TestSigner {
    secret: SigningKey,
    pub(crate) public_key: BytesN<32>,
}

pub(crate) fn test_signer(env: &Env, seed: u8) -> TestSigner {
    let secret = SigningKey::from_bytes(&[seed; 32]);
    TestSigner {
        public_key: BytesN::from_array(env, &secret.verifying_key().to_bytes()),
        secret,
    }
}

/// The contract verifies over the 32-byte SHA-256 digest, so the digest bytes
/// are the signing message.
fn sign_digest(env: &Env, signer: &TestSigner, digest: &BytesN<32>) -> BytesN<64> {
    BytesN::from_array(env, &signer.secret.sign(&digest.to_array()).to_bytes())
}

/// Nested result shape the generated client produces for a
/// `Result<(), StreamError>` entry point.
pub(crate) type RelayResult =
    Result<Result<(), soroban_sdk::ConversionError>, Result<StreamError, soroban_sdk::InvokeError>>;

/// Relays a claim for `f.recipient`, signed by both the sponsor operator and
/// the beneficiary consent key.
#[allow(clippy::too_many_arguments)] // mirrors the relay surface
fn relay_claim(
    f: &Fixture,
    sponsor_addr: &Address,
    op: &TestSigner,
    ben: &TestSigner,
    id: u64,
    amount: i128,
    nonce: u64,
    deadline: u64,
) -> RelayResult {
    relay_claim_for(
        f,
        sponsor_addr,
        &f.recipient,
        op,
        ben,
        id,
        amount,
        nonce,
        deadline,
    )
}

/// [`relay_claim`] for an explicit `beneficiary`, so one sponsor can serve
/// several recipients in the same ledger.
#[allow(clippy::too_many_arguments)] // mirrors the relay surface
pub(crate) fn relay_claim_for(
    f: &Fixture,
    sponsor_addr: &Address,
    beneficiary: &Address,
    op: &TestSigner,
    ben: &TestSigner,
    id: u64,
    amount: i128,
    nonce: u64,
    deadline: u64,
) -> RelayResult {
    let parts = sponsor::message(
        &f.env,
        &f.admin_id,
        sponsor_addr,
        beneficiary,
        &f.token,
        id,
        amount,
        nonce,
        deadline,
    );
    let digest = sponsor::signature_digest(&f.env, &parts);
    f.admin.mock_all_auths().try_sponsored_withdraw(
        sponsor_addr,
        beneficiary,
        &id,
        &amount,
        &nonce,
        &deadline,
        &sign_digest(&f.env, op, &digest),
        &sign_digest(&f.env, ben, &digest),
    )
}

/// Unwraps a relay result into the contract-level rejection.
fn relay_rejection(res: RelayResult) -> StreamError {
    res.expect_err("expected sponsored_withdraw to be rejected")
        .unwrap()
}

/// Registers an active sponsor with `op` as its authorized operator.
pub(crate) fn register_op(
    f: &Fixture,
    sponsor_addr: &Address,
    op: &TestSigner,
    per_period: i128,
    per_beneficiary: i128,
    window: u64,
) {
    f.admin.mock_all_auths().register_sponsor(
        sponsor_addr,
        &f.token,
        &per_period,
        &per_beneficiary,
        &window,
        &op.public_key,
    );
}

/// A stream accrued to exactly one day's payout (`DEPOSIT / 10`).
fn accrued_stream(f: &Fixture) -> u64 {
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(2 * DAY); // one full day elapsed since start
    id
}

#[test]
fn sponsored_claim_with_valid_signatures_pays_out_and_books_budget() {
    let f = Fixture::setup();
    let sponsor_addr = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let ben = test_signer(&f.env, 22);
    register_op(&f, &sponsor_addr, &op, DEPOSIT, DEPOSIT, DAY);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben.public_key);
    let id = accrued_stream(&f);
    let amount = DEPOSIT / 10;
    let deadline = f.env.ledger().timestamp() + DAY;

    let res = relay_claim(&f, &sponsor_addr, &op, &ben, id, amount, 1, deadline);

    // `events().all()` covers only the last invocation, so grab the claim
    // event before any further contract calls.
    let claim_events = f.env.events().all().filter_by_contract(&f.admin_id);

    assert!(matches!(res, Ok(Ok(()))));

    // Stream state: paid out, still Active.
    let s = f.core.get_stream(&id);
    assert_eq!(s.withdrawn, amount);
    assert_eq!(s.status, StreamStatus::Active);

    // Budget ledger records the spend for both the sponsor and the beneficiary.
    assert_eq!(f.admin.sponsor_period_spend(&sponsor_addr).spend, amount);
    assert_eq!(
        f.admin.beneficiary_spend(&sponsor_addr, &f.recipient).spend,
        amount
    );

    // The payout actually reached the recipient.
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        amount
    );

    // Exactly one SponsorClaim event with the canonical payload.
    let claim = crate::events::SponsorClaim {
        sponsor: sponsor_addr.clone(),
        kind: soroban_sdk::Symbol::new(&f.env, "claim"),
        stream_id: id,
        beneficiary: f.recipient.clone(),
        amount,
        nonce: 1,
    };
    assert_eq!(claim_events, [claim.to_xdr(&f.env, &f.admin_id)],);
}

#[test]
fn replayed_nonce_is_rejected_and_cannot_double_spend() {
    let f = Fixture::setup();
    let sponsor_addr = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let ben = test_signer(&f.env, 22);
    register_op(&f, &sponsor_addr, &op, DEPOSIT, DEPOSIT, DAY);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben.public_key);
    let id = accrued_stream(&f);
    let amount = DEPOSIT / 10;
    let deadline = f.env.ledger().timestamp() + DAY;

    let first = relay_claim(&f, &sponsor_addr, &op, &ben, id, amount / 2, 7, deadline);
    assert!(matches!(first, Ok(Ok(()))));

    // Identical relay (same nonce) — a network-level replay attempt.
    let replay = relay_claim(&f, &sponsor_addr, &op, &ben, id, amount / 2, 7, deadline);
    assert_eq!(relay_rejection(replay), StreamError::ClaimNonceReplay);

    // Nothing double-spent.
    assert_eq!(f.core.get_stream(&id).withdrawn, amount / 2);
    assert_eq!(
        f.admin.sponsor_period_spend(&sponsor_addr).spend,
        amount / 2
    );
}

#[test]
fn budget_exhaustion_mid_relay_rejects_the_second_claim_until_window_rolls() {
    let f = Fixture::setup();
    let sponsor_addr = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let ben = test_signer(&f.env, 22);
    let day = DEPOSIT / 10;
    // Period cap covers exactly one claim of `day`.
    register_op(&f, &sponsor_addr, &op, day, day * 10, DAY);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben.public_key);
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(6 * DAY); // five days accrued
    let deadline = f.env.ledger().timestamp() + DAY;

    assert!(matches!(
        relay_claim(&f, &sponsor_addr, &op, &ben, id, day, 1, deadline),
        Ok(Ok(()))
    ));

    // Budget is now exhausted mid-relay: any further claim exceeds it, even
    // though the stream has plenty accrued.
    let res = relay_claim(&f, &sponsor_addr, &op, &ben, id, day / 2, 2, deadline);
    assert_eq!(relay_rejection(res), StreamError::SponsorBudgetExceeded);
    assert_eq!(f.core.get_stream(&id).withdrawn, day);
    assert_eq!(f.admin.sponsor_period_spend(&sponsor_addr).spend, day);

    // Once the window elapses, the budget resets and relaying resumes.
    f.advance_time(DAY + 1);
    let new_deadline = f.env.ledger().timestamp() + DAY;
    assert!(matches!(
        relay_claim(&f, &sponsor_addr, &op, &ben, id, day / 2, 3, new_deadline),
        Ok(Ok(()))
    ));
    assert_eq!(f.admin.sponsor_period_spend(&sponsor_addr).spend, day / 2);
    assert_eq!(f.core.get_stream(&id).withdrawn, day + day / 2);
}

#[test]
fn beneficiary_cap_rejects_within_the_sponsor_window() {
    let f = Fixture::setup();
    let sponsor_addr = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let ben = test_signer(&f.env, 22);
    let day = DEPOSIT / 10;
    // Sponsor-wide budget is ample; this beneficiary is capped at `day / 2`.
    register_op(&f, &sponsor_addr, &op, day * 10, day / 2, DAY);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben.public_key);
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(6 * DAY);
    let deadline = f.env.ledger().timestamp() + DAY;

    assert!(matches!(
        relay_claim(&f, &sponsor_addr, &op, &ben, id, day / 2, 1, deadline),
        Ok(Ok(()))
    ));
    let res = relay_claim(&f, &sponsor_addr, &op, &ben, id, 1, 2, deadline);
    assert_eq!(relay_rejection(res), StreamError::BeneficiaryBudgetExceeded);
    assert_eq!(f.core.get_stream(&id).withdrawn, day / 2);
}

#[test]
fn rotating_the_operator_key_voids_old_relay_signatures() {
    let f = Fixture::setup();
    let sponsor_addr = Address::generate(&f.env);
    let op1 = test_signer(&f.env, 11);
    let op2 = test_signer(&f.env, 12);
    let ben = test_signer(&f.env, 22);
    register_op(&f, &sponsor_addr, &op1, DEPOSIT, DEPOSIT, DAY);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben.public_key);
    let id = accrued_stream(&f);
    let amount = DEPOSIT / 10;
    let deadline = f.env.ledger().timestamp() + 2 * DAY;

    assert!(matches!(
        relay_claim(&f, &sponsor_addr, &op1, &ben, id, amount / 2, 1, deadline),
        Ok(Ok(()))
    ));

    // Compromise response: rotate the authorized operator key immediately.
    f.admin
        .mock_all_auths()
        .rotate_operator_key(&sponsor_addr, &op2.public_key);

    // A claim still signed by the OLD operator key traps (signature
    // verification fails against the rotated key) with no state effects.
    let stale = relay_claim(&f, &sponsor_addr, &op1, &ben, id, amount / 2, 2, deadline);
    assert!(
        matches!(stale, Err(Err(_))),
        "old-key relay must trap, got {stale:?}"
    );
    assert_eq!(f.core.get_stream(&id).withdrawn, amount / 2);

    // The NEW key relays successfully.
    assert!(matches!(
        relay_claim(&f, &sponsor_addr, &op2, &ben, id, amount / 2, 3, deadline),
        Ok(Ok(()))
    ));
    assert_eq!(f.core.get_stream(&id).withdrawn, amount);
}

#[test]
fn invalid_signature_traps_without_burning_the_nonce() {
    let f = Fixture::setup();
    let sponsor_addr = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let ben = test_signer(&f.env, 22);
    register_op(&f, &sponsor_addr, &op, DEPOSIT, DEPOSIT, DAY);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben.public_key);
    let id = accrued_stream(&f);
    let amount = DEPOSIT / 10;
    let deadline = f.env.ledger().timestamp() + DAY;

    let parts = sponsor::message(
        &f.env,
        &f.admin_id,
        &sponsor_addr,
        &f.recipient,
        &f.token,
        id,
        amount,
        4,
        deadline,
    );
    let digest = sponsor::signature_digest(&f.env, &parts);
    let forged = BytesN::from_array(&f.env, &[0u8; 64]);
    let res = f.admin.mock_all_auths().try_sponsored_withdraw(
        &sponsor_addr,
        &f.recipient,
        &id,
        &amount,
        &4,
        &deadline,
        &forged,
        &sign_digest(&f.env, &ben, &digest),
    );
    assert!(
        matches!(res, Err(Err(_))),
        "forged operator signature must trap, got {res:?}"
    );

    // The trap rolled every effect back: the nonce is still unspent and the
    // identical, correctly-signed claim succeeds afterwards.
    assert_eq!(f.core.get_stream(&id).withdrawn, 0);
    assert!(matches!(
        relay_claim(&f, &sponsor_addr, &op, &ben, id, amount, 4, deadline),
        Ok(Ok(()))
    ));
    assert_eq!(f.core.get_stream(&id).withdrawn, amount);
}

#[test]
fn paused_sponsor_blocks_relay_until_resumed() {
    let f = Fixture::setup();
    let sponsor_addr = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let ben = test_signer(&f.env, 22);
    register_op(&f, &sponsor_addr, &op, DEPOSIT, DEPOSIT, DAY);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben.public_key);
    let id = accrued_stream(&f);
    let amount = DEPOSIT / 10;
    let deadline = f.env.ledger().timestamp() + 2 * DAY;

    f.admin
        .mock_all_auths()
        .set_sponsor_active(&sponsor_addr, &false);
    let res = relay_claim(&f, &sponsor_addr, &op, &ben, id, amount, 1, deadline);
    assert_eq!(relay_rejection(res), StreamError::SponsorInactive);

    f.admin
        .mock_all_auths()
        .set_sponsor_active(&sponsor_addr, &true);
    assert!(matches!(
        relay_claim(&f, &sponsor_addr, &op, &ben, id, amount, 2, deadline),
        Ok(Ok(()))
    ));
}

#[test]
fn sponsoring_someone_who_is_not_the_recipient_is_rejected() {
    let f = Fixture::setup();
    let sponsor_addr = Address::generate(&f.env);
    let stranger = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let ben = test_signer(&f.env, 33);
    register_op(&f, &sponsor_addr, &op, DEPOSIT, DEPOSIT, DAY);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&stranger, &ben.public_key);
    let id = accrued_stream(&f);

    // The stranger is enrolled and the sponsor active, but the stream pays
    // `f.recipient` — relaying for anyone else must not be accepted.
    // SPLIT ADAPTATION (#441): signature verification (in `validate_claim`)
    // now runs before the core's recipient check, so dummy signatures panic
    // instead of reaching it; the claim is relayed with real signatures and
    // the core still rejects it with `StreamNotActive`.
    let res = relay_claim_for(
        &f,
        &sponsor_addr,
        &stranger,
        &op,
        &ben,
        id,
        DEPOSIT / 10,
        1,
        f.env.ledger().timestamp() + DAY,
    );
    assert_eq!(relay_rejection(res), StreamError::StreamNotActive);
}

/// Cross-language parity pin for the signed relay payload.
///
/// `frontend/lib/sponsor.ts` rebuilds this exact message in JavaScript and
/// hashes it with `sha256`; both sides hardcode this vector, so a change to the
/// field order, field types, or domain tag breaks `cargo test` *and* the
/// frontend test instead of silently invalidating sponsors' signatures.
#[test]
fn canonical_relay_message_has_a_frozen_wire_form() {
    use soroban_sdk::xdr::ToXdr;
    let env = Env::default();
    env.mock_all_auths();
    let addr = |s: &str| Address::from_string(&String::from_str(&env, s));

    let parts = sponsor::message(
        &env,
        &addr("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4"),
        &addr("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAOLZM"),
        &addr("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAITA4"),
        &addr("CBEPDNVYXQGWB5YUBXKJWYJA7OXTZW5LFLNO5JRRGE6Z6C5OSUZPCCEL"),
        42,
        1_000_000_000,
        7,
        1_800_000_000,
    );

    assert_eq!(
        hex_bytes(&parts.clone().to_xdr(&env)),
        "000000100000000100000009\
         0000000e0000001f53747265616d5061792f73706f6e736f7265642d77697468647261772f7631\
         000000000e00000038434141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414d445234\
         0000000e00000038434141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414f4c5a4d\
         0000000e000000384341414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414149544134\
         0000000e0000003843424550444e5659585147574235595542584b4a57594a41374f58545a57354c464c4e4f354a52524745365a3643354f53555a504343454c\
         00000005000000000000002a\
         0000000a0000000000000000000000003b9aca00\
         000000050000000000000007\
         00000005000000006b49d200"
    );

    let digest = sponsor::signature_digest(&env, &parts);
    assert_eq!(
        hex_bytes(&digest.into()),
        "e2c974bef0af32c95b39bd02965fe636cbed3e8397af2158e9c534560f2de186"
    );
}

fn hex_bytes(b: &soroban_sdk::Bytes) -> std::string::String {
    let mut s = std::string::String::new();
    for i in 0..b.len() {
        s.push_str(&std::format!("{:02x}", b.get(i).unwrap()));
    }
    s
}

/// Per-recipient stream deposit; small enough that several fit the fixture's
/// pre-minted sender balance.
const STREAM_DEPOSIT: i128 = 1_000_000_000;
/// Longer than any ledger timestamp the suite reaches: the budget window never
/// rolls over, so "registered allowance" stays a single checkable number.
const PROP_WINDOW: u64 = 10_000_000;
/// A deadline that no step can cross.
const DEADLINE_HORIZON: u64 = 1_000_000_000;
const RECIPIENTS: usize = 3;

/// Independent model of one sponsor's allowance ledger.
struct AllowanceModel {
    per_period_limit: i128,
    per_beneficiary_limit: i128,
    active: bool,
    /// Successful claims since the most recent (re)registration.
    sponsor_spend_epoch: i128,
    /// Per-recipient successful claims since the most recent registration.
    ben_spend_epoch: [i128; RECIPIENTS],
    /// Per-recipient successful claims over the whole run. Unlike the sponsor
    /// counter, `register_sponsor` does not reset these.
    ben_spend_total: [i128; RECIPIENTS],
    /// Mirrors `sponsor_spend_epoch`, advanced only from verified events.
    claimed_events_epoch: i128,
    claimed_events_total: i128,
    next_nonce: u64,
    last_success: Option<(usize, i128, u64)>,
}

/// One sponsor, several recipients, each with a distinct consent key and a
/// fully accrued stream.
struct AllowanceHarness {
    f: Fixture,
    sponsor: Address,
    op: TestSigner,
    /// `(recipient, consent signer, stream id)` per recipient.
    parties: StdVec<(Address, TestSigner, u64)>,
    model: AllowanceModel,
}

impl AllowanceHarness {
    fn new() -> Self {
        let f = Fixture::setup_quiet();
        let sponsor = Address::generate(&f.env);
        let op = test_signer(&f.env, 11);
        let per_period = 1_500_000_000i128;
        let per_beneficiary = 600_000_000i128;
        register_op(&f, &sponsor, &op, per_period, per_beneficiary, PROP_WINDOW);

        let mut parties = StdVec::new();
        for i in 0..RECIPIENTS {
            let recipient = if i == 0 {
                f.recipient.clone()
            } else {
                Address::generate(&f.env)
            };
            let ben = test_signer(&f.env, 40 + i as u8);
            f.admin
                .mock_all_auths()
                .enroll_beneficiary(&recipient, &ben.public_key);
            let id = create_stream_for(&f, &recipient);
            parties.push((recipient, ben, id));
        }
        // Fully accrue every stream, so its whole deposit is available.
        f.advance_time(DAY);

        AllowanceHarness {
            f,
            sponsor,
            op,
            parties,
            model: AllowanceModel {
                per_period_limit: per_period,
                per_beneficiary_limit: per_beneficiary,
                active: true,
                sponsor_spend_epoch: 0,
                ben_spend_epoch: [0; RECIPIENTS],
                ben_spend_total: [0; RECIPIENTS],
                claimed_events_epoch: 0,
                claimed_events_total: 0,
                next_nonce: 1,
                last_success: None,
            },
        }
    }

    fn remaining_sponsor(&self) -> i128 {
        self.model.per_period_limit - self.model.sponsor_spend_epoch
    }

    fn remaining_beneficiary(&self, index: usize) -> i128 {
        self.model.per_beneficiary_limit - self.model.ben_spend_total[index]
    }

    fn available(&self, index: usize) -> i128 {
        STREAM_DEPOSIT - self.model.ben_spend_total[index]
    }

    /// The rejection the contract must return for a claim, in the contract's
    /// own check order; `None` means the claim must succeed.
    fn expected(&self, index: usize, amount: i128, nonce_used: bool) -> Option<StreamError> {
        let m = &self.model;
        if !m.active {
            return Some(StreamError::SponsorInactive);
        }
        // SPLIT ADAPTATION (#441): the admin-side checks in
        // `validate_claim` (nonce, budgets) run before the core-side checks
        // (stream active, availability), so a claim that violates both is
        // rejected for the admin-side reason first.
        if amount <= 0 {
            return Some(StreamError::ZeroAmount);
        }
        if nonce_used {
            return Some(StreamError::ClaimNonceReplay);
        }
        if m.sponsor_spend_epoch + amount > m.per_period_limit {
            return Some(StreamError::SponsorBudgetExceeded);
        }
        if m.ben_spend_total[index] + amount > m.per_beneficiary_limit {
            return Some(StreamError::BeneficiaryBudgetExceeded);
        }
        if m.ben_spend_total[index] >= STREAM_DEPOSIT {
            return Some(StreamError::StreamNotActive);
        }
        if amount > self.available(index) {
            return Some(StreamError::AmountExceedsAvailable);
        }
        None
    }

    /// Relays a claim, asserts the coded outcome, and books a success in the
    /// model from the emitted `SponsorClaim` event rather than the relay result.
    fn relay(
        &mut self,
        index: usize,
        amount: i128,
        nonce: u64,
        nonce_used: bool,
        context: &str,
    ) -> Result<(), TestCaseError> {
        let expected = self.expected(index, amount, nonce_used);
        let deadline = self.f.ledger_time() + DEADLINE_HORIZON;
        let (recipient, id) = {
            let (recipient, _, id) = &self.parties[index];
            (recipient.clone(), *id)
        };

        // `events().all()` reports the last invocation's events; drain first so
        // the claim under test is the only thing it can return.
        let _ = self.f.env.events().all();
        let res = {
            let (_, ben, _) = &self.parties[index];
            relay_claim_for(
                &self.f,
                &self.sponsor,
                &recipient,
                &self.op,
                ben,
                id,
                amount,
                nonce,
                deadline,
            )
        };

        match expected {
            Some(error) => {
                let actual = match res {
                    Err(Ok(code)) => code,
                    other => {
                        return Err(TestCaseError::fail(format!(
                            "{context}: expected {error:?}, got {other:?}"
                        )))
                    }
                };
                prop_assert_eq!(actual, error, "{}", context);
            }
            None => {
                prop_assert!(
                    matches!(res, Ok(Ok(()))),
                    "{}: claim {} of {} for recipient {} must succeed, got {:?}",
                    context,
                    nonce,
                    amount,
                    index,
                    res
                );

                // The ledger's own record of the claim: exactly one event,
                // carrying the amount that was booked.
                let claim = SponsorClaim {
                    sponsor: self.sponsor.clone(),
                    kind: soroban_sdk::Symbol::new(&self.f.env, "claim"),
                    stream_id: id,
                    beneficiary: recipient,
                    amount,
                    nonce,
                };
                let events = self
                    .f
                    .env
                    .events()
                    .all()
                    .filter_by_contract(&self.f.admin_id);
                prop_assert_eq!(
                    events,
                    [claim.to_xdr(&self.f.env, &self.f.admin_id)],
                    "{}",
                    context
                );

                let m = &mut self.model;
                m.sponsor_spend_epoch += amount;
                m.ben_spend_epoch[index] += amount;
                m.ben_spend_total[index] += amount;
                m.claimed_events_epoch += amount;
                m.claimed_events_total += amount;
                m.last_success = Some((index, amount, nonce));
            }
        }
        Ok(())
    }

    /// Re-reads the contract and reconciles it with the model. Run after every
    /// action, so a rejected claim can never move the ledger either.
    fn assert_conserved(&self, context: &str) -> Result<(), TestCaseError> {
        let m = &self.model;
        let cfg = self
            .f
            .admin
            .get_sponsor(&self.sponsor)
            .expect("sponsor config must exist");
        prop_assert_eq!(cfg.per_period_limit, m.per_period_limit, "{}", context);
        prop_assert_eq!(
            cfg.per_beneficiary_limit,
            m.per_beneficiary_limit,
            "{}",
            context
        );
        prop_assert_eq!(cfg.active, m.active, "{}", context);

        // Sponsor ledger: what the contract booked is exactly what the verified
        // claim events recorded, and it sits inside the registered allowance.
        let spend = self.f.admin.sponsor_period_spend(&self.sponsor);
        prop_assert_eq!(spend.spend, m.sponsor_spend_epoch, "{}", context);
        prop_assert_eq!(m.claimed_events_epoch, spend.spend, "{}", context);
        prop_assert!(spend.spend >= 0, "{}: negative sponsor spend", context);
        prop_assert!(
            spend.spend <= m.per_period_limit,
            "{}: sponsor spend {} exceeds registered allowance {}",
            context,
            spend.spend,
            m.per_period_limit
        );
        // claimed + remaining == registered
        prop_assert_eq!(
            m.claimed_events_epoch + (m.per_period_limit - spend.spend),
            m.per_period_limit,
            "{}",
            context
        );

        // Beneficiary ledgers, their caps, and the payouts they booked.
        let mut epoch_total = 0i128;
        for (index, (recipient, _, _)) in self.parties.iter().enumerate() {
            let bspend = self.f.admin.beneficiary_spend(&self.sponsor, recipient);
            prop_assert_eq!(bspend.spend, m.ben_spend_total[index], "{}", context);
            prop_assert!(bspend.spend >= 0, "{}: negative beneficiary spend", context);
            prop_assert!(
                bspend.spend <= m.per_beneficiary_limit,
                "{}: beneficiary {} spend {} exceeds its cap {}",
                context,
                index,
                bspend.spend,
                m.per_beneficiary_limit
            );
            prop_assert_eq!(
                m.ben_spend_total[index] + (m.per_beneficiary_limit - bspend.spend),
                m.per_beneficiary_limit,
                "{}",
                context
            );
            prop_assert_eq!(
                TokenClient::new(&self.f.env, &self.f.token).balance(recipient),
                m.ben_spend_total[index],
                "{}: recipient {} was paid something other than its booked claims",
                context,
                index
            );
            epoch_total += m.ben_spend_epoch[index];
        }
        prop_assert_eq!(epoch_total, spend.spend, "{}", context);

        // The contract still holds every deposit that has not been claimed.
        let deposits = STREAM_DEPOSIT * RECIPIENTS as i128;
        prop_assert_eq!(
            TokenClient::new(&self.f.env, &self.f.token).balance(&self.f.core_id),
            deposits - m.claimed_events_total,
            "{}",
            context
        );
        Ok(())
    }
}

/// A stream paying `recipient` that accrues linearly over one day.
fn create_stream_for(f: &Fixture, recipient: &Address) -> u64 {
    let now = f.env.ledger().timestamp();
    f.core.mock_all_auths().create_stream(
        &f.sender,
        recipient,
        &f.token,
        &STREAM_DEPOSIT,
        &now,
        &(now + DAY),
        &false,
    )
}

/// Draws a claim amount aimed at the edges of the allowance: the remaining
/// budget, one over it, a partial claim, and the stream's balance.
fn draw_claim_amount(h: &AllowanceHarness, index: usize, selector: u16) -> i128 {
    let sponsor_room = h.remaining_sponsor().min(h.available(index)).max(1);
    let beneficiary_room = h
        .remaining_beneficiary(index)
        .min(h.available(index))
        .max(1);
    let avail = h.available(index);
    let amount = match selector % 9 {
        0 => 1,
        1 => sponsor_room / 2,
        2 => sponsor_room,         // exactly what is left
        3 => sponsor_room + 1,     // one over the sponsor's remaining allowance
        4 => beneficiary_room,     // exactly the beneficiary's remaining allowance
        5 => avail + 1,            // one over the stream's available balance
        6 => avail.max(1),         // drains the stream
        7 => sponsor_room / 3 + 1, // a partial claim
        _ => STREAM_DEPOSIT,
    };
    amount.max(1)
}

/// Unwraps the contract-level rejection from a relay, failing loudly on a
/// signature trap (unreachable for the well-formed claims here).
fn coded_rejection(res: RelayResult) -> StreamError {
    match res {
        Err(Ok(error)) => error,
        other => panic!("expected a coded rejection, got {other:?}"),
    }
}

fn run_allowance_sequence(seed: u64, steps: &[(u8, u16, u16)]) -> Result<(), TestCaseError> {
    let mut h = AllowanceHarness::new();
    h.assert_conserved(&format!("seed {seed:#x}, initial state"))?;

    for (step_index, &(op, selector, selector2)) in steps.iter().enumerate() {
        let index = selector as usize % RECIPIENTS;
        let context = format!("seed {seed:#x}, step {step_index}, op {op}/{selector}/{selector2}");
        match op % 5 {
            // Partial / exact-cap / over-cap claim by one of the recipients.
            0 | 1 => {
                let amount = draw_claim_amount(&h, index, selector2);
                let nonce = h.model.next_nonce;
                h.model.next_nonce += 1;
                h.relay(index, amount, nonce, false, &context)?;
            }
            // Allowance top-up: re-register with larger caps. This resets the
            // sponsor's window counter and re-activates the budget; the
            // per-beneficiary counters deliberately survive.
            2 => {
                let delta = (1 + selector2 as i128) * 10_000_000;
                let per_period = h.model.per_period_limit + delta;
                let per_beneficiary = h.model.per_beneficiary_limit + delta;
                register_op(
                    &h.f,
                    &h.sponsor,
                    &h.op,
                    per_period,
                    per_beneficiary,
                    PROP_WINDOW,
                );
                let m = &mut h.model;
                m.per_period_limit = per_period;
                m.per_beneficiary_limit = per_beneficiary;
                m.sponsor_spend_epoch = 0;
                m.ben_spend_epoch = [0; RECIPIENTS];
                m.claimed_events_epoch = 0;
                m.active = true;
            }
            // Pause or resume the budget mid-sequence.
            3 => {
                let active = selector2 % 2 == 0;
                h.f.admin
                    .mock_all_auths()
                    .set_sponsor_active(&h.sponsor, &active);
                h.model.active = active;
            }
            // Replay an already-consumed nonce: it must never double-spend.
            _ => {
                if let Some((last_index, amount, nonce)) = h.model.last_success {
                    h.relay(last_index, amount, nonce, true, &context)?;
                }
            }
        }

        h.assert_conserved(&context).map_err(|e| {
            TestCaseError::fail(format!("{context}: allowance ledger not conserved: {e:?}"))
        })?;
    }
    Ok(())
}

/// Fixed-seed random sequences: every action's booked accounting must match the
/// model, and the allowance must conserve value after each one.
#[test]
fn property_sponsor_allowance_is_conserved_under_random_claim_sequences() {
    const SEEDS: [u64; 3] = [0x5A0B_5001, 0x5A0B_5002, 0x5A0B_5003];
    const CASES_PER_SEED: u32 = 24;

    let sequence = proptest::collection::vec(any::<(u8, u16, u16)>(), 1..33);
    for seed in SEEDS {
        let mut runner = TestRunner::new(ProptestConfig {
            cases: CASES_PER_SEED,
            rng_seed: RngSeed::Fixed(seed),
            ..ProptestConfig::default()
        });
        if let Err(error) = runner.run(&sequence, |steps| run_allowance_sequence(seed, &steps)) {
            panic!("sponsor-allowance property failed with seed {seed:#x}: {error}");
        }
    }
}

// ------------------------------------------------- race-shaped negatives ----

/// Two claims relayed in the same ledger that together exceed the cap: the
/// second is rejected and only the first is booked. Both the sponsor-wide cap
/// and the per-beneficiary cap are exercised, since the contract checks the
/// period cap first.
#[test]
fn two_same_ledger_claims_together_exceeding_the_cap_reject_the_second() {
    let f = Fixture::setup_quiet();
    let sponsor = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let cap = 1_000_000_000i128;

    // --- sponsor-wide cap: two recipients, same ledger -------------------
    register_op(&f, &sponsor, &op, cap, cap, PROP_WINDOW);
    let mut parties = StdVec::new();
    for i in 0..2u8 {
        let recipient = Address::generate(&f.env);
        let ben = test_signer(&f.env, 50 + i);
        f.admin
            .mock_all_auths()
            .enroll_beneficiary(&recipient, &ben.public_key);
        let id = create_stream_for(&f, &recipient);
        parties.push((recipient, ben, id));
    }
    f.advance_time(DAY);
    let deadline = f.env.ledger().timestamp() + DAY;

    let (r0, b0, id0) = &parties[0];
    assert!(matches!(
        relay_claim_for(&f, &sponsor, r0, &op, b0, *id0, 600_000_000, 1, deadline),
        Ok(Ok(()))
    ));

    let (r1, b1, id1) = &parties[1];
    let second = relay_claim_for(&f, &sponsor, r1, &op, b1, *id1, 600_000_000, 2, deadline);
    assert_eq!(coded_rejection(second), StreamError::SponsorBudgetExceeded);

    assert_eq!(f.admin.sponsor_period_spend(&sponsor).spend, 600_000_000);
    assert_eq!(f.admin.beneficiary_spend(&sponsor, r1).spend, 0);
    assert_eq!(f.core.get_stream(id1).withdrawn, 0);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(r1),
        0,
        "the rejected claim must not pay out"
    );
    // claimed + remaining == registered
    assert_eq!(
        f.admin.sponsor_period_spend(&sponsor).spend + (cap - 600_000_000),
        cap
    );

    // --- per-beneficiary cap: ample sponsor budget, same ledger ----------
    // Fresh env, so every address and key must be built against it too.
    let f = Fixture::setup_quiet();
    let sponsor = Address::generate(&f.env);
    let op = test_signer(&f.env, 12);
    let ben_cap = 600_000_000i128;
    register_op(&f, &sponsor, &op, 10 * cap, ben_cap, PROP_WINDOW);
    let recipient = Address::generate(&f.env);
    let ben = test_signer(&f.env, 60);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&recipient, &ben.public_key);
    let id = create_stream_for(&f, &recipient);
    f.advance_time(DAY);
    let deadline = f.env.ledger().timestamp() + DAY;

    assert!(matches!(
        relay_claim_for(
            &f,
            &sponsor,
            &recipient,
            &op,
            &ben,
            id,
            400_000_000,
            1,
            deadline
        ),
        Ok(Ok(()))
    ));
    // Same ledger, same beneficiary: each claim fits the stream and the
    // beneficiary's remaining cap, but the pair crosses the cap.
    let second = relay_claim_for(
        &f,
        &sponsor,
        &recipient,
        &op,
        &ben,
        id,
        400_000_000,
        2,
        deadline,
    );
    assert_eq!(
        coded_rejection(second),
        StreamError::BeneficiaryBudgetExceeded
    );
    assert_eq!(
        f.admin.beneficiary_spend(&sponsor, &recipient).spend,
        400_000_000
    );
    assert_eq!(f.core.get_stream(&id).withdrawn, 400_000_000);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&recipient),
        400_000_000
    );
}

/// A deactivated sponsor cannot be claimed against at any size, and the failed
/// attempts leave the allowance and the token balances untouched.
#[test]
fn deactivated_sponsor_cannot_be_claimed_against() {
    let f = Fixture::setup_quiet();
    let sponsor = Address::generate(&f.env);
    let op = test_signer(&f.env, 11);
    let ben = test_signer(&f.env, 22);
    let cap = 1_000_000_000i128;
    register_op(&f, &sponsor, &op, cap, cap, PROP_WINDOW);
    f.admin
        .mock_all_auths()
        .enroll_beneficiary(&f.recipient, &ben.public_key);
    let id = create_stream_for(&f, &f.recipient.clone());
    f.advance_time(DAY);
    let deadline = f.env.ledger().timestamp() + DAY;

    f.admin
        .mock_all_auths()
        .set_sponsor_active(&sponsor, &false);

    // Every size is refused while inactive, including one that fits the cap.
    for (nonce, amount) in [(1u64, 1i128), (2, 400_000_000), (3, cap)] {
        let res = relay_claim_for(
            &f,
            &sponsor,
            &f.recipient,
            &op,
            &ben,
            id,
            amount,
            nonce,
            deadline,
        );
        assert_eq!(coded_rejection(res), StreamError::SponsorInactive);
        assert_eq!(f.admin.sponsor_period_spend(&sponsor).spend, 0);
        assert_eq!(f.core.get_stream(&id).withdrawn, 0);
        assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.recipient), 0);
    }
    // The full allowance is still available: nothing was burned by refusals.
    assert_eq!(f.admin.sponsor_period_spend(&sponsor).spend + cap, cap);

    // Resuming lets the same claim through, and the ledger books it.
    f.admin.mock_all_auths().set_sponsor_active(&sponsor, &true);
    assert!(matches!(
        relay_claim_for(
            &f,
            &sponsor,
            &f.recipient,
            &op,
            &ben,
            id,
            400_000_000,
            4,
            deadline
        ),
        Ok(Ok(()))
    ));
    assert_eq!(f.admin.sponsor_period_spend(&sponsor).spend, 400_000_000);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        400_000_000
    );
    assert_eq!(
        f.admin.sponsor_period_spend(&sponsor).spend + (cap - 400_000_000),
        cap
    );
}
