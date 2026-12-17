#![allow(dead_code)] // test helpers for the moved families are exercised by the admin crate (#441)
//! Unit and property tests for StreamPay.
//!
//! Covers every edge case from the spec: withdrawal before start, at/after
//! end, cancelling fully-withdrawn and not-yet-started streams, topping up an
//! ended stream, sequential partial withdrawals, checked math under extreme
//! values, zero-duration/zero-amount rejection, reentrancy safety via a
//! malicious token contract, event payloads, an exhaustive accrual property
//! test over the pure rate function, the per-address discovery indexes
//! (append order, pagination, clamping, terminal streams), and `withdraw_max`
//! semantics. A dedicated section pins the withdraw/cancel race semantics
//! (same-ledger ordering, losing-call error codes). Fixed-seed Proptest
//! state-machine sequences exercise the funds invariants across creates,
//! top-ups, withdrawals, and cancellations.
#![cfg(test)]

// The crate is `no_std`, but the test build links std: the property-test
// model uses plain `Vec` and `format!`.
extern crate std;

use std::format;
use std::vec::Vec;

use proptest::{
    prelude::any,
    prop_assert, prop_assert_eq,
    test_runner::{Config as ProptestConfig, RngSeed, TestCaseError, TestRunner},
};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype,
    testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, Event as _, IntoVal, MuxedAddress, String as SdkString,
};

use crate::stream::{
    available_amount_at_segments, cancel_amounts_at_segments, streamed_amount_at,
    streamed_amount_at_segments, streamed_at, RateSegment,
};
use crate::test_client::StreamingPaymentsClient as Client;
use crate::{
    bond_shares, required_bond, Stream, StreamError, StreamInput, StreamPolicy, StreamStatus,
    StreamingPayments, MAX_DURATION_SECONDS,
};
use streampay_types::AdminAction;

// ---------------------------------------------------------------- fixtures --

const DAY: u64 = 24 * 60 * 60;
/// 1000 tokens with 7 decimals (default for SAC-issued assets in tests).
const DEPOSIT: i128 = 10_000_000_000;

/// A minimal but valid contract wasm. The upgrade tests upload it so that a
/// proposed `new_wasm_hash` really resolves in the test environment.
#[rustfmt::skip]
#[allow(dead_code)] // kept for the upgrade-path tests in the admin crate (#441)
pub(crate) const UPGRADE_WASM: &[u8] = &[
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x1b, 0x05, 0x60,
    0x03, 0x7e, 0x7e, 0x7e, 0x01, 0x7e, 0x60, 0x02, 0x7e, 0x7e, 0x01, 0x7e,
    0x60, 0x02, 0x7f, 0x7e, 0x00, 0x60, 0x01, 0x7e, 0x01, 0x7e, 0x60, 0x00,
    0x00, 0x02, 0x19, 0x04, 0x01, 0x6c, 0x01, 0x5f, 0x00, 0x00, 0x01, 0x6c,
    0x01, 0x30, 0x00, 0x01, 0x01, 0x6c, 0x01, 0x31, 0x00, 0x01, 0x01, 0x6c,
    0x01, 0x32, 0x00, 0x01, 0x03, 0x06, 0x05, 0x01, 0x02, 0x03, 0x03, 0x04,
    0x05, 0x03, 0x01, 0x00, 0x10, 0x06, 0x19, 0x03, 0x7f, 0x01, 0x41, 0x80,
    0x80, 0xc0, 0x00, 0x0b, 0x7f, 0x00, 0x41, 0x80, 0x80, 0xc0, 0x00, 0x0b,
    0x7f, 0x00, 0x41, 0x80, 0x80, 0xc0, 0x00, 0x0b, 0x07, 0x3b, 0x07, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x03, 0x70, 0x75, 0x74,
    0x00, 0x04, 0x03, 0x67, 0x65, 0x74, 0x00, 0x06, 0x03, 0x64, 0x65, 0x6c,
    0x00, 0x07, 0x01, 0x5f, 0x00, 0x08, 0x0a, 0x5f, 0x5f, 0x64, 0x61, 0x74,
    0x61, 0x5f, 0x65, 0x6e, 0x64, 0x03, 0x01, 0x0b, 0x5f, 0x5f, 0x68, 0x65,
    0x61, 0x70, 0x5f, 0x62, 0x61, 0x73, 0x65, 0x03, 0x02, 0x0a, 0xd5, 0x02,
    0x05, 0x66, 0x01, 0x01, 0x7f, 0x23, 0x80, 0x80, 0x80, 0x80, 0x00, 0x41,
    0x20, 0x6b, 0x22, 0x02, 0x24, 0x80, 0x80, 0x80, 0x80, 0x00, 0x20, 0x02,
    0x41, 0x10, 0x6a, 0x20, 0x00, 0x10, 0x85, 0x80, 0x80, 0x80, 0x00, 0x02,
    0x40, 0x20, 0x02, 0x29, 0x03, 0x10, 0xa7, 0x0d, 0x00, 0x20, 0x02, 0x29,
    0x03, 0x18, 0x21, 0x00, 0x20, 0x02, 0x20, 0x01, 0x10, 0x85, 0x80, 0x80,
    0x80, 0x00, 0x20, 0x02, 0x29, 0x03, 0x00, 0xa7, 0x0d, 0x00, 0x20, 0x00,
    0x20, 0x02, 0x29, 0x03, 0x08, 0x42, 0x01, 0x10, 0x80, 0x80, 0x80, 0x80,
    0x00, 0x1a, 0x20, 0x02, 0x41, 0x20, 0x6a, 0x24, 0x80, 0x80, 0x80, 0x80,
    0x00, 0x42, 0x02, 0x0f, 0x0b, 0x00, 0x00, 0x0b, 0x24, 0x01, 0x01, 0x7f,
    0x20, 0x00, 0x20, 0x01, 0x37, 0x03, 0x08, 0x20, 0x00, 0x20, 0x01, 0xa7,
    0x41, 0xff, 0x01, 0x71, 0x22, 0x02, 0x41, 0x0e, 0x47, 0x20, 0x02, 0x41,
    0xca, 0x00, 0x47, 0x71, 0xad, 0x37, 0x03, 0x00, 0x0b, 0x7b, 0x02, 0x01,
    0x7f, 0x01, 0x7e, 0x23, 0x80, 0x80, 0x80, 0x80, 0x00, 0x41, 0x20, 0x6b,
    0x22, 0x01, 0x24, 0x80, 0x80, 0x80, 0x80, 0x00, 0x20, 0x01, 0x41, 0x10,
    0x6a, 0x20, 0x00, 0x10, 0x85, 0x80, 0x80, 0x80, 0x00, 0x02, 0x40, 0x20,
    0x01, 0x29, 0x03, 0x10, 0xa7, 0x0d, 0x00, 0x42, 0x02, 0x21, 0x00, 0x02,
    0x40, 0x20, 0x01, 0x29, 0x03, 0x18, 0x22, 0x02, 0x42, 0x01, 0x10, 0x81,
    0x80, 0x80, 0x80, 0x00, 0x42, 0x01, 0x52, 0x0d, 0x00, 0x20, 0x01, 0x20,
    0x02, 0x42, 0x01, 0x10, 0x82, 0x80, 0x80, 0x80, 0x00, 0x10, 0x85, 0x80,
    0x80, 0x80, 0x00, 0x20, 0x01, 0x29, 0x03, 0x00, 0xa7, 0x0d, 0x01, 0x20,
    0x01, 0x29, 0x03, 0x08, 0x21, 0x00, 0x0b, 0x20, 0x01, 0x41, 0x20, 0x6a,
    0x24, 0x80, 0x80, 0x80, 0x80, 0x00, 0x20, 0x00, 0x0f, 0x0b, 0x00, 0x00,
    0x0b, 0x48, 0x01, 0x01, 0x7f, 0x23, 0x80, 0x80, 0x80, 0x80, 0x00, 0x41,
    0x10, 0x6b, 0x22, 0x01, 0x24, 0x80, 0x80, 0x80, 0x80, 0x00, 0x20, 0x01,
    0x20, 0x00, 0x10, 0x85, 0x80, 0x80, 0x80, 0x00, 0x02, 0x40, 0x20, 0x01,
    0x29, 0x03, 0x00, 0xa7, 0x45, 0x0d, 0x00, 0x00, 0x00, 0x0b, 0x20, 0x01,
    0x29, 0x03, 0x08, 0x42, 0x01, 0x10, 0x83, 0x80, 0x80, 0x80, 0x00, 0x1a,
    0x20, 0x01, 0x41, 0x10, 0x6a, 0x24, 0x80, 0x80, 0x80, 0x80, 0x00, 0x42,
    0x02, 0x0b, 0x02, 0x00, 0x0b, 0x00, 0x9f, 0x01, 0x0e, 0x63, 0x6f, 0x6e,
    0x74, 0x72, 0x61, 0x63, 0x74, 0x73, 0x70, 0x65, 0x63, 0x76, 0x30, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x70,
    0x75, 0x74, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x03, 0x6b, 0x65, 0x79, 0x00, 0x00, 0x00, 0x00, 0x11, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x76, 0x61, 0x6c, 0x00, 0x00,
    0x00, 0x00, 0x11, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x67, 0x65, 0x74, 0x00, 0x00,
    0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x6b,
    0x65, 0x79, 0x00, 0x00, 0x00, 0x00, 0x11, 0x00, 0x00, 0x00, 0x01, 0x00,
    0x00, 0x03, 0xe8, 0x00, 0x00, 0x00, 0x11, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x64, 0x65, 0x6c, 0x00, 0x00,
    0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x6b,
    0x65, 0x79, 0x00, 0x00, 0x00, 0x00, 0x11, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x1e, 0x11, 0x63, 0x6f, 0x6e, 0x74, 0x72, 0x61, 0x63, 0x74, 0x65, 0x6e,
    0x76, 0x6d, 0x65, 0x74, 0x61, 0x76, 0x30, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00, 0x00, 0x00, 0x77, 0x0e, 0x63, 0x6f,
    0x6e, 0x74, 0x72, 0x61, 0x63, 0x74, 0x6d, 0x65, 0x74, 0x61, 0x76, 0x30,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x72, 0x73, 0x76, 0x65,
    0x72, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x31, 0x2e, 0x38, 0x31,
    0x2e, 0x30, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08,
    0x72, 0x73, 0x73, 0x64, 0x6b, 0x76, 0x65, 0x72, 0x00, 0x00, 0x00, 0x35,
    0x32, 0x32, 0x2e, 0x30, 0x2e, 0x32, 0x23, 0x64, 0x66, 0x65, 0x38, 0x39,
    0x39, 0x62, 0x63, 0x31, 0x32, 0x63, 0x32, 0x32, 0x39, 0x37, 0x35, 0x35,
    0x31, 0x30, 0x36, 0x33, 0x65, 0x33, 0x30, 0x31, 0x35, 0x31, 0x66, 0x66,
    0x36, 0x35, 0x34, 0x66, 0x39, 0x37, 0x62, 0x38, 0x32, 0x65, 0x38, 0x2d,
    0x64, 0x69, 0x72, 0x74, 0x79, 0x00, 0x00, 0x00,
];

/// Minimal stand-in for the stream-admin contract: `set_admin_contract`
/// verifies the admin's `core_contract()` / `governor()` pairing views
/// before the one-shot wiring, so the fixture admin must be a real
/// contract answering those views (the fixture still plays the admin
/// role for `admin_apply` calls via mocked auth).
#[contract]
pub(crate) struct StubAdmin;

#[contractimpl]
impl StubAdmin {
    pub fn __constructor(env: Env, core: Address, governor: Address) {
        env.storage()
            .instance()
            .set(&soroban_sdk::Symbol::new(&env, "core"), &core);
        env.storage()
            .instance()
            .set(&soroban_sdk::Symbol::new(&env, "governor"), &governor);
    }

    pub fn core_contract(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&soroban_sdk::Symbol::new(&env, "core"))
            .unwrap()
    }

    pub fn governor(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&soroban_sdk::Symbol::new(&env, "governor"))
            .unwrap()
    }
}

pub(crate) struct Fixture {
    pub(crate) env: Env,
    pub(crate) token: Address,
    pub(crate) client: Client<'static>,
    pub(crate) sender: Address,
    pub(crate) recipient: Address,
    pub(crate) governor: Address,
    pub(crate) admin: Address,
}

impl Fixture {
    pub(crate) fn setup() -> Self {
        Self::setup_with_snapshot(true)
    }

    /// Like [`Fixture::setup`], but disables the SDK's test-snapshot capture.
    /// The error-surface matrix asserts through the branch trace, so a snapshot
    /// file per probe would be pure noise.
    pub(crate) fn setup_quiet() -> Self {
        Self::setup_with_snapshot(false)
    }

    fn setup_with_snapshot(capture_snapshots: bool) -> Self {
        let mut env = Env::default();
        env.set_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: capture_snapshots,
        });
        env.mock_all_auths();
        let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
        let token = sac.address();

        let sender = Address::generate(&env);
        let recipient = Address::generate(&env);
        let governor = Address::generate(&env);
        StellarAssetClient::new(&env, &token).mint(&sender, &(2 * DEPOSIT));

        // The constructor binds the treasury governor at "deploy" time.
        let contract_id = env.register(StreamingPayments, (governor.clone(),));
        let client = Client::new(&env, &contract_id);
        let admin = env.register(StubAdmin, (contract_id.clone(), governor.clone()));

        // Wire the admin contract address (issue #441 split) so admin_apply
        // paths can be exercised: the test fixture plays the admin role.
        client
            .mock_all_auths()
            .set_admin_contract(&governor, &admin);

        // The sender pre-approves the streaming contract to pull tokens for
        // create_stream / top_up (real SAC allowances; mocked auth does not
        // waive allowance amounts).
        StellarAssetClient::new(&env, &token).approve(
            &sender,
            &contract_id,
            &(10 * DEPOSIT),
            &1_000_000u32, // within the test env's max entry TTL
        );

        Fixture {
            env,
            token,
            client,
            sender,
            recipient,
            governor,
            admin,
        }
    }

    /// Creates a stream starting `start_in` seconds from now, lasting
    /// `duration` seconds, with the given deposit and cancelability.
    pub(crate) fn create_stream(
        &self,
        deposit: i128,
        start_in: u64,
        duration: u64,
        cancelable: bool,
    ) -> u64 {
        self.create_stream_with_oracle(deposit, start_in, duration, cancelable, false)
    }

    pub(crate) fn create_stream_with_oracle(
        &self,
        deposit: i128,
        start_in: u64,
        duration: u64,
        cancelable: bool,
        use_oracle: bool,
    ) -> u64 {
        let now = self.env.ledger().timestamp();
        self.client.mock_all_auths().create_stream_with_oracle(
            &self.sender,
            &self.recipient,
            &self.token,
            &deposit,
            &(now + start_in),
            &(now + start_in + duration),
            &cancelable,
            &use_oracle,
        )
    }

    pub(crate) fn advance_time(&self, seconds: u64) {
        self.env.ledger().with_mut(|li| li.timestamp += seconds);
    }

    /// Current ledger timestamp — the contract's only source of "now".
    pub(crate) fn ledger_time(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    /// Pin the ledger clock to an absolute timestamp. Models a read the
    /// frontend believes happened at a known ledger moment (as-of anchor).
    pub(crate) fn set_ledger_time(&self, timestamp: u64) {
        self.env.ledger().with_mut(|li| li.timestamp = timestamp);
    }

    /// Shift the ledger clock by signed seconds, saturating at zero. Lets a
    /// test run the ledger *behind* a client-supplied time to reproduce clock
    /// skew between `Date.now()` and `ledger().timestamp()`.
    pub(crate) fn offset_ledger_time(&self, offset: i64) {
        self.env.ledger().with_mut(|li| {
            li.timestamp = li.timestamp.saturating_add_signed(offset);
        });
    }

    /// Creates an address funded with `DEPOSIT` and pre-approved as a payer.
    #[allow(dead_code)] // used by the admin-crate test harness (#441)
    pub(crate) fn fund_payer(&self) -> Address {
        let payer = Address::generate(&self.env);
        let sac = StellarAssetClient::new(&self.env, &self.token);
        sac.mint(&payer, &DEPOSIT);
        sac.approve(&payer, &self.client.address, &(10 * DEPOSIT), &1_000_000u32);
        payer
    }
}

#[test]
fn withdraw_operation_order_matches_golden() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, DAY, true);
    f.advance_time(DAY);

    crate::cei_trace::begin();
    f.client.mock_all_auths().withdraw(&id, &DEPOSIT);
    let actual = crate::cei_trace::finish();

    assert_eq!(
        actual,
        include_str!("../test_orderings/withdraw.txt").trim_end()
    );
}

#[test]
fn withdraw_max_operation_order_matches_golden() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, DAY, true);
    f.advance_time(DAY);

    crate::cei_trace::begin();
    f.client.mock_all_auths().withdraw_max(&id);
    let actual = crate::cei_trace::finish();

    assert_eq!(
        actual,
        include_str!("../test_orderings/withdraw_max.txt").trim_end()
    );
}

#[test]
fn cancel_stream_operation_order_matches_golden() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 2 * DAY, true);
    f.advance_time(DAY);

    crate::cei_trace::begin();
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let actual = crate::cei_trace::finish();

    assert_eq!(
        actual,
        include_str!("../test_orderings/cancel_stream.txt").trim_end()
    );
}

#[test]
fn top_up_then_withdraw_operation_order_matches_golden() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, DAY, true);
    let top_up = DEPOSIT / 10;

    crate::cei_trace::begin();
    f.client.mock_all_auths().top_up(&id, &top_up);
    f.advance_time(DAY);
    f.client.mock_all_auths().withdraw(&id, &(DEPOSIT + top_up));
    let actual = crate::cei_trace::finish();

    assert_eq!(
        actual,
        include_str!("../test_orderings/top_up_then_withdraw.txt").trim_end()
    );
}

#[test]
fn pause_resume_operation_order_matches_golden() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
    f.advance_time(DAY);

    // Pause, then resume a day later so the resume leg shifts the window and
    // rewrites the stream: every state write lands before its event, and
    // neither leg moves tokens.
    crate::cei_trace::begin();
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    f.advance_time(DAY);
    f.client.mock_all_auths().resume_stream(&f.sender, &id);
    let actual = crate::cei_trace::finish();

    assert_eq!(
        actual,
        include_str!("../test_orderings/pause_resume.txt").trim_end()
    );
}

// ------------------------------------------------------------ creation ------

#[test]
fn create_stream_pulls_deposit_and_stores_state() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let id = f.create_stream(DEPOSIT, DAY, 30 * DAY, true);

    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.id, id);
    assert_eq!(stream.sender, f.sender);
    assert_eq!(stream.recipient, f.recipient);
    assert_eq!(stream.token, f.token);
    assert_eq!(stream.deposit, DEPOSIT);
    assert_eq!(stream.withdrawn, 0);
    assert_eq!(stream.start_time, now + DAY);
    assert_eq!(stream.end_time, now + DAY + 30 * DAY);
    assert!(stream.cancelable);
    assert_eq!(stream.status, StreamStatus::Active);

    // Deposit was pulled from the sender into the contract.
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        DEPOSIT
    );
}

#[test]
fn create_streams_creates_multiple_streams_and_pulls_funds_once() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let inputs = soroban_sdk::Vec::from_array(
        &f.env,
        [
            StreamInput {
                recipient: f.recipient.clone(),
                token: f.token.clone(),
                deposit_amount: DEPOSIT / 2,
                start_time: now,
                end_time: now + DAY,
                cancelable: true,
            },
            StreamInput {
                recipient: Address::generate(&f.env),
                token: f.token.clone(),
                deposit_amount: DEPOSIT / 2,
                start_time: now + DAY,
                end_time: now + 2 * DAY,
                cancelable: false,
            },
        ],
    );

    let ids = f.client.mock_all_auths().create_streams(&f.sender, &inputs);
    assert_eq!(ids.len(), 2);
    let batch_event = crate::StreamsCreated {
        sender: f.sender.clone(),
        stream_ids: ids.clone(),
    };
    let created_event = |index: u32| {
        let input = inputs.get(index).unwrap();
        crate::StreamCreated {
            stream_id: ids.get(index).unwrap(),
            sender: f.sender.clone(),
            recipient: input.recipient.clone(),
            token: input.token.clone(),
            deposit: input.deposit_amount,
            start_time: input.start_time,
            end_time: input.end_time,
            cancelable: input.cancelable,
        }
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [
            created_event(0).to_xdr(&f.env, &f.client.address),
            created_event(1).to_xdr(&f.env, &f.client.address),
            batch_event.to_xdr(&f.env, &f.client.address),
        ]
    );
    assert_eq!(ids.get(0), Some(1));
    assert_eq!(ids.get(1), Some(2));
    assert_eq!(
        f.client.mock_all_auths().get_stream(&1).deposit,
        DEPOSIT / 2
    );
    assert_eq!(
        f.client.mock_all_auths().get_stream(&2).deposit,
        DEPOSIT / 2
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        DEPOSIT
    );
    assert_eq!(
        f.client
            .mock_all_auths()
            .sender_streams(&f.sender, &0, &50)
            .len(),
        2
    );
}

#[test]
fn create_streams_groups_token_pulls_by_asset() {
    let f = Fixture::setup();
    let other_token = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env))
        .address();
    StellarAssetClient::new(&f.env, &other_token).mint(&f.sender, &DEPOSIT);
    StellarAssetClient::new(&f.env, &other_token).approve(
        &f.sender,
        &f.client.address,
        &DEPOSIT,
        &1_000_000u32,
    );
    let now = f.env.ledger().timestamp();
    let inputs = soroban_sdk::Vec::from_array(
        &f.env,
        [
            StreamInput {
                recipient: f.recipient.clone(),
                token: f.token.clone(),
                deposit_amount: DEPOSIT / 2,
                start_time: now,
                end_time: now + DAY,
                cancelable: true,
            },
            StreamInput {
                recipient: Address::generate(&f.env),
                token: other_token.clone(),
                deposit_amount: DEPOSIT / 2,
                start_time: now,
                end_time: now + DAY,
                cancelable: false,
            },
        ],
    );

    let ids = f.client.mock_all_auths().create_streams(&f.sender, &inputs);
    assert_eq!(ids.len(), 2);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        DEPOSIT / 2
    );
    assert_eq!(
        TokenClient::new(&f.env, &other_token).balance(&f.client.address),
        DEPOSIT / 2
    );
}

#[test]
fn create_streams_rejects_mixed_valid_invalid_batch_atomically() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let inputs = soroban_sdk::Vec::from_array(
        &f.env,
        [
            StreamInput {
                recipient: f.recipient.clone(),
                token: f.token.clone(),
                deposit_amount: DEPOSIT / 2,
                start_time: now,
                end_time: now + DAY,
                cancelable: true,
            },
            StreamInput {
                recipient: Address::generate(&f.env),
                token: f.token.clone(),
                deposit_amount: 0,
                start_time: now,
                end_time: now + DAY,
                cancelable: false,
            },
        ],
    );

    let err = f
        .client
        .mock_all_auths()
        .try_create_streams(&f.sender, &inputs)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ZeroAmount);
    assert_eq!(f.client.mock_all_auths().total_streams(), 0);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        0
    );
    assert!(f
        .client
        .mock_all_auths()
        .sender_streams(&f.sender, &0, &50)
        .is_empty());
}

#[test]
fn create_streams_accepts_empty_batch_without_creating_streams() {
    let f = Fixture::setup();
    let ids = f
        .client
        .mock_all_auths()
        .create_streams(&f.sender, &soroban_sdk::Vec::new(&f.env));
    assert!(ids.is_empty());
    assert_eq!(f.client.mock_all_auths().total_streams(), 0);
}

#[test]
fn create_streams_rejects_rate_math_overflow_atomically() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let inputs = soroban_sdk::Vec::from_array(
        &f.env,
        [StreamInput {
            recipient: f.recipient.clone(),
            token: f.token.clone(),
            deposit_amount: i128::MAX,
            start_time: now,
            end_time: now + 3,
            cancelable: false,
        }],
    );

    let err = f
        .client
        .mock_all_auths()
        .try_create_streams(&f.sender, &inputs)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::MathOverflow);
    assert_eq!(f.client.mock_all_auths().total_streams(), 0);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        0
    );
}

#[test]
fn create_stream_rejects_zero_and_negative_amounts() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    for deposit in [0i128, -1] {
        let err = f
            .client
            .mock_all_auths()
            .try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &deposit,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
            )
            .unwrap_err()
            .unwrap();
        assert_eq!(err, StreamError::ZeroAmount);
    }
}

#[test]
fn create_stream_rejects_zero_duration() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let err = f
        .client
        .mock_all_auths()
        .try_create_stream(
            &f.sender,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &(now + DAY),
            &(now + DAY), // end == start
            &false,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InvalidTimeRange);
}

#[test]
fn create_stream_rejects_inverted_time_range() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let err = f
        .client
        .mock_all_auths()
        .try_create_stream(
            &f.sender,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &(now + 2 * DAY),
            &(now + DAY), // end before start
            &false,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InvalidTimeRange);
}

#[test]
fn create_stream_rejects_start_time_in_the_past() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    f.advance_time(DAY);
    let err = f
        .client
        .mock_all_auths()
        .try_create_stream(
            &f.sender,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &now, // in the past relative to the new ledger time
            &(now + 2 * DAY),
            &false,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StartTimeInPast);
}

#[test]
fn create_stream_allows_start_time_exactly_now() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let id = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &DEPOSIT,
        &now,
        &(now + DAY),
        &false,
    );
    assert_eq!(f.client.mock_all_auths().available(&id), 0);
}

#[test]
fn create_stream_rejects_duration_over_max() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    // 100 years + 1 second: rejected.
    let err = f
        .client
        .mock_all_auths()
        .try_create_stream(
            &f.sender,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &now,
            &(now + MAX_DURATION_SECONDS + 1),
            &false,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::DurationTooLong);

    // Exactly 100 years: accepted.
    let id = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &DEPOSIT,
        &now,
        &(now + MAX_DURATION_SECONDS),
        &false,
    );
    assert!(id >= 1);
}

#[test]
fn create_stream_stores_correct_duration() {
    // Kills mutant: lib.rs:92 (replace - with + in duration calculation)
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let start = now + DAY;
    let end = now + DAY + 10 * DAY;
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.start_time, start);
    assert_eq!(stream.end_time, end);
    // The duration should be end - start, not end + start
    assert_eq!(stream.duration(), end - start);
    assert_eq!(stream.duration(), 10 * DAY);
}

#[test]
fn create_stream_rejects_deposit_that_overflows_rate_math() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    // Worst-case product (deposit * duration) would exceed u128.
    let deposit = i128::MAX;
    let duration = 2 * 365 * DAY;
    let err = f
        .client
        .mock_all_auths()
        .try_create_stream(
            &f.sender,
            &f.recipient,
            &f.token,
            &deposit,
            &now,
            &(now + duration),
            &false,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::MathOverflow);
}

#[test]
fn create_stream_accepts_exact_capacity_boundary() {
    // Kills mutant: stream.rs:109 (replace > with >= in validate_capacity)
    // The function uses > to reject when deposit exceeds capacity.
    // At the exact boundary (deposit == capacity), it should be accepted.
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    // Use a deposit that exactly equals u128::MAX / duration
    // but small enough to fit within the test allowance
    let duration = 1000u64;
    let deposit = (u128::MAX / (duration as u128)) as i128;

    // Increase allowance to handle the large deposit
    StellarAssetClient::new(&f.env, &f.token).approve(
        &f.sender,
        &f.client.address,
        &deposit,
        &1_000_000u32,
    );
    StellarAssetClient::new(&f.env, &f.token).mint(&f.sender, &deposit);

    let id = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &deposit,
        &now,
        &(now + duration),
        &false,
    );
    assert!(id >= 1);
    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.deposit, deposit);
}

#[test]
fn create_stream_rejects_sender_without_balance_or_allowance() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    // A fresh sender with no tokens and no allowance cannot fund a stream.
    let broke = Address::generate(&f.env);
    assert!(f
        .client
        .mock_all_auths()
        .try_create_stream(
            &broke,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &(now + DAY),
            &(now + 2 * DAY),
            &false,
        )
        .is_err());
    // No stream leaked from the failed creation (ids start at 1).
    assert!(f.client.mock_all_auths().try_get_stream(&1).is_err());
}

// ------------------------------------------------- accrual & withdrawal -----

#[test]
fn withdraw_before_start_returns_zero_and_reverts() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 30 * DAY, false);

    assert_eq!(f.client.mock_all_auths().available(&id), 0);
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&id, &1000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::AmountExceedsAvailable);
}

#[test]
fn withdraw_at_exact_start_is_zero() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 30 * DAY, false);
    f.advance_time(DAY); // now == start_time; half-open [start, end) window
    assert_eq!(f.client.mock_all_auths().available(&id), 0);
}

#[test]
fn withdraw_accrues_linearly() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    f.advance_time(2 * DAY); // 1 day elapsed of 10
    assert_eq!(f.client.mock_all_auths().available(&id), DEPOSIT / 10);

    f.advance_time(4 * DAY); // 5 days elapsed
    assert_eq!(f.client.mock_all_auths().available(&id), DEPOSIT / 2);
}

#[test]
fn withdraw_exact_amount_at_end_drains_stream() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    f.advance_time(11 * DAY); // past end
    assert_eq!(f.client.mock_all_auths().available(&id), DEPOSIT);

    f.client.mock_all_auths().withdraw(&id, &DEPOSIT);
    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.withdrawn, DEPOSIT);
    assert_eq!(stream.status, StreamStatus::Depleted);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        0
    );
}

#[test]
fn withdraw_after_end_allows_full_remaining_balance() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(100 * DAY); // way past end
    assert_eq!(f.client.mock_all_auths().available(&id), DEPOSIT);
}

#[test]
fn withdraw_reverts_if_amount_exceeds_available() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(2 * DAY); // one day accrued
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&id, &(DEPOSIT / 10 + 1))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::AmountExceedsAvailable);
    // State unchanged after the failed withdrawal.
    assert_eq!(f.client.mock_all_auths().available(&id), DEPOSIT / 10);
}

#[test]
fn withdraw_rejects_zero_amount() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(2 * DAY);
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&id, &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ZeroAmount);
}

#[test]
fn multiple_partial_withdrawals_in_sequence() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    // Elapsed 1 day: accrue 1/10, withdraw half of it.
    f.advance_time(2 * DAY);
    assert_eq!(f.client.mock_all_auths().available(&id), DEPOSIT / 10);
    let first = DEPOSIT / 20;
    f.client.mock_all_auths().withdraw(&id, &first);

    // Elapsed 2 days: streamed 2/10, available = 2/10 - 1/20 = 3/20.
    f.advance_time(DAY);
    let second = f.client.mock_all_auths().available(&id);
    assert_eq!(second, 3 * DEPOSIT / 20);
    f.client.mock_all_auths().withdraw(&id, &second);

    // Past the end: everything left is withdrawable in one go.
    f.advance_time(20 * DAY);
    let withdrawn_total = first + second;
    let rest = f.client.mock_all_auths().available(&id);
    assert_eq!(rest, DEPOSIT - withdrawn_total);
    f.client.mock_all_auths().withdraw(&id, &rest);

    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Depleted);
    // Every unit accounted for: recipient got everything, contract is empty.
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        0
    );
}

#[test]
fn withdraw_fails_without_recipient_authorization() {
    // An attacker "signs" a withdraw call; the contract requires the stream
    // recipient's authorization, which was not granted.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(2 * DAY);

    let attacker = Address::generate(&f.env);
    f.env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &f.client.address,
            fn_name: "withdraw",
            args: (id, 1_000i128).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(f.client.try_withdraw(&id, &1_000).is_err());
}

#[test]
fn withdraw_on_cancelled_stream_reverts() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
    f.advance_time(2 * DAY);
    f.client.mock_all_auths().cancel_stream(&f.recipient, &id); // recipient cancels (cancelable)
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&id, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
    assert_eq!(f.client.mock_all_auths().available(&id), 0);
}

#[test]
fn withdraw_unknown_stream_reverts() {
    let f = Fixture::setup();
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&999, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotFound);
}

// ------------------------------------------------------------ cancellation --

#[test]
fn cancel_by_sender_refunds_remainder_and_pays_accrued() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(3 * DAY); // 2 days elapsed of 10

    f.client.mock_all_auths().cancel_stream(&f.sender, &id);

    let accrued = DEPOSIT / 5;
    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Cancelled);
    assert_eq!(stream.withdrawn, accrued); // recipient payout recorded
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        accrued
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT - accrued // fixture headroom + refund
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        0
    );
}

#[test]
fn cancel_before_start_refunds_everything_to_sender() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    // No time passes: nothing accrued.
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.recipient), 0);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT // headroom + full refund
    );
    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Cancelled);
    assert_eq!(stream.withdrawn, 0);
}

#[test]
fn cancel_after_end_pays_recipient_everything() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(50 * DAY); // fully accrued, never withdrawn
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT
    ); // headroom only
}

#[test]
fn cancel_fully_withdrawn_stream_reverts() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(20 * DAY);
    f.client.mock_all_auths().withdraw(&id, &DEPOSIT);
    assert_eq!(
        f.client.mock_all_auths().get_stream(&id).status,
        StreamStatus::Depleted
    );

    let err = f
        .client
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
}

#[test]
fn cancel_twice_reverts() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let err = f
        .client
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
}

#[test]
fn recipient_cannot_cancel_non_cancelable_stream() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let err = f
        .client
        .mock_all_auths()
        .try_cancel_stream(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotCancellable);
    assert_eq!(
        f.client.mock_all_auths().get_stream(&id).status,
        StreamStatus::Active
    );
}

#[test]
fn recipient_can_cancel_cancelable_stream() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);
    f.advance_time(2 * DAY); // 1 day elapsed
    f.client.mock_all_auths().cancel_stream(&f.recipient, &id);
    assert_eq!(
        f.client.mock_all_auths().get_stream(&id).status,
        StreamStatus::Cancelled
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT / 10
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT - DEPOSIT / 10 // headroom + refund
    );
}

#[test]
fn third_party_cannot_cancel_any_stream() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true); // even if cancelable
    let err = f
        .client
        .mock_all_auths()
        .try_cancel_stream(&Address::generate(&f.env), &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);
}

#[test]
fn cancel_at_exact_start_pays_sender_everything() {
    // Cancelling at exactly start_time: accrued = 0, sender gets everything,
    // no zero-value transfers to the recipient.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(DAY); // now == start
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT // headroom + full refund
    );
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.recipient), 0);
}

#[test]
fn elapsed_after_end_returns_full_duration() {
    // Kills mutant: stream.rs:97 (replace - with + in elapsed_seconds)
    // When now >= end_time, elapsed should be end_time - start_time, not end_time + start_time
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false); // starts now
    f.advance_time(20 * DAY); // well past end_time

    // At this point, the full duration should have elapsed
    // If the mutant changed - to +, elapsed would be wildly wrong
    let stream = f.client.mock_all_auths().get_stream(&id);
    let available = f.client.mock_all_auths().available(&id);
    assert_eq!(available, DEPOSIT); // full deposit available
    assert_eq!(stream.deposit, DEPOSIT);
}

#[test]
fn cancel_with_zero_recipient_amount_skips_transfer() {
    // Kills mutant: lib.rs:263 (replace > with >= in recipient_amount check)
    // Cancelling before start yields recipient_amount = 0, which should not trigger a transfer.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    // Cancel immediately (before start_time) - recipient gets 0
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);

    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Cancelled);
    assert_eq!(stream.withdrawn, 0);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.recipient), 0);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT // headroom + full refund
    );
}

#[test]
fn cancel_with_zero_sender_amount_skips_transfer() {
    // Kills mutant: lib.rs:270 (replace > with >= in sender_amount check)
    // Cancelling after end yields sender_amount = 0, which should not trigger a transfer.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(50 * DAY); // fully accrued
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);

    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Cancelled);
    assert_eq!(stream.withdrawn, DEPOSIT);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT // headroom only, no refund
    );
}

// ------------------------------------- withdraw/cancel race semantics -------
//
// Pinned semantics for the withdraw (recipient) / cancel_stream (sender)
// race. Each invocation runs to completion (CEI) before the next begins, even
// within a single ledger: last write wins in execution order, the losing call
// observes the post-write state, and the loser's error is always
// StreamNotActive (code 5) — no dedicated race code exists. Race table:
// docs/ARCHITECTURE.md §6.1; rustdoc on `withdraw` / `cancel_stream`.

#[test]
fn race_withdraw_then_cancel_splits_only_the_remainder() {
    // Partial withdraw first: the cancel pays the recipient the rest of the
    // accrued balance and refunds the sender the unaccrued remainder.
    // Conservation: the recipient ends with exactly `streamed` at cancel
    // time, regardless of how many withdrawals preceded the cancel.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(3 * DAY); // 2 of 10 days elapsed → streamed = DEPOSIT / 5

    let accrued = DEPOSIT / 5;
    let first = DEPOSIT / 10; // partial withdrawal
    f.client.mock_all_auths().withdraw(&id, &first);

    f.client.mock_all_auths().cancel_stream(&f.sender, &id);

    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Cancelled);
    // The cancel recorded only the *remaining* accrued amount.
    assert_eq!(stream.withdrawn, accrued);
    // Recipient total = first + (accrued - first) = accrued.
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        accrued
    );
    // Sender = unspent headroom (DEPOSIT) + refund (DEPOSIT - accrued).
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT + (DEPOSIT - accrued)
    );
    // Contract empty: nothing lost, nothing double-paid by the overlap.
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        0
    );
    assert_eq!(f.client.mock_all_auths().available(&id), 0);
}

#[test]
fn race_withdraw_max_then_cancel_reverts_stream_not_active() {
    // Full withdrawal first (drains to Depleted): the cancel loses the race
    // and reverts with StreamNotActive (#5); nothing else moves.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(20 * DAY); // fully accrued
    f.client.mock_all_auths().withdraw_max(&id);

    let err = f
        .client
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
    assert_eq!(err.code(), 5);

    // State and balances unchanged by the losing call.
    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Depleted);
    assert_eq!(stream.withdrawn, DEPOSIT);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT // headroom only; the losing cancel refunded nothing
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        0
    );
}

#[test]
fn race_cancel_then_withdraw_reverts_stream_not_active() {
    // Cancel first: the withdraw loses the race and reverts with
    // StreamNotActive (#5), leaving the cancelled balances untouched.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(3 * DAY); // 2 of 10 days elapsed
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);

    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&id, &(DEPOSIT / 10))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
    assert_eq!(err.code(), 5);

    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Cancelled);
    assert_eq!(stream.withdrawn, DEPOSIT / 5); // cancel payout only
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT / 5
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT - DEPOSIT / 5 // headroom + refund
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        0
    );
}

#[test]
fn race_cancel_then_withdraw_max_reverts_stream_not_active() {
    // `withdraw_max` loses the same race as `withdraw`: same code, same
    // rollback guarantee.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(3 * DAY);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);

    let err = f
        .client
        .mock_all_auths()
        .try_withdraw_max(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
    assert_eq!(err.code(), 5);
    assert_eq!(f.client.mock_all_auths().available(&id), 0);
}

#[test]
fn race_same_ledger_timestamp_cancel_wins() {
    // Both calls land at the same ledger timestamp with no time advance in
    // between: execution order alone decides. The cancel executes first, so
    // the withdraw observes Cancelled and reverts — the race is strictly
    // serial, never interleaved.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(3 * DAY);
    let t = f.env.ledger().timestamp();

    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&id, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
    assert_eq!(err.code(), 5);
    assert_eq!(f.env.ledger().timestamp(), t); // same ledger: no time passed
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT / 5
    );
}

// ------------------------------------------------------------ top-up --------

#[test]
fn top_up_increases_deposit_and_accrual_pro_rata() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    // Elapsed 2 days: 2/10 accrued.
    f.advance_time(3 * DAY);
    assert_eq!(f.client.mock_all_auths().available(&id), DEPOSIT / 5);

    let top_up = DEPOSIT / 2;
    f.client.mock_all_auths().top_up(&id, &top_up);

    // Accrual stays linear over the original window; the deposit grew, so the
    // available amount jumps to 2/10 of the new deposit.
    let new_deposit = DEPOSIT + top_up;
    assert_eq!(
        f.client.mock_all_auths().available(&id),
        new_deposit * 2 / 10
    );

    let stream = f.client.mock_all_auths().get_stream(&id);
    assert_eq!(stream.deposit, new_deposit);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        new_deposit
    );
}

#[test]
fn top_up_after_end_fully_withdrawable() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(20 * DAY);

    let extra = DEPOSIT / 2;
    f.client.mock_all_auths().top_up(&id, &extra);
    f.client.mock_all_auths().withdraw(&id, &(DEPOSIT + extra));
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT + extra
    );
}

#[test]
fn top_up_rejected_on_cancelled_stream() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let err = f
        .client
        .mock_all_auths()
        .try_top_up(&id, &1000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
}

#[test]
fn top_up_rejected_on_depleted_stream() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(20 * DAY);
    f.client.mock_all_auths().withdraw(&id, &DEPOSIT);
    let err = f
        .client
        .mock_all_auths()
        .try_top_up(&id, &1000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
}

#[test]
fn top_up_rejects_zero_amount() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let err = f
        .client
        .mock_all_auths()
        .try_top_up(&id, &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ZeroAmount);
}

#[test]
fn top_up_rejects_amount_that_would_overflow_rate_math() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let err = f
        .client
        .mock_all_auths()
        .try_top_up(&id, &i128::MAX)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::MathOverflow);
    // Deposit unchanged.
    assert_eq!(f.client.mock_all_auths().get_stream(&id).deposit, DEPOSIT);
}

// ------------------------------------------------------------ reentrancy ----

/// A SEP-41 token whose `transfer` reenters the streaming contract to attempt
/// a second withdrawal while the first payout is in flight. Demonstrates that
/// effects-before-interactions (CEI) prevents double-spending.
#[contract]
struct MaliciousToken;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct Attack {
    target: Address,
    stream_id: u64,
    amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum MaliciousKey {
    Attack,
}

#[contractimpl]
impl MaliciousToken {
    pub fn mint(env: Env, _to: Address, _amount: i128) {
        // Balances are fictional; the point of this token is the reentry hook.
        let _ = env;
    }

    /// Arms the trap: the next `transfer` out of `target` (the streaming
    /// contract) reenters `target.withdraw(stream_id, amount)`.
    pub fn arm(env: Env, target: Address, stream_id: u64, amount: i128) {
        env.storage().temporary().set(
            &MaliciousKey::Attack,
            &Some(Attack {
                target,
                stream_id,
                amount,
            }),
        );
    }

    // --- SEP-41 TokenInterface surface (used by TokenClient) ---

    pub fn transfer(env: Env, from: Address, _to: MuxedAddress, _amount: i128) {
        let attack: Option<Attack> = env
            .storage()
            .temporary()
            .get(&MaliciousKey::Attack)
            .unwrap_or(None);
        if let Some(a) = attack {
            if a.target == from {
                // Disarm first, then reenter. The streaming contract has
                // already persisted the recipient's payout, so this inner
                // withdrawal must fail with AmountExceedsAvailable.
                env.storage().temporary().remove(&MaliciousKey::Attack);
                let inner = crate::test_client::StreamingPaymentsClient::new(&env, &a.target);
                let _ = inner.try_withdraw(&a.stream_id, &a.amount);
            }
        }
    }

    pub fn transfer_from(env: Env, _spender: Address, _from: Address, _to: Address, _amount: i128) {
        env.storage().temporary().remove(&MaliciousKey::Attack);
    }

    pub fn allowance(_env: Env, _from: Address, _spender: Address) -> i128 {
        i128::MAX
    }

    pub fn approve(
        _env: Env,
        _from: Address,
        _spender: Address,
        _amount: i128,
        _live_until_ledger: u32,
    ) {
    }

    pub fn balance(_env: Env, _id: Address) -> i128 {
        0
    }

    pub fn burn(_env: Env, _from: Address, _amount: i128) {}

    pub fn burn_from(_env: Env, _spender: Address, _from: Address, _amount: i128) {}

    pub fn decimals(_env: Env) -> u32 {
        7
    }

    pub fn name(env: Env) -> SdkString {
        SdkString::from_str(&env, "Evil Token")
    }

    pub fn symbol(env: Env) -> SdkString {
        SdkString::from_str(&env, "EVIL")
    }
}

// ------------------------------------------------- treasury reentrancy ----

/// A SEP-41 token whose `transfer` reenters `withdraw_treasury` while the
/// treasury payout is in flight: the accounting was already persisted (CEI),
/// so the inner call must fail with `InsufficientTreasuryBalance` and the
/// outer withdrawal pays exactly once.
#[contract]
struct ReentrantTreasuryToken;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct TreasuryAttack {
    target: Address,
    token: Address,
    governor: Address,
    amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum TreasuryAttackKey {
    Armed,
}

#[contractimpl]
impl ReentrantTreasuryToken {
    pub fn arm(env: Env, target: Address, token: Address, governor: Address, amount: i128) {
        env.storage().temporary().set(
            &TreasuryAttackKey::Armed,
            &Some(TreasuryAttack {
                target,
                token,
                governor,
                amount,
            }),
        );
    }

    // --- SEP-41 TokenInterface surface ---

    pub fn transfer(env: Env, from: Address, _to: MuxedAddress, _amount: i128) {
        let attack: Option<TreasuryAttack> = env
            .storage()
            .temporary()
            .get(&TreasuryAttackKey::Armed)
            .unwrap_or(None);
        if let Some(a) = attack {
            if a.target == from {
                // Disarm first, then reenter. The treasury accounting has
                // already been updated, so the inner withdrawal must fail.
                env.storage().temporary().remove(&TreasuryAttackKey::Armed);
                let inner = crate::test_client::StreamingPaymentsClient::new(&env, &a.target);
                let _ = inner.try_withdraw_treasury(&a.governor, &a.token, &a.governor, &a.amount);
            }
        }
    }

    pub fn transfer_from(env: Env, _spender: Address, _from: Address, _to: Address, _amount: i128) {
        env.storage().temporary().remove(&TreasuryAttackKey::Armed);
    }

    pub fn allowance(_env: Env, _from: Address, _spender: Address) -> i128 {
        i128::MAX
    }

    pub fn approve(
        _env: Env,
        _from: Address,
        _spender: Address,
        _amount: i128,
        _live_until_ledger: u32,
    ) {
    }

    pub fn balance(_env: Env, _id: Address) -> i128 {
        0
    }

    pub fn burn(_env: Env, _from: Address, _amount: i128) {}

    pub fn burn_from(_env: Env, _spender: Address, _from: Address, _amount: i128) {}

    pub fn decimals(_env: Env) -> u32 {
        7
    }

    pub fn name(env: Env) -> SdkString {
        SdkString::from_str(&env, "Reentrant Token")
    }

    pub fn symbol(env: Env) -> SdkString {
        SdkString::from_str(&env, "REENT")
    }
}

// ------------------------------------------------------------ property test -

/// Property: `streamed_at` is bounded by [0, deposit], monotonic
/// non-decreasing in elapsed time, matches the exact floor ratio, and caps at
/// `deposit` beyond the window. Exhaustive over small (deposit, duration)
/// pairs and sampled elapsed points; extreme values handled without panic.
#[test]
fn property_accrual_is_monotonic_and_conservation_holds() {
    let deposits: [i128; 6] = [1, 7, 1_000, 123_456_789, i128::MAX / 4, i128::MAX];
    let durations: [u64; 6] = [1, 2, 3, 10, 1_000, u64::MAX / 8];

    for deposit in deposits {
        for duration in durations {
            // Streams that would overflow the rate product are rejected at
            // creation; the pure fn must report MathOverflow, never panic.
            if (deposit as u128).checked_mul(duration as u128).is_none() {
                assert_eq!(
                    streamed_at(deposit, duration, duration).unwrap_err(),
                    StreamError::MathOverflow
                );
                continue;
            }

            // Sampled elapsed points, ascending. Duplicates are fine: the
            // monotonic property uses a non-strict inequality.
            let mut points = [
                0u64,
                1,
                2,
                3,
                duration / 3,
                duration / 2,
                (duration * 2) / 3,
                duration.saturating_sub(1),
                duration,
            ];
            points.sort_unstable();

            let mut prev: i128 = 0;
            // Short windows (duration 1 or 2) never reach the larger fixed
            // samples; those would push the product past u128 for huge
            // deposits and the pure fn rightly reports MathOverflow.
            for elapsed in points.into_iter().filter(|&elapsed| elapsed <= duration) {
                let streamed = streamed_at(deposit, duration, elapsed).unwrap();
                // Bounds.
                assert!((0..=deposit).contains(&streamed));
                // Monotonic non-decreasing in elapsed.
                assert!(streamed >= prev, "accrual decreased at elapsed={elapsed}");
                // Floor semantics: exactly deposit * elapsed / duration,
                // capped at the deposit for elapsed beyond the window.
                let exact =
                    ((deposit as u128 * elapsed as u128) / duration as u128).min(deposit as u128);
                assert_eq!(streamed as u128, exact);
                prev = streamed;
            }
            // At and beyond full duration: capped at deposit. The beyond
            // sample is only asserted when its product fits — the pure fn
            // conservatively reports MathOverflow otherwise (unreachable for
            // real streams, whose capacity is validated at creation).
            assert_eq!(streamed_at(deposit, duration, duration).unwrap(), deposit);
            let beyond = duration.saturating_add(1_000_000);
            if (deposit as u128).checked_mul(beyond as u128).is_some() {
                assert_eq!(streamed_at(deposit, duration, beyond).unwrap(), deposit);
            }
        }
    }
}

/// Degenerate inputs to the pure rate function never panic.
#[test]
fn streamed_at_handles_degenerate_inputs() {
    assert_eq!(streamed_at(0, 10, 5).unwrap(), 0);
    assert_eq!(streamed_at(-5, 10, 5).unwrap(), 0);
    assert_eq!(streamed_at(100, 0, 5).unwrap(), 0);
    assert_eq!(streamed_at(100, 10, 0).unwrap(), 0);
    // i128::MAX deposit with duration 1: exact, no overflow.
    assert_eq!(streamed_at(i128::MAX, 1, 1).unwrap(), i128::MAX);
    // Overflow case: deposit * elapsed exceeds u128.
    assert_eq!(
        streamed_at(i128::MAX, 3, 3).unwrap_err(),
        StreamError::MathOverflow
    );
}

/// Boundary matrix for the pure `streamed_at` arithmetic (ADR 0004 floor
/// per-second accrual, ADR 0005 pure `streamed_at`). Each row pins one
/// extreme: `Ok(v)` = exact floored/capped value, `Err(MathOverflow)` =
/// `deposit * elapsed` exceeds `u128` (revert, never wrap or saturate).
#[test]
fn streamed_at_boundary_matrix() {
    type Row = (&'static str, i128, u64, u64, Result<i128, StreamError>);
    const M: u64 = u64::MAX;
    const OVF: Result<i128, StreamError> = Err(StreamError::MathOverflow);
    let rows: [Row; 14] = [
        // Zero rate: nothing ever accrues.
        ("zero rate", 0, 10, 5, Ok(0)),
        // Non-positive deposits are treated as a zero rate, not an error.
        ("negative deposit", i128::MIN, 10, 5, Ok(0)),
        // Max rate, duration 1: product fits u128, exact full deposit.
        ("max rate", i128::MAX, 1, 1, Ok(i128::MAX)),
        // Max rate, elapsed 2: product 2^128-2 still fits; cap at deposit.
        (
            "max rate capped past window",
            i128::MAX,
            1,
            2,
            Ok(i128::MAX),
        ),
        // Largest fitting product is floored, not rounded up (ADR 0004).
        ("max rate floored", i128::MAX, 4, 2, Ok(i128::MAX / 2)),
        // Product exceeds u128: reverts with MathOverflow.
        ("i128 product overflow", i128::MAX, 3, 3, OVF),
        ("i128 product overflow, huge elapsed", i128::MAX, 1, 3, OVF),
        // Zero duration: no window, no accrual (and no divide-by-zero).
        ("zero duration", 100, 0, 5, Ok(0)),
        // Max duration, full elapsed: exactly the deposit.
        ("max duration full", 100, M, M, Ok(100)),
        // Max duration, one second short: floors to deposit - 1.
        ("max duration one short", 100, M, M - 1, Ok(99)),
        // Zero elapsed: nothing accrued even with extreme deposit.
        ("zero elapsed", i128::MAX, M, 0, Ok(0)),
        // Elapsed far beyond duration: capped at deposit when product fits.
        ("far past end", 1, 1, M, Ok(1)),
        // Same, but the product overflows u128: reverts.
        ("far past end overflow", i128::MAX, 1, M, OVF),
        // Plain mid-window floor: 7 * 1 / 3 = 2.
        ("floor mid window", 7, 3, 1, Ok(2)),
    ];
    for (name, deposit, duration, elapsed, expected) in rows {
        assert_eq!(
            streamed_at(deposit, duration, elapsed),
            expected,
            "row: {name}"
        );
    }
}

/// Boundary matrix for the timestamp window feeding `streamed_at`:
/// `(name, now, start, end, deposit, expected accrued)`.
#[test]
fn streamed_amount_window_boundary_matrix() {
    use crate::stream::elapsed_seconds_at;
    const M: u64 = u64::MAX;
    let rows: [(&str, u64, u64, u64, i128, i128); 8] = [
        // now < start: nothing accrued.
        ("now before start", 5, 10, 20, 100, 0),
        // now == start: still zero elapsed.
        ("now at start", 10, 10, 20, 100, 0),
        // Mid-window: linear.
        ("now mid window", 15, 10, 20, 100, 50),
        // now == end: full deposit.
        ("now at end", 20, 10, 20, 100, 100),
        // now far past end: clamped, full deposit (no overflow).
        ("now u64::MAX past end", M, 10, 20, 100, 100),
        // Start in the far future: nothing accrued.
        ("start far in future", 100, M - 10, M, 100, 0),
        // Timestamps at u64::MAX: window of 10s ending at the max timestamp.
        ("now == end == u64::MAX", M, M - 10, M, 100, 100),
        // Halfway through a window that ends at u64::MAX.
        ("mid window at u64::MAX", M - 5, M - 10, M, 100, 50),
    ];
    for (name, now, start, end, deposit, expected) in rows {
        let elapsed = elapsed_seconds_at(now, start, end);
        assert_eq!(
            streamed_at(deposit, end - start, elapsed),
            Ok(expected),
            "row: {name}"
        );
    }
}

// ------------------------------------------------------------ events --------

#[test]
fn events_are_emitted_with_expected_payloads() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();

    let id = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + DAY + 10 * DAY),
        &true,
    );

    let created = crate::StreamCreated {
        stream_id: id,
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: DEPOSIT,
        start_time: now + DAY,
        end_time: now + DAY + 10 * DAY,
        cancelable: true,
    };

    // StreamCreated event, compared as full typed XDR (token-contract mint /
    // burn events are filtered out). Note: reading the event log drains it,
    // so each assertion covers only the events since the last read.
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [created.to_xdr(&f.env, &f.client.address)],
    );

    // Withdrawn event after a partial withdrawal.
    f.advance_time(3 * DAY); // 2 days elapsed of 10
    f.client
        .mock_all_auths()
        .withdraw(&id, &crate::MIN_CLAIM_AMOUNT);
    let withdrawn = crate::Withdrawn {
        stream_id: id,
        recipient: f.recipient.clone(),
        amount: crate::MIN_CLAIM_AMOUNT,
        withdrawn_total: crate::MIN_CLAIM_AMOUNT,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [withdrawn.to_xdr(&f.env, &f.client.address)],
    );

    // StreamCancelled event (by the recipient of a cancelable stream): the
    // recipient gets the unwithdrawn accrued part, the sender the remainder.
    let streamed = DEPOSIT / 5; // 2 days elapsed of 10
    f.client.mock_all_auths().cancel_stream(&f.recipient, &id);
    let cancelled = crate::StreamCancelled {
        stream_id: id,
        cancelled_by: f.recipient.clone(),
        recipient_amount: streamed - crate::MIN_CLAIM_AMOUNT,
        sender_amount: DEPOSIT - streamed,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [cancelled.to_xdr(&f.env, &f.client.address)],
    );
}

#[test]
fn top_up_event_emitted() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let now = f.env.ledger().timestamp();

    let created = crate::StreamCreated {
        stream_id: id,
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: DEPOSIT,
        start_time: now + DAY,
        end_time: now + DAY + 10 * DAY,
        cancelable: false,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [created.to_xdr(&f.env, &f.client.address)],
    );

    f.client.mock_all_auths().top_up(&id, &1234);
    let topped_up = crate::StreamToppedUp {
        stream_id: id,
        sender: f.sender.clone(),
        amount: 1234,
        new_deposit: DEPOSIT + 1234,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [topped_up.to_xdr(&f.env, &f.client.address)],
    );
}

// --------------------------------------------------- address indexes -------

#[test]
fn create_stream_indexes_ids_for_sender_and_recipient() {
    let f = Fixture::setup();
    let id1 = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let id2 = f.create_stream(DEPOSIT / 2, 0, 5 * DAY, true);

    let expected = soroban_sdk::Vec::from_slice(&f.env, &[id1, id2]);
    assert_eq!(f.client.recipient_streams(&f.recipient, &0, &10), expected);
    assert_eq!(f.client.sender_streams(&f.sender, &0, &10), expected);
}

#[test]
fn stream_ids_are_unique_and_monotonic() {
    // Kills mutant: stream.rs:178 (replace next_stream_id with constant 1)
    // Stream IDs must be unique and monotonically increasing.
    let f = Fixture::setup();
    let id1 = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let id2 = f.create_stream(DEPOSIT / 2, 0, 5 * DAY, true);
    let id3 = f.create_stream(DEPOSIT / 4, 0, 3 * DAY, false);

    assert!(id1 >= 1);
    assert!(id2 > id1);
    assert!(id3 > id2);

    // Verify the streams have the expected IDs
    let s1 = f.client.mock_all_auths().get_stream(&id1);
    let s2 = f.client.mock_all_auths().get_stream(&id2);
    let s3 = f.client.mock_all_auths().get_stream(&id3);
    assert_eq!(s1.id, id1);
    assert_eq!(s2.id, id2);
    assert_eq!(s3.id, id3);
}

#[test]
fn streams_index_pagination_pages_in_creation_order() {
    let f = Fixture::setup();
    let mut ids = [0u64; 5];
    for (i, slot) in ids.iter_mut().enumerate() {
        *slot = f.create_stream(DEPOSIT / 10, i as u64, 10 * DAY, false);
    }
    let page = |offset: u32, limit: u32, expect: &[u64]| {
        assert_eq!(
            f.client.sender_streams(&f.sender, &offset, &limit),
            soroban_sdk::Vec::from_slice(&f.env, expect),
        );
    };

    page(0, 2, &ids[0..2]);
    page(2, 2, &ids[2..4]);
    page(4, 2, &ids[4..5]); // short final page
    page(0, 0, &[]); // zero limit: empty page, no error
    page(99, 2, &[]); // offset past the end
                      // Oversized limits clamp to MAX_PAGE_SIZE (only 5 exist, so len is 5).
    assert_eq!(f.client.sender_streams(&f.sender, &0, &u32::MAX).len(), 5);
}

#[test]
fn unrelated_address_has_empty_indexes() {
    let f = Fixture::setup();
    let _ = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let other = Address::generate(&f.env);
    assert!(f.client.recipient_streams(&other, &0, &50).is_empty());
    assert!(f.client.sender_streams(&other, &0, &50).is_empty());
}

#[test]
fn cancelled_streams_keep_their_indexed_ids() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(DAY);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);

    // The index is keyed by creation, not lifecycle: the id stays listed and
    // the stream's own status field is the source of truth.
    assert_eq!(
        f.client.recipient_streams(&f.recipient, &0, &10),
        soroban_sdk::Vec::from_slice(&f.env, &[id]),
    );
    assert_eq!(f.client.get_stream(&id).status, StreamStatus::Cancelled);
}

// ------------------------------------------------------ withdraw_max ------

#[test]
fn withdraw_max_pays_everything_accrued() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false); // starts now
    f.advance_time(3 * DAY);

    let amount = f.client.mock_all_auths().withdraw_max(&id);
    assert_eq!(amount, DEPOSIT * 3 / 10);

    let stream = f.client.get_stream(&id);
    assert_eq!(stream.withdrawn, amount);
    assert_eq!(stream.status, StreamStatus::Active);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        amount
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        DEPOSIT - amount,
    );

    // Nothing accrued since the claim: an immediate second call reverts.
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw_max(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NothingToWithdraw);
}

#[test]
fn withdraw_max_before_start_reverts_nothing_to_withdraw() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw_max(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NothingToWithdraw);
}

#[test]
fn withdraw_max_after_end_drains_the_stream() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, 0, 2 * DAY, false);
    f.advance_time(5 * DAY); // past end_time

    let amount = f.client.mock_all_auths().withdraw_max(&id);
    assert_eq!(amount, DEPOSIT);
    assert_eq!(f.client.get_stream(&id).status, StreamStatus::Depleted,);
}

#[test]
fn withdraw_max_on_cancelled_stream_reverts() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(DAY);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw_max(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotActive);
}

#[test]
fn withdraw_max_unknown_stream_reverts() {
    let f = Fixture::setup();
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw_max(&999)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotFound);
}

#[test]
fn withdraw_max_requires_recipient_authorization() {
    // Same auth model as `withdraw`: an attacker signing the call does not
    // satisfy the recipient's required authorization.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(2 * DAY);

    let attacker = Address::generate(&f.env);
    f.env.mock_auths(&[MockAuth {
        address: &attacker,
        invoke: &MockAuthInvoke {
            contract: &f.client.address,
            fn_name: "withdraw_max",
            args: (id,).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(f.client.try_withdraw_max(&id).is_err());
}

#[test]
fn withdraw_max_emits_withdrawn_event() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
    f.advance_time(DAY);

    // Drain the StreamCreated event so the assertion below covers only the
    // withdrawal (reading the event log drains it).
    let _ = f.env.events().all();

    let amount = f.client.mock_all_auths().withdraw_max(&id);
    let withdrawn = crate::Withdrawn {
        stream_id: id,
        recipient: f.recipient.clone(),
        amount,
        withdrawn_total: amount,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [withdrawn.to_xdr(&f.env, &f.client.address)],
    );
}

/// Pages `verify_treasury` from id 1 until `done`, asserting contiguous,
/// terminating pagination, and returns the summed per-stream fees — the
/// number that must equal `treasury_status(token).charged_total`.
fn scan_all_fees(client: &Client<'_>, token: &Address) -> i128 {
    let mut total: i128 = 0;
    let mut start: u64 = 1;
    let mut pages = 0;
    loop {
        let scan = client.verify_treasury(token, &start, &50);
        assert_eq!(scan.start_id, start.max(1));
        assert_eq!(scan.token, *token);
        total += scan.fees_in_range;
        pages += 1;
        assert!(pages <= 4_096, "fee scan did not terminate");
        if scan.done {
            break;
        }
        assert!(scan.next_start > start, "fee scan made no progress");
        start = scan.next_start;
    }
    total
}

#[test]
fn constructor_binds_governor_and_defaults_fees_off() {
    let f = Fixture::setup();
    let status = f.client.treasury_status(&f.token);
    assert_eq!(status.token, f.token);
    assert_eq!(status.governor, f.governor);
    assert_eq!(status.pending_governor, None::<Address>);
    assert_eq!(status.fee_bps, 0);
    assert_eq!(status.max_fee_bps, crate::MAX_FEE_BPS);
    assert_eq!(status.charged_total, 0);
    assert_eq!(status.withdrawn_total, 0);
    assert_eq!(status.collectible, 0);
    assert_eq!(f.client.total_streams(), 0);
}

#[test]
fn fee_disabled_streams_behave_exactly_like_v0_3() {
    // fee_bps == 0: no extra pull, no fee storage, no FeeCharged event —
    // the full backward-compatible path.
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    // Only StreamCreated was emitted — no FeeCharged for a zero fee.
    let created = crate::StreamCreated {
        stream_id: id,
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: DEPOSIT,
        start_time: f.env.ledger().timestamp() + DAY,
        end_time: f.env.ledger().timestamp() + DAY + 10 * DAY,
        cancelable: false,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [created.to_xdr(&f.env, &f.client.address)],
    );

    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        DEPOSIT
    );
    assert_eq!(f.client.stream_fee(&id), 0);
    let status = f.client.treasury_status(&f.token);
    assert_eq!(status.charged_total, 0);
}

#[test]
fn fee_charged_at_creation_accrual_math_unaffected() {
    let f = Fixture::setup();
    set_fee(&f, 100); // 1 %
    let fee = DEPOSIT / 100;

    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    // Sender paid deposit + fee in one pull; the contract holds both.
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT - fee
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        DEPOSIT + fee
    );

    // The stream's deposit — and therefore every accrual computation —
    // never sees the fee.
    let s = f.client.get_stream(&id);
    assert_eq!(s.deposit, DEPOSIT);
    f.advance_time(3 * DAY); // 2 days elapsed of 10
    assert_eq!(f.client.available(&id), DEPOSIT / 5);

    // Stored accounting agrees.
    assert_eq!(f.client.stream_fee(&id), fee);
    let status = f.client.treasury_status(&f.token);
    assert_eq!(status.charged_total, fee);
    assert_eq!(status.collectible, fee);
    assert_eq!(f.client.total_streams(), 1);
}

pub(crate) fn set_policy(f: &Fixture, token: Option<Address>, policy: StreamPolicy) {
    // set_stream_policy moved to the admin contract (issue #441); the
    // fixture plays the admin role through admin_apply.
    f.client.mock_all_auths().admin_apply(
        &f.admin,
        &f.governor,
        &AdminAction::SetStreamPolicy(token, policy),
    );
}

pub(crate) fn set_fee(f: &Fixture, bps: u32) {
    // Fee is set via the admin contract in the split (issue #441); the
    // fixture plays the admin role through admin_apply.
    f.client
        .mock_all_auths()
        .admin_apply(&f.admin, &f.governor, &AdminAction::SetFeeBps(bps));
}

#[test]
fn set_fee_bps_applies_to_new_streams_only() {
    let f = Fixture::setup();
    // Headroom for two deposit-pulls, one of them fee-bearing.
    StellarAssetClient::new(&f.env, &f.token).mint(&f.sender, &(2 * DEPOSIT));
    let id_before = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    set_fee(&f, 100);
    let id_after = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    // Fees are a property of the deposit boundary a stream actually crossed:
    // the pre-existing stream is untouched.
    assert_eq!(f.client.stream_fee(&id_before), 0);
    assert_eq!(f.client.stream_fee(&id_after), DEPOSIT / 100);
    assert_eq!(
        f.client.treasury_status(&f.token).charged_total,
        DEPOSIT / 100
    );
}

#[test]
fn top_ups_are_fee_free() {
    let f = Fixture::setup();
    // Headroom for the deposit + fee pull plus the top-up pull.
    StellarAssetClient::new(&f.env, &f.token).mint(&f.sender, &DEPOSIT);
    set_fee(&f, 100);
    let fee = DEPOSIT / 100;
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    f.client.mock_all_auths().top_up(&id, &DEPOSIT);

    // The fee is charged once, at creation: top-ups pull face value only.
    assert_eq!(f.client.treasury_status(&f.token).charged_total, fee);
    assert_eq!(f.client.stream_fee(&id), fee); // unchanged
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        2 * DEPOSIT + fee
    );
}

#[test]
fn deposit_floor_keeps_the_smallest_fee_above_zero() {
    // Before #78 a 9_999-unit deposit at 1 bp floored its fee to zero. The
    // deposit floor now refuses such dust outright, and the smallest deposit
    // it admits pays a non-zero fee even at the minimum 1 bp rate.
    let f = Fixture::setup_quiet();
    set_fee(&f, 1); // 1 bp
    let now = f.env.ledger().timestamp();

    let dusty = f.client.mock_all_auths().try_create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &9_999,
        &(now + DAY),
        &(now + DAY + DAY),
        &false,
    );
    assert_eq!(
        dusty.unwrap_err().unwrap(),
        StreamError::DepositBelowMinimum
    );
    assert_eq!(f.client.treasury_status(&f.token).charged_total, 0);

    let id = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &crate::MIN_STREAM_DEPOSIT,
        &(now + DAY),
        &(now + DAY + DAY),
        &false,
    );
    let fee = crate::MIN_STREAM_DEPOSIT / 10_000;
    assert!(fee > 0);
    assert_eq!(f.client.stream_fee(&id), fee);
    assert_eq!(f.client.treasury_status(&f.token).charged_total, fee);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT - crate::MIN_STREAM_DEPOSIT - fee
    );
}

#[test]
fn cancel_refunds_ignore_fees_decision_table() {
    // Decision table (docs/ARCHITECTURE.md §11):
    //   cancel before start → sender ← full deposit (fee not refunded)
    //   cancel mid-stream   → recipient ← accrued, sender ← deposit − accrued
    //   cancel after end    → recipient ← full deposit
    // In every row the fee stays collected; the split legs never change.
    let f = Fixture::setup();
    set_fee(&f, 100);
    let fee = DEPOSIT / 100;

    // Row 1: cancel before start.
    let id1 = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id1);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.recipient), 0);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT - fee // headroom + full refund, minus the fee paid
    );

    // Row 2: cancel mid-stream (4 of 10 days elapsed → 2/5 accrued).
    let id2 = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
    f.advance_time(4 * DAY);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id2);
    let accrued = DEPOSIT * 2 / 5;
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        accrued
    );
    // headroom − two (deposit + fee) pulls + the unaccrued refund
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        2 * DEPOSIT - 2 * fee - accrued
    );

    // Row 3: cancel after end.
    let id3 = f.create_stream(DEPOSIT, 0, 5 * DAY, false);
    f.advance_time(10 * DAY);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id3);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        accrued + DEPOSIT
    );

    // All streams terminal: the contract holds exactly the three fees, and
    // the treasury accounting says the same.
    let status = f.client.treasury_status(&f.token);
    assert_eq!(status.charged_total, 3 * fee);
    assert_eq!(status.collectible, 3 * fee);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        3 * fee
    );
}

#[test]
fn stream_fee_rejects_unknown_stream() {
    let f = Fixture::setup();
    let err = f
        .client
        .mock_all_auths()
        .try_stream_fee(&999)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotFound);
}

#[test]
fn verify_treasury_scans_reconcile_across_tokens() {
    let f = Fixture::setup();
    // A second token, funded and approved like the first.
    let sac2 = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env));
    let token2 = sac2.address();
    StellarAssetClient::new(&f.env, &token2).mint(&f.sender, &(2 * DEPOSIT));
    StellarAssetClient::new(&f.env, &token2).approve(
        &f.sender,
        &f.client.address,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );

    set_fee(&f, 100);
    let now = f.env.ledger().timestamp();
    let id1 = f.create_stream(DEPOSIT, DAY, 10 * DAY, false); // token 1, fee
    let id2 = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &token2,
        &DEPOSIT,
        &(now + DAY),
        &(now + DAY + DAY),
        &false,
    ); // token 2, fee
    set_fee(&f, 0);
    let id3 = f.create_stream(DEPOSIT / 2, DAY, 10 * DAY, false); // token 1, no fee

    assert_eq!(f.client.stream_fee(&id1), DEPOSIT / 100);
    assert_eq!(f.client.stream_fee(&id2), DEPOSIT / 100);
    assert_eq!(f.client.stream_fee(&id3), 0);
    assert_eq!(f.client.total_streams(), 3);

    // Scans are per-token: token 1's scan skips token 2's fee entry even
    // though the ids interleave.
    assert_eq!(scan_all_fees(&f.client, &f.token), DEPOSIT / 100);
    assert_eq!(scan_all_fees(&f.client, &token2), DEPOSIT / 100);
    assert_eq!(
        f.client.treasury_status(&f.token).charged_total,
        DEPOSIT / 100
    );
    assert_eq!(
        f.client.treasury_status(&token2).charged_total,
        DEPOSIT / 100
    );

    // Requested windows clamp to the id space; scans past the end are empty
    // and done.
    let scan = f.client.verify_treasury(&f.token, &1, &u32::MAX);
    assert_eq!(scan.scanned_count, 3);
    assert!(scan.done);
    let scan = f.client.verify_treasury(&f.token, &99, &10);
    assert_eq!(scan.scanned_count, 0);
    assert_eq!(scan.fees_in_range, 0);
    assert!(scan.done);

    // An unknown token scans to all zeros (nothing was ever charged in it).
    let stranger_token = Address::generate(&f.env);
    assert_eq!(scan_all_fees(&f.client, &stranger_token), 0);
}

/// Deterministic xorshift64* so property runs are reproducible from their
/// seeds; failures name the seed and step.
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

#[derive(Clone, Debug)]
struct StateMachineStream {
    deposit: i128,
    withdrawn: i128,
    start: u64,
    end: u64,
    cancelable: bool,
    status: StreamStatus,
}

impl StateMachineStream {
    fn accrued(&self, now: u64) -> i128 {
        let duration = self.end - self.start;
        let elapsed = now.clamp(self.start, self.end) - self.start;
        (self.deposit as u128 * elapsed as u128 / duration as u128) as i128
    }
}

/// Stateful tests use proptest rather than the pure-function fuzz target:
/// shrinking reduces a failing operation sequence, while fixed seeds make
/// failures repeatable without relying on libFuzzer's separate harness.
#[test]
fn property_random_state_machine_sequences_preserve_fund_invariants() {
    const SEEDS: [u64; 3] = [0x51A7_E001, 0x51A7_E002, 0x51A7_E003];
    const CASES_PER_SEED: u32 = 16;

    let sequence = proptest::collection::vec(any::<(u8, u16, u16)>(), 1..65);
    for seed in SEEDS {
        let mut runner = TestRunner::new(ProptestConfig {
            cases: CASES_PER_SEED,
            rng_seed: RngSeed::Fixed(seed),
            ..ProptestConfig::default()
        });
        if let Err(error) = runner.run(&sequence, |steps| run_state_machine_sequence(seed, &steps))
        {
            panic!("state-machine property failed with seed {seed:#x}: {error}");
        }
    }
}

fn run_state_machine_sequence(seed: u64, steps: &[(u8, u16, u16)]) -> Result<(), TestCaseError> {
    let mut env = Env::default();
    env.set_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();

    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let governor = Address::generate(&env);
    let contract_id = env.register(StreamingPayments, (governor,));
    let client = Client::new(&env, &contract_id);

    StellarAssetClient::new(&env, &token).mint(&sender, &1_000_000_000_000i128);
    StellarAssetClient::new(&env, &token).approve(
        &sender,
        &contract_id,
        &1_000_000_000_000i128,
        &1_000_000u32,
    );

    let mut streams = Vec::<StateMachineStream>::new();
    for (step_index, &(operation, first, second)) in steps.iter().enumerate() {
        let context =
            format!("seed {seed:#x}, step {step_index}, input {operation}/{first}/{second}");
        match operation % 5 {
            0 => {
                let now = env.ledger().timestamp();
                let start = now + (first as u64 % 4);
                let duration = 1 + (second as u64 % 100);
                let deposit = crate::MIN_STREAM_DEPOSIT
                    + (first as i128 % 20_000) * 257
                    + second as i128 % 257;
                let cancelable = operation & 0x80 != 0;
                let id = client.mock_all_auths().create_stream(
                    &sender,
                    &recipient,
                    &token,
                    &deposit,
                    &start,
                    &(start + duration),
                    &cancelable,
                );
                prop_assert_eq!(id as usize, streams.len() + 1, "{}: stream id", context);
                streams.push(StateMachineStream {
                    deposit,
                    withdrawn: 0,
                    start,
                    end: start + duration,
                    cancelable,
                    status: StreamStatus::Active,
                });
            }
            1 => {
                env.ledger()
                    .with_mut(|ledger| ledger.timestamp += 1 + first as u64 % 80);
            }
            2 if !streams.is_empty() => {
                let index = first as usize % streams.len();
                let id = index as u64 + 1;
                if streams[index].status == StreamStatus::Cancelled {
                    let error = client
                        .mock_all_auths()
                        .try_withdraw(&id, &1)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(error, StreamError::StreamNotActive, "{}", context);
                    let error = client
                        .mock_all_auths()
                        .try_withdraw_max(&id)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(error, StreamError::StreamNotActive, "{}", context);
                } else if streams[index].status == StreamStatus::Depleted {
                    let error = client
                        .mock_all_auths()
                        .try_withdraw(&id, &1)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(error, StreamError::StreamNotActive, "{}", context);
                } else {
                    let now = env.ledger().timestamp();
                    let available = streams[index].accrued(now) - streams[index].withdrawn;
                    // Mid-window claims below the dust floor are refused (#78).
                    let floor_binds = now < streams[index].end;
                    if available > 0 && second & 1 == 0 {
                        let amount = 1 + (second as i128 * 1_000) % available;
                        if floor_binds && amount < crate::MIN_CLAIM_AMOUNT {
                            let error = client
                                .mock_all_auths()
                                .try_withdraw(&id, &amount)
                                .unwrap_err()
                                .unwrap();
                            prop_assert_eq!(error, StreamError::ClaimBelowMinimum, "{}", context);
                        } else {
                            client.mock_all_auths().withdraw(&id, &amount);
                            streams[index].withdrawn += amount;
                        }
                    } else if available > 0 {
                        if floor_binds && available < crate::MIN_CLAIM_AMOUNT {
                            let error = client
                                .mock_all_auths()
                                .try_withdraw_max(&id)
                                .unwrap_err()
                                .unwrap();
                            prop_assert_eq!(error, StreamError::ClaimBelowMinimum, "{}", context);
                        } else {
                            let paid = client.mock_all_auths().withdraw_max(&id);
                            prop_assert_eq!(paid, available, "{}: withdraw_max amount", context);
                            streams[index].withdrawn += paid;
                        }
                    } else {
                        let error = client
                            .mock_all_auths()
                            .try_withdraw_max(&id)
                            .unwrap_err()
                            .unwrap();
                        prop_assert_eq!(error, StreamError::NothingToWithdraw, "{}", context);
                    }
                    if streams[index].withdrawn == streams[index].deposit {
                        streams[index].status = StreamStatus::Depleted;
                    }
                }
            }
            3 if !streams.is_empty() => {
                let index = first as usize % streams.len();
                let id = index as u64 + 1;
                if streams[index].status == StreamStatus::Active {
                    let amount = 1 + second as i128;
                    client.mock_all_auths().top_up(&id, &amount);
                    streams[index].deposit += amount;
                } else {
                    let error = client
                        .mock_all_auths()
                        .try_top_up(&id, &(1 + second as i128))
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(error, StreamError::StreamNotActive, "{}", context);
                }
            }
            4 if !streams.is_empty() => {
                let index = first as usize % streams.len();
                let id = index as u64 + 1;
                if streams[index].status == StreamStatus::Active {
                    let caller = if streams[index].cancelable && second & 1 != 0 {
                        &recipient
                    } else {
                        &sender
                    };
                    client.mock_all_auths().cancel_stream(caller, &id);
                    streams[index].withdrawn +=
                        streams[index].accrued(env.ledger().timestamp()) - streams[index].withdrawn;
                    streams[index].status = StreamStatus::Cancelled;

                    let error = client
                        .mock_all_auths()
                        .try_withdraw(&id, &1)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(
                        error,
                        StreamError::StreamNotActive,
                        "{}: cancelled withdrawal",
                        context
                    );
                    let error = client
                        .mock_all_auths()
                        .try_withdraw_max(&id)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(
                        error,
                        StreamError::StreamNotActive,
                        "{}: cancelled withdraw_max",
                        context
                    );
                    let error = client
                        .mock_all_auths()
                        .try_top_up(&id, &1)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(
                        error,
                        StreamError::StreamNotActive,
                        "{}: cancelled top-up",
                        context
                    );
                }
            }
            _ => {}
        }

        let now = env.ledger().timestamp();
        let mut remaining = 0i128;
        let mut total_withdrawn = 0i128;
        let mut total_accrued = 0i128;
        for (index, expected) in streams.iter().enumerate() {
            let id = index as u64 + 1;
            let actual = client.mock_all_auths().get_stream(&id);
            prop_assert_eq!(
                actual.deposit,
                expected.deposit,
                "{}: stream {} deposit",
                context,
                id
            );
            prop_assert_eq!(
                actual.withdrawn,
                expected.withdrawn,
                "{}: stream {} withdrawn",
                context,
                id
            );
            prop_assert_eq!(
                actual.status,
                expected.status,
                "{}: stream {} status",
                context,
                id
            );

            let accrued = expected.accrued(now);
            prop_assert!(
                actual.withdrawn <= accrued,
                "{}: stream {} withdrew {} but accrued only {}",
                context,
                id,
                actual.withdrawn,
                accrued
            );
            total_withdrawn += actual.withdrawn;
            total_accrued += accrued;
            if expected.status == StreamStatus::Active {
                remaining += expected.deposit - expected.withdrawn;
                prop_assert_eq!(
                    client.mock_all_auths().available(&id),
                    accrued - expected.withdrawn,
                    "{}: stream {} available",
                    context,
                    id
                );
            } else if expected.status == StreamStatus::Cancelled {
                prop_assert_eq!(client.mock_all_auths().available(&id), 0, "{}", context);
            }
        }
        prop_assert!(
            total_withdrawn <= total_accrued,
            "{}: recipient withdrew {} but accrued only {}",
            context,
            total_withdrawn,
            total_accrued
        );
        prop_assert_eq!(
            TokenClient::new(&env, &token).balance(&contract_id),
            remaining,
            "{}: contract balance must equal remaining escrow",
            context
        );
    }
    Ok(())
}

/// Off-chain mirror of one stream for the property model. Accrual is
/// duplicated here (floor ratio over the half-open window) on purpose: the
/// model must not import the contract's own accounting helpers.
#[derive(Clone, Debug)]
#[allow(dead_code)] // PStream is exercised by the admin-crate property harness (#441)
struct PStream {
    token_idx: usize,
    deposit: i128,
    withdrawn: i128,
    fee: i128,
    start: u64,
    end: u64,
    cancelable: bool,
    live: bool,
}

impl PStream {
    fn available(&self, now: u64) -> i128 {
        if !self.live {
            return 0;
        }
        let duration = self.end - self.start;
        let elapsed = now.clamp(self.start, self.end) - self.start;
        let streamed = (self.deposit as u128 * elapsed as u128 / duration as u128) as i128;
        streamed - self.withdrawn
    }
}

// ------------------------------------------------------------ disputes ------

/// Base dispute bond for `DEPOSIT`: 5% (the first round; later rounds scale
/// linearly with the stream's dispute count).
const BOND: i128 = DEPOSIT / 20;
const DISPUTE_TIMEOUT: u64 = crate::DISPUTE_TIMEOUT_SECONDS;

impl Fixture {
    /// Gives the recipient `amount` tokens and approves the contract to pull
    /// it: dispute bonds are pulled with `transfer_from`, exactly like
    /// `create_stream` pulls the deposit from the sender.
    pub(crate) fn fund_recipient(&self, amount: i128) {
        let sac = StellarAssetClient::new(&self.env, &self.token);
        sac.mint(&self.recipient, &amount);
        sac.approve(
            &self.recipient,
            &self.client.address,
            &amount,
            &1_000_000u32,
        );
    }

    fn contract_balance(&self) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(&self.client.address)
    }

    fn recipient_balance(&self) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(&self.recipient)
    }

    fn sender_balance(&self) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(&self.sender)
    }
}

// ------------------------------------------------------------ policy tests --

// ----------------------------------------- non-native (token) assets ------
//
// Tokenized assets (USDC-style) are a first-class path, not an incidental
// one: every money movement is exercised against a *registered* Stellar Asset
// Contract (the fixture's token is one, registered via
// `register_stellar_asset_contract_v2`), and each token-side failure must
// surface as its own `StreamError` code (18–22) — never the token's own error
// number, which lives in the same `Error(Contract, #N)` namespace.

/// Full lifecycle on a registered Stellar Asset Contract: create → top-up →
/// withdraw → withdraw_max → cancel, asserting token balances at every step
/// and that the total minted supply is conserved (contract holds exactly
/// `deposit − withdrawn` at all times).
#[test]
fn full_lifecycle_on_registered_stellar_asset() {
    let f = Fixture::setup(); // registers a SAC and funds the sender
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, true);

    // --- create: deposit pulled from the sender into the contract ---
    assert_eq!(f.client.get_stream(&id).token, f.token);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        DEPOSIT
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.sender),
        DEPOSIT // 2 * DEPOSIT minted − DEPOSIT pulled
    );

    // --- top-up after 2 days of the 10-day window ---
    f.advance_time(3 * DAY);
    f.client.mock_all_auths().top_up(&id, &(DEPOSIT / 2));
    let deposit = DEPOSIT + DEPOSIT / 2; // 1.5 ×
    assert_eq!(f.client.get_stream(&id).deposit, deposit);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        deposit
    );
    assert_eq!(f.client.available(&id), deposit * 2 / 10); // 0.3 ×

    // --- partial withdraw of accrued funds ---
    let first = DEPOSIT / 10;
    f.client.mock_all_auths().withdraw(&id, &first);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        first
    );

    // --- withdraw_max drains everything accrued so far ---
    f.advance_time(2 * DAY); // 4 of 10 days elapsed
    let accrued = deposit * 4 / 10;
    assert_eq!(f.client.available(&id), accrued - first);
    let paid = f.client.mock_all_auths().withdraw_max(&id);
    assert_eq!(paid, accrued - first);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        accrued
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        deposit - accrued
    );

    // --- cancel splits the remainder across both legs (both > 0) ---
    f.advance_time(3 * DAY); // 7 of 10 days elapsed
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let streamed = deposit * 7 / 10; // 1.05 ×
    let stream = f.client.get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Cancelled);
    // Recipient leg: accrued-but-unwithdrawn = streamed − withdrawn.
    // Sender leg: deposit − streamed. Recorded `withdrawn` = everything the
    // recipient has ever received.
    assert_eq!(stream.withdrawn, streamed);

    let token = TokenClient::new(&f.env, &f.token);
    assert_eq!(token.balance(&f.recipient), streamed);
    // Sender: un-deposited headroom (2× minted − 1.5× deposited) + refund
    // (deposit − streamed) — i.e. exactly `2 × DEPOSIT − streamed`.
    assert_eq!(token.balance(&f.sender), 2 * DEPOSIT - streamed);
    assert_eq!(token.balance(&f.client.address), 0);
    // Conservation: every unit of the 2 × minted supply is accounted for.
    assert_eq!(
        token.balance(&f.recipient) + token.balance(&f.sender) + token.balance(&f.client.address),
        2 * DEPOSIT
    );
}

/// A registered asset with balance but no allowance: the failed pull is
/// reported as `DepositTransferFailed` (not the SAC's own error code), and
/// nothing is persisted — not even a consumed stream id or an event.
#[test]
fn create_stream_without_allowance_reports_deposit_transfer_failed() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let sender = Address::generate(&f.env);
    StellarAssetClient::new(&f.env, &f.token).mint(&sender, &DEPOSIT);
    // …but `approve` was never called for this sender.

    let try_create = |sender: &Address| {
        f.client.mock_all_auths().try_create_stream(
            sender,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &(now + DAY),
            &(now + 11 * DAY),
            &false,
        )
    };

    let err = try_create(&sender).unwrap_err().unwrap();
    assert_eq!(err, StreamError::DepositTransferFailed);
    // No stream, no event, no consumed id — the failed pull rolled back.
    assert!(f.client.mock_all_auths().try_get_stream(&1).is_err());
    assert!(f
        .env
        .events()
        .all()
        .filter_by_contract(&f.client.address)
        .events()
        .is_empty());

    // Once approved, the very same call succeeds and hands out id 1.
    StellarAssetClient::new(&f.env, &f.token).approve(
        &sender,
        &f.client.address,
        &DEPOSIT,
        &1_000_000u32,
    );
    assert_eq!(try_create(&sender).unwrap().unwrap(), 1);
}

/// Allowance but no balance is a token-side failure too: same distinct code.
#[test]
fn create_stream_without_balance_reports_deposit_transfer_failed() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let broke = Address::generate(&f.env); // no tokens, but a full allowance
    StellarAssetClient::new(&f.env, &f.token).approve(
        &broke,
        &f.client.address,
        &DEPOSIT,
        &1_000_000u32,
    );

    let err = f
        .client
        .mock_all_auths()
        .try_create_stream(
            &broke,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &(now + DAY),
            &(now + 11 * DAY),
            &false,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::DepositTransferFailed);
    assert!(f.client.mock_all_auths().try_get_stream(&1).is_err());
}

// ------------------------------------------------- dispute math (pure) ----

#[test]
fn required_bond_is_escalating_floored_and_checked() {
    // 5% of the deposit, scaled by the dispute round.
    assert_eq!(required_bond(20_000, 0).unwrap(), 1_000);
    assert_eq!(required_bond(20_000, 2).unwrap(), 3_000);
    // Floored at one token unit — disputes on dust streams are never free.
    assert_eq!(required_bond(7, 0).unwrap(), 1);
    assert_eq!(required_bond(0, 0).unwrap(), 1);
    // Monotonic in both inputs.
    let mut prev = 0;
    for n in 0..16 {
        let b = required_bond(123_456_789, n).unwrap();
        assert!(b > prev);
        prev = b;
    }
    // Overflow is reported, never panicked.
    assert_eq!(
        required_bond(i128::MAX, 0).unwrap_err(),
        StreamError::MathOverflow
    );
}

#[test]
fn bond_shares_always_sum_to_the_bond_and_favor_the_sender() {
    for bond in [1i128, 2, 3, 999, 1_000_000, i128::MAX] {
        let (sender, recipient) = bond_shares(bond);
        assert_eq!(sender + recipient, bond);
        assert!(sender >= recipient);
        assert!(sender - recipient <= 1);
    }
}

// --------------------------------------------------- bond invariant -------

/// Tiny deterministic PRNG (xorshift64) so the invariant scenario below is
/// reproducible — and snapshot-stable.
struct BondRng(u64);
impl BondRng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// A top-up the sender's balance cannot cover fails with its own code and
/// leaves `deposit` and the contract's balance untouched; a retry within the
/// balance then succeeds.
#[test]
fn top_up_beyond_balance_reports_top_up_transfer_failed() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false); // sender keeps DEPOSIT

    // Allowance (10 × DEPOSIT) still covers it — this fails on balance only.
    let err = f
        .client
        .mock_all_auths()
        .try_top_up(&id, &(2 * DEPOSIT))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::TopUpTransferFailed);
    assert_eq!(f.client.get_stream(&id).deposit, DEPOSIT);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        DEPOSIT
    );

    // Recovery: a top-up the balance can cover succeeds.
    f.client.mock_all_auths().top_up(&id, &DEPOSIT);
    assert_eq!(f.client.get_stream(&id).deposit, 2 * DEPOSIT);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.client.address),
        2 * DEPOSIT
    );
}

// ------------------------------------------------ refusing transfers ------

/// A token that refuses `transfer` (payouts) and/or `transfer_from` (pulls) on
/// demand — the moral equivalent of a frozen/blacklisted asset, and the
/// "token that refuses transfers" the non-native path must handle.
///
/// Its error code deliberately collides with `StreamError::NothingToWithdraw`
/// (13): if a raw token error ever leaked through StreamPay, these tests would
/// observe `#13` ("nothing to withdraw") instead of the dedicated code — the
/// exact misdiagnosis distinct codes exist to prevent.
#[contract]
pub(crate) struct RefusingToken;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub(crate) enum TokenRefuseError {
    /// Deliberately equals `StreamError::NothingToWithdraw` (13).
    Refused = 13,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum RefusingKey {
    RefusePush,
    RefusePull,
}

#[contractimpl]
impl RefusingToken {
    /// Refuses outgoing payouts (`transfer`), incoming pulls
    /// (`transfer_from`), both, or neither.
    pub fn set_refuse(env: Env, push: bool, pull: bool) {
        env.storage()
            .temporary()
            .set(&RefusingKey::RefusePush, &push);
        env.storage()
            .temporary()
            .set(&RefusingKey::RefusePull, &pull);
    }

    fn refuses(env: &Env, key: &RefusingKey) -> bool {
        env.storage().temporary().get(key).unwrap_or(false)
    }

    pub fn transfer(
        env: Env,
        _from: Address,
        _to: MuxedAddress,
        _amount: i128,
    ) -> Result<(), TokenRefuseError> {
        if Self::refuses(&env, &RefusingKey::RefusePush) {
            return Err(TokenRefuseError::Refused);
        }
        Ok(())
    }

    pub fn transfer_from(
        env: Env,
        _spender: Address,
        _from: Address,
        _to: Address,
        _amount: i128,
    ) -> Result<(), TokenRefuseError> {
        if Self::refuses(&env, &RefusingKey::RefusePull) {
            return Err(TokenRefuseError::Refused);
        }
        Ok(())
    }

    // --- read-only SEP-41 surface. Balances are fictional: these tests
    // assert StreamPay's own state, and real balance conservation is covered
    // by the Stellar Asset Contract tests above. ---
    pub fn allowance(_env: Env, _from: Address, _spender: Address) -> i128 {
        i128::MAX
    }

    pub fn approve(
        _env: Env,
        _from: Address,
        _spender: Address,
        _amount: i128,
        _live_until_ledger: u32,
    ) {
    }

    pub fn balance(_env: Env, _id: Address) -> i128 {
        0
    }

    pub fn burn(_env: Env, _from: Address, _amount: i128) {}

    pub fn burn_from(_env: Env, _spender: Address, _from: Address, _amount: i128) {}

    pub fn decimals(_env: Env) -> u32 {
        7
    }

    pub fn name(env: Env) -> SdkString {
        SdkString::from_str(&env, "Refusing Token")
    }

    pub fn symbol(env: Env) -> SdkString {
        SdkString::from_str(&env, "REFUSE")
    }
}

/// Test driver for streams funded by the [`RefusingToken`]. Shared with the
/// error-surface matrix (`error_surface_test.rs`), whose probes need a token
/// that refuses a specific leg.
pub(crate) struct RefusingFixture {
    pub(crate) env: Env,
    pub(crate) client: Client<'static>,
    pub(crate) token: Address,
    pub(crate) token_client: RefusingTokenClient<'static>,
    pub(crate) sender: Address,
    pub(crate) recipient: Address,
    pub(crate) governor: Address,
}

impl RefusingFixture {
    pub(crate) fn setup() -> Self {
        Self::setup_with_snapshot(true)
    }

    /// Like [`RefusingFixture::setup`], but disables the SDK's test-snapshot
    /// capture: the error-surface matrix asserts through the branch trace, so a
    /// snapshot file per probe would be pure noise.
    pub(crate) fn setup_quiet() -> Self {
        Self::setup_with_snapshot(false)
    }

    fn setup_with_snapshot(capture_snapshots: bool) -> Self {
        let mut env = Env::default();
        env.set_config(soroban_sdk::testutils::EnvTestConfig {
            capture_snapshot_at_drop: capture_snapshots,
        });
        env.mock_all_auths();
        let token = env.register(RefusingToken, ());
        let token_client = RefusingTokenClient::new(&env, &token);
        let sender = Address::generate(&env);
        let recipient = Address::generate(&env);
        let governor = Address::generate(&env);
        // The constructor binds the treasury governor at "deploy" time.
        let contract_id = env.register(StreamingPayments, (governor.clone(),));
        let client = Client::new(&env, &contract_id);
        RefusingFixture {
            env,
            client,
            token,
            token_client,
            sender,
            recipient,
            governor,
        }
    }

    pub(crate) fn create(&self, deposit: i128, start_in: u64, duration: u64) -> u64 {
        let now = self.env.ledger().timestamp();
        self.client.mock_all_auths().create_stream(
            &self.sender,
            &self.recipient,
            &self.token,
            &deposit,
            &(now + start_in),
            &(now + start_in + duration),
            &true,
        )
    }

    pub(crate) fn refuse(&self, push: bool, pull: bool) {
        self.token_client.set_refuse(&push, &pull);
    }

    pub(crate) fn advance_time(&self, seconds: u64) {
        self.env.ledger().with_mut(|li| li.timestamp += seconds);
    }
}

/// Creating a stream on an asset that refuses the pull fails with
/// `DepositTransferFailed`, consumes no id, and emits nothing — then works
/// (still at id 1) once the asset accepts transfers again.
#[test]
fn create_stream_against_refusing_token_reports_deposit_transfer_failed() {
    let f = RefusingFixture::setup();
    f.refuse(false, true); // refuses incoming pulls
    let now = f.env.ledger().timestamp();

    let try_create = || {
        f.client.mock_all_auths().try_create_stream(
            &f.sender,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &(now + DAY),
            &(now + 11 * DAY),
            &true,
        )
    };

    let err = try_create().unwrap_err().unwrap();
    // The token's own error is `Refused = 13` (NothingToWithdraw): seeing
    // StreamPay's #18 proves the raw token code did not leak.
    assert_eq!(err, StreamError::DepositTransferFailed);
    assert!(f.client.mock_all_auths().try_get_stream(&1).is_err());
    assert!(f
        .env
        .events()
        .all()
        .filter_by_contract(&f.client.address)
        .events()
        .is_empty());

    f.refuse(false, false);
    assert_eq!(try_create().unwrap().unwrap(), 1); // id counter never advanced
}

/// A top-up refused by the asset fails with `TopUpTransferFailed` and keeps
/// `deposit` untouched; re-enabling transfers lets the same top-up through.
#[test]
fn top_up_against_refusing_token_reports_top_up_transfer_failed() {
    let f = RefusingFixture::setup();
    let id = f.create(DEPOSIT, DAY, 10 * DAY);

    f.refuse(false, true); // stops accepting incoming transfers
    let err = f
        .client
        .mock_all_auths()
        .try_top_up(&id, &(DEPOSIT / 2))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::TopUpTransferFailed);
    assert_eq!(f.client.get_stream(&id).deposit, DEPOSIT);

    f.refuse(false, false);
    f.client.mock_all_auths().top_up(&id, &(DEPOSIT / 2));
    assert_eq!(f.client.get_stream(&id).deposit, DEPOSIT + DEPOSIT / 2);
}

/// A payout refused by the asset fails with `RecipientPayoutFailed` and rolls
/// back *all* effects: `withdrawn`, status, accrual, and the event log. Both
/// withdrawal paths hit it; a re-enabled asset pays the full amount.
#[test]
fn withdraw_against_refusing_token_reports_recipient_payout_failed() {
    let f = RefusingFixture::setup();
    let id = f.create(DEPOSIT, 0, 10 * DAY); // starts now
    f.advance_time(DAY); // 1/10 accrued
    let _ = f.env.events().all(); // drain StreamCreated

    f.refuse(true, false); // asset stops paying out
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&id, &(DEPOSIT / 10))
        .unwrap_err()
        .unwrap();
    // Token's own code is 13 (NothingToWithdraw) — StreamPay reports 20.
    assert_eq!(err, StreamError::RecipientPayoutFailed);

    // Effects written before the transfer were rolled back with it…
    let stream = f.client.get_stream(&id);
    assert_eq!(stream.withdrawn, 0);
    assert_eq!(stream.status, StreamStatus::Active);
    assert_eq!(f.client.available(&id), DEPOSIT / 10);
    // …and the failed attempt emitted no event.
    assert!(f
        .env
        .events()
        .all()
        .filter_by_contract(&f.client.address)
        .events()
        .is_empty());

    // withdraw_max hits the same wall with the same code, equally atomic.
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw_max(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::RecipientPayoutFailed);
    assert_eq!(f.client.get_stream(&id).withdrawn, 0);

    // Re-enabling the asset lets the claim through, in full.
    f.refuse(false, false);
    assert_eq!(f.client.mock_all_auths().withdraw_max(&id), DEPOSIT / 10);
    assert_eq!(f.client.get_stream(&id).withdrawn, DEPOSIT / 10);
}

/// Cancellation reports *which* leg the asset refused — the recipient's
/// accrued share or the sender's refund — and rolls the whole cancellation
/// back so the stream stays `Active` with `withdrawn` restored.
#[test]
fn cancel_against_refusing_token_reports_the_failing_leg() {
    let f = RefusingFixture::setup();
    f.refuse(true, false); // asset pays out nothing

    // Accrued > 0 → the recipient leg runs first and fails.
    let id = f.create(DEPOSIT, DAY, 10 * DAY);
    f.advance_time(2 * DAY); // 1 of 10 days elapsed
    let err = f
        .client
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::RecipientPayoutFailed);
    let stream = f.client.get_stream(&id);
    assert_eq!(stream.status, StreamStatus::Active); // cancellation undone
    assert_eq!(stream.withdrawn, 0);

    // Nothing accrued → the recipient leg is skipped, the refund leg fails.
    let not_started = f.create(DEPOSIT, DAY, 10 * DAY);
    let err = f
        .client
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &not_started)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SenderRefundFailed);
    assert_eq!(
        f.client.get_stream(&not_started).status,
        StreamStatus::Active
    );

    // Re-enabled asset: both streams cancel normally afterwards.
    f.refuse(false, false);
    f.client
        .mock_all_auths()
        .cancel_stream(&f.sender, &not_started);
    assert_eq!(
        f.client.get_stream(&not_started).status,
        StreamStatus::Cancelled
    );
    assert_eq!(f.client.get_stream(&not_started).withdrawn, 0); // nothing accrued
}

/// A token that returns a non-`void` value from its transfer functions: not
/// SEP-41 shaped. The failed return-value conversion must be reported as a
/// transfer failure — not a panic and not a raw host error.
#[contract]
struct NonCompliantToken;

#[contractimpl]
impl NonCompliantToken {
    pub fn transfer(_env: Env, _from: Address, _to: MuxedAddress, _amount: i128) -> bool {
        true
    }

    pub fn transfer_from(
        _env: Env,
        _spender: Address,
        _from: Address,
        _to: Address,
        _amount: i128,
    ) -> bool {
        true
    }
}

#[test]
fn non_sep41_token_return_reports_transfer_failure() {
    let env = Env::default();
    env.mock_all_auths();
    let token = env.register(NonCompliantToken, ());
    let contract_id = env.register(StreamingPayments, (Address::generate(&env),));
    let client = Client::new(&env, &contract_id);
    let now = env.ledger().timestamp();

    let err = client
        .mock_all_auths()
        .try_create_stream(
            &Address::generate(&env),
            &Address::generate(&env),
            &token,
            &DEPOSIT,
            &(now + DAY),
            &(now + 11 * DAY),
            &false,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::DepositTransferFailed);
}

// ------------------------------------------------------------- batch creation -

#[test]
fn create_streams_batch_success() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let recipient2 = Address::generate(&f.env);

    let mut entries = soroban_sdk::Vec::new(&f.env);
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: 10_000_000,
        start_time: now + DAY,
        end_time: now + 10 * DAY,
        cancelable: true,
    });
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: recipient2.clone(),
        token: f.token.clone(),
        deposit: 20_000_000,
        start_time: now + 2 * DAY,
        end_time: now + 20 * DAY,
        cancelable: false,
    });

    let results = f.client.mock_all_auths().create_streams_batch(&entries);

    assert_eq!(results.len(), 2);
    let id1 = results.get(0).unwrap().unwrap();
    let id2 = results.get(1).unwrap().unwrap();

    let s1 = f.client.get_stream(&id1);
    assert_eq!(s1.sender, f.sender);
    assert_eq!(s1.recipient, f.recipient);
    assert_eq!(s1.deposit, 10_000_000);
    assert!(s1.cancelable);

    let s2 = f.client.get_stream(&id2);
    assert_eq!(s2.sender, f.sender);
    assert_eq!(s2.recipient, recipient2);
    assert_eq!(s2.deposit, 20_000_000);
    assert!(!s2.cancelable);
}

#[test]
fn create_streams_batch_per_entry_isolation() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let recipient2 = Address::generate(&f.env);
    let recipient3 = Address::generate(&f.env);

    let mut entries = soroban_sdk::Vec::new(&f.env);
    // Entry 0: Valid
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: 10_000_000,
        start_time: now + DAY,
        end_time: now + 10 * DAY,
        cancelable: true,
    });
    // Entry 1: Invalid (non-positive deposit)
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: recipient2.clone(),
        token: f.token.clone(),
        deposit: 0,
        start_time: now + DAY,
        end_time: now + 10 * DAY,
        cancelable: false,
    });
    // Entry 2: Valid
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: recipient3.clone(),
        token: f.token.clone(),
        deposit: 20_000_000,
        start_time: now + 2 * DAY,
        end_time: now + 20 * DAY,
        cancelable: true,
    });

    let results = f.client.mock_all_auths().create_streams_batch(&entries);

    assert_eq!(results.len(), 3);
    assert!(results.get(0).unwrap().is_ok());
    assert_eq!(
        results.get(1).unwrap().unwrap_err(),
        StreamError::ZeroAmount
    );
    assert!(results.get(2).unwrap().is_ok());

    let id1 = results.get(0).unwrap().unwrap();
    let id3 = results.get(2).unwrap().unwrap();

    let s1 = f.client.get_stream(&id1);
    assert_eq!(s1.deposit, 10_000_000);
    let s3 = f.client.get_stream(&id3);
    assert_eq!(s3.deposit, 20_000_000);
}

#[test]
fn create_streams_batch_multi_token() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let sac2 = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env));
    let token2 = sac2.address();
    StellarAssetClient::new(&f.env, &token2).mint(&f.sender, &(2 * DEPOSIT));
    StellarAssetClient::new(&f.env, &token2).approve(
        &f.sender,
        &f.client.address,
        &(10 * DEPOSIT),
        &1_000_000u32,
    );

    let mut entries = soroban_sdk::Vec::new(&f.env);
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: 10_000_000,
        start_time: now + DAY,
        end_time: now + 10 * DAY,
        cancelable: true,
    });
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: token2.clone(),
        deposit: 20_000_000,
        start_time: now + DAY,
        end_time: now + 10 * DAY,
        cancelable: true,
    });

    let results = f.client.mock_all_auths().create_streams_batch(&entries);

    assert_eq!(results.len(), 2);
    let id1 = results.get(0).unwrap().unwrap();
    let id2 = results.get(1).unwrap().unwrap();

    let s1 = f.client.get_stream(&id1);
    assert_eq!(s1.token, f.token);
    assert_eq!(s1.deposit, 10_000_000);

    let s2 = f.client.get_stream(&id2);
    assert_eq!(s2.token, token2);
    assert_eq!(s2.deposit, 20_000_000);
}

#[test]
fn create_streams_batch_empty_and_too_large_revert() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();

    // Empty batch rejects
    let empty_entries = soroban_sdk::Vec::new(&f.env);
    let err = f
        .client
        .mock_all_auths()
        .try_create_streams_batch(&empty_entries)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::BatchEmpty);

    // Too large batch rejects
    let mut big_entries = soroban_sdk::Vec::new(&f.env);
    for _ in 0..=(crate::stream::MAX_BATCH) {
        big_entries.push_back(crate::stream::BatchEntry {
            sender: f.sender.clone(),
            recipient: f.recipient.clone(),
            token: f.token.clone(),
            deposit: 1_000,
            start_time: now + DAY,
            end_time: now + 2 * DAY,
            cancelable: false,
        });
    }
    let err = f
        .client
        .mock_all_auths()
        .try_create_streams_batch(&big_entries)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::BatchTooLarge);
}

#[test]
fn create_streams_batch_transfer_failure_isolation() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let broke = Address::generate(&f.env);

    let mut entries = soroban_sdk::Vec::new(&f.env);
    // Entry 0: Funded sender
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: 10_000_000,
        start_time: now + DAY,
        end_time: now + 10 * DAY,
        cancelable: true,
    });
    // Entry 1: Broke sender with no balance or allowance
    entries.push_back(crate::stream::BatchEntry {
        sender: broke.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: 10_000_000,
        start_time: now + DAY,
        end_time: now + 10 * DAY,
        cancelable: false,
    });
    // Entry 2: Funded sender
    entries.push_back(crate::stream::BatchEntry {
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: 20_000_000,
        start_time: now + 2 * DAY,
        end_time: now + 20 * DAY,
        cancelable: true,
    });

    let results = f.client.mock_all_auths().create_streams_batch(&entries);

    assert_eq!(results.len(), 3);
    assert!(results.get(0).unwrap().is_ok());
    assert_eq!(
        results.get(1).unwrap().unwrap_err(),
        StreamError::AmountExceedsAvailable
    );
    assert!(results.get(2).unwrap().is_ok());

    let id0 = results.get(0).unwrap().unwrap();
    let id2 = results.get(2).unwrap().unwrap();

    let s0 = f.client.get_stream(&id0);
    assert_eq!(s0.deposit, 10_000_000);
    let s2 = f.client.get_stream(&id2);
    assert_eq!(s2.deposit, 20_000_000);
}

#[test]
fn measure_batch_instruction_costs() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();

    for size in [1, 5, 10, 20, 25] {
        f.env.cost_estimate().budget().reset_unlimited();
        let mut entries = soroban_sdk::Vec::new(&f.env);
        for i in 0..size {
            let recipient = Address::generate(&f.env);
            entries.push_back(crate::stream::BatchEntry {
                sender: f.sender.clone(),
                recipient,
                token: f.token.clone(),
                // Above the #78 dust floor, so every entry is created and the
                // measurement covers the success path, not per-entry rejection.
                deposit: crate::MIN_STREAM_DEPOSIT + i as i128,
                start_time: now + DAY,
                end_time: now + 10 * DAY,
                cancelable: true,
            });
        }
        f.client.mock_all_auths().create_streams_batch(&entries);
        let cpu = f.env.cost_estimate().budget().cpu_instruction_cost();
        let mem = f.env.cost_estimate().budget().memory_bytes_cost();
        std::println!("BATCH_MEASUREMENT: size={} cpu={} mem={}", size, cpu, mem);
    }
}

// ------------------------------------ stream policy floors (#203) ---------

#[test]
fn test_stream_policy_governance_and_resolution() {
    let f = Fixture::setup();
    let stranger = Address::generate(&f.env);

    // 1. Non-governor cannot set stream policy
    let policy = crate::StreamPolicy {
        min_deposit: 100,
        min_duration: 60,
        max_duration: 86400,
        min_rate: 1,
        max_rate: 1000,
    };
    // Non-governor rejection now lives in the admin contract (issue #441):
    // core's admin_apply trusts the wired admin to have checked. The admin
    // crate tests that rejection; here we just note the stranger exists.
    let _ = stranger;

    // 2. Governor sets global stream policy
    set_policy(&f, None, policy.clone());
    assert_eq!(f.client.get_stream_policy(&None), Some(policy.clone()));

    // When querying for an unconfigured token, falls back to global policy
    let token2 = Address::generate(&f.env);
    assert_eq!(
        f.client.get_stream_policy(&Some(token2.clone())),
        Some(policy.clone())
    );

    // 3. Governor sets token-specific policy
    let token_policy = crate::StreamPolicy {
        min_deposit: 500,
        min_duration: 120,
        max_duration: 43200,
        min_rate: 2,
        max_rate: 500,
    };
    set_policy(&f, Some(token2.clone()), token_policy.clone());
    assert_eq!(
        f.client.get_stream_policy(&Some(token2)),
        Some(token_policy)
    );
    // Other token still gets global policy
    assert_eq!(f.client.get_stream_policy(&Some(f.token)), Some(policy));
}

#[test]
fn test_stream_policy_creation_enforcement() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();

    let policy = crate::StreamPolicy {
        min_deposit: 100_000_000,
        min_duration: DAY,
        max_duration: 10 * DAY,
        min_rate: 100_000,
        max_rate: 1_000_000_000,
    };
    set_policy(&f, Some(f.token.clone()), policy.clone());

    // Amounts sit above the contract-wide MIN_STREAM_DEPOSIT (#78) so the
    // governance policy, not the dust floor, is what rejects them.
    // 1. Deposit below floor
    let res = f.client.mock_all_auths().try_create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &50_000_000,
        &(now + DAY),
        &(now + 3 * DAY),
        &true,
    );
    assert_eq!(
        res.unwrap_err().unwrap(),
        StreamError::PolicyDepositBelowFloor
    );

    // 2. Duration below floor
    let res = f.client.mock_all_auths().try_create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &500_000_000,
        &(now + DAY),
        &(now + DAY + 3600), // 1 hour < 1 day
        &true,
    );
    assert_eq!(
        res.unwrap_err().unwrap(),
        StreamError::PolicyDurationBelowFloor
    );

    // 3. Duration above ceiling
    let res = f.client.mock_all_auths().try_create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &500_000_000,
        &(now + DAY),
        &(now + 20 * DAY), // 19 days > 10 days
        &true,
    );
    assert_eq!(
        res.unwrap_err().unwrap(),
        StreamError::PolicyDurationAboveCeiling
    );

    // 4. Rate below floor (deposit / duration < min_rate)
    let res = f.client.mock_all_auths().try_create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &100_000_000, // rate = 100_000_000 / 86400 = 1_157 < 100_000
        &(now + DAY),
        &(now + 2 * DAY),
        &true,
    );
    assert_eq!(res.unwrap_err().unwrap(), StreamError::PolicyRateBelowFloor);

    // 5. Rate above ceiling (deposit / duration > max_rate)
    let tight_rate_policy = crate::StreamPolicy {
        min_deposit: 100_000_000,
        min_duration: DAY,
        max_duration: 10 * DAY,
        min_rate: 0,
        max_rate: 1_000_000,
    };
    set_policy(&f, Some(f.token.clone()), tight_rate_policy.clone());
    let res = f.client.mock_all_auths().try_create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &100_000_000_000, // rate = 1e11 / 86400 = 1_157_407 > 1_000_000
        &(now + DAY),
        &(now + 2 * DAY),
        &true,
    );
    assert_eq!(
        res.unwrap_err().unwrap(),
        StreamError::PolicyRateAboveCeiling
    );

    // 6. Valid stream succeeds
    let valid_id = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &8_640_000_000, // rate = 8.64e9 / 86400 = 100_000 <= 1_000_000
        &(now + DAY),
        &(now + 2 * DAY),
        &true,
    );
    assert!(valid_id > 0);
}

#[test]
fn test_stream_policy_grandfathering_matrix() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    // Headroom for the deposit and both top-up attempts; amounts are scaled
    // above the contract-wide MIN_STREAM_DEPOSIT (#78).
    StellarAssetClient::new(&f.env, &f.token).mint(&f.sender, &(2 * DEPOSIT));

    // 1. Create a stream under initial lenient policy
    let initial_policy = crate::StreamPolicy {
        min_deposit: 100_000_000,
        min_duration: DAY,
        max_duration: 5 * DAY,
        min_rate: 0,
        max_rate: 10_000_000,
    };
    set_policy(&f, Some(f.token.clone()), initial_policy.clone());

    let stream_id = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &8_640_000_000, // 100_000 units/sec over 1 day
        &(now + DAY),
        &(now + 2 * DAY), // duration = 1 DAY
        &true,
    );
    assert_eq!(f.client.get_stream(&stream_id).id, stream_id);

    // 2. Tighten policy: increase min_duration to 30 days and cap max_rate to 200_000
    let tightened_policy = crate::StreamPolicy {
        min_deposit: 500_000_000,
        min_duration: 30 * DAY, // Stream's 1-day duration violates this now!
        max_duration: 60 * DAY,
        min_rate: 0,
        max_rate: 200_000, // 200_000 units/sec
    };
    set_policy(&f, Some(f.token.clone()), tightened_policy.clone());

    // Grandfathering check A: Existing stream duration is grandfathered on top-up!
    // If top-up checked duration, it would fail with PolicyDurationBelowFloor.
    // Top up with valid rate: +8.64e9 -> total deposit = 1.728e10 over 86,400s -> rate = 200_000 <= max_rate
    f.client.mock_all_auths().top_up(&stream_id, &8_640_000_000);
    assert_eq!(f.client.get_stream(&stream_id).deposit, 17_280_000_000);

    // Grandfathering check B: If top-up pushes rate above max_rate ceiling, it violates policy
    // Adding +8.64e9 again -> total deposit = 2.592e10 -> rate = 300_000 > max_rate
    let res = f
        .client
        .mock_all_auths()
        .try_top_up(&stream_id, &8_640_000_000);
    assert_eq!(
        res.unwrap_err().unwrap(),
        StreamError::PolicyRateAboveCeiling
    );

    // Grandfathering check C: Cancellation always succeeds regardless of policy (Anti-brick invariant)
    f.advance_time(2 * DAY); // reach after start
    let cancel_res = f
        .client
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &stream_id);
    assert!(cancel_res.is_ok());
    assert_eq!(
        f.client.get_stream(&stream_id).status,
        crate::StreamStatus::Cancelled
    );
}

#[test]
fn test_stream_policy_multi_token_boundaries() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();

    // Register a second token (e.g. issued token)
    let sac2 = f
        .env
        .register_stellar_asset_contract_v2(Address::generate(&f.env));
    let token2 = sac2.address();
    StellarAssetClient::new(&f.env, &token2).mint(&f.sender, &DEPOSIT);
    TokenClient::new(&f.env, &token2).mock_all_auths().approve(
        &f.sender,
        &f.client.address,
        &DEPOSIT,
        &200,
    );

    // Amounts are scaled above the contract-wide MIN_STREAM_DEPOSIT (#78).
    // Set Global policy: min_deposit = 1_000_000_000
    set_policy(
        &f,
        None,
        crate::StreamPolicy {
            min_deposit: 1_000_000_000,
            min_duration: 0,
            max_duration: 0,
            min_rate: 0,
            max_rate: 0,
        },
    );

    // Set Token1 specific policy: min_deposit = 50_000_000
    set_policy(
        &f,
        Some(f.token.clone()),
        crate::StreamPolicy {
            min_deposit: 50_000_000,
            min_duration: 0,
            max_duration: 0,
            min_rate: 0,
            max_rate: 0,
        },
    );

    // Token1 allows deposit of 100_000_000 (> 50_000_000)
    let id1 = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &100_000_000,
        &(now + DAY),
        &(now + 2 * DAY),
        &true,
    );
    assert!(id1 > 0);

    // Token2 falls back to global policy (min_deposit = 1_000_000_000)
    // Deposit of 100_000_000 is rejected on Token2
    let res = f.client.mock_all_auths().try_create_stream(
        &f.sender,
        &f.recipient,
        &token2,
        &100_000_000,
        &(now + DAY),
        &(now + 2 * DAY),
        &true,
    );
    assert_eq!(
        res.unwrap_err().unwrap(),
        StreamError::PolicyDepositBelowFloor
    );

    // Token2 allows deposit of 1_000_000_000
    let id2 = f.client.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &token2,
        &1_000_000_000,
        &(now + DAY),
        &(now + 2 * DAY),
        &true,
    );
    assert!(id2 > 0);
}

// ------------------------------------------------ rate renegotiation (#54) --

/// A ten-day window, so whole-day boundaries produce exact `owed` values.
const RENEGOTIATION_DURATION: u64 = 10 * DAY;

/// A stream funded at ledger time 0, advanced `at` seconds into its window.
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

/// Zero segments is not a special case of the schedule math: it must return the
/// single-window formula for every input, error included. Pinned around the
/// window edges and against the pure `streamed_at` the pre-feature contract
/// called, which is the differential the old-vs-new comparison needs.
#[test]
fn empty_plan_matches_single_window_formula() {
    let env = Env::default();
    env.mock_all_auths();
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let token = Address::generate(&env);
    let start = 1_000u64;
    let empty = soroban_sdk::Vec::<RateSegment>::new(&env);

    for duration in [
        1u64,
        2,
        60,
        DAY,
        RENEGOTIATION_DURATION,
        MAX_DURATION_SECONDS,
    ] {
        for deposit in [1i128, 999, DEPOSIT, i128::MAX / 2] {
            let s = Stream {
                id: 1,
                sender: sender.clone(),
                recipient: recipient.clone(),
                token: token.clone(),
                deposit,
                withdrawn: 0,
                start_time: start,
                end_time: start + duration,
                cancelable: false,
                status: StreamStatus::Active,
                use_oracle: Some(false),
            };
            for offset in [0u64, 1, duration / 2, duration - 1, duration, duration + 1] {
                let now = start + offset;
                let single = streamed_amount_at(&s, now);
                let plan = streamed_amount_at_segments(&s, now, &empty);
                assert_eq!(
                    single, plan,
                    "empty schedule diverged at offset {offset} of a {duration}s window"
                );
                assert_eq!(
                    streamed_at(deposit, duration, offset.min(duration)),
                    plan,
                    "empty schedule diverged from the pure rate function"
                );
                assert_eq!(available_amount_at_segments(&s, now, &empty), single);
                if let Ok(streamed) = single {
                    let (recipient_leg, sender_leg) =
                        cancel_amounts_at_segments(&s, now, &empty).unwrap();
                    assert_eq!(recipient_leg, streamed);
                    assert_eq!(recipient_leg + sender_leg, deposit);
                } else {
                    assert!(cancel_amounts_at_segments(&s, now, &empty).is_err());
                }
            }
        }
    }
}

// ------------------------------------------------- schema record versioning --
//
// Storage layout versioning: every persisted record carries an explicit version
// tag on write, the legacy untagged layout stays readable, an unknown version
// fails closed on every path, and one record can be re-encoded by anyone,
// idempotently.

/// The legacy (v1) layout is a bare `Stream` map: exactly these eleven keys, in
/// declaration order, and no version tag anywhere.
const V1_STREAM_FIELDS: [&str; 11] = [
    "id",
    "sender",
    "recipient",
    "token",
    "deposit",
    "withdrawn",
    "start_time",
    "end_time",
    "cancelable",
    "status",
    "use_oracle",
];

/// Converts a host value to its XDR form.
fn to_scval(env: &Env, val: soroban_sdk::Val) -> soroban_sdk::xdr::ScVal {
    use soroban_sdk::TryFromVal;
    soroban_sdk::xdr::ScVal::try_from_val(env, &val).unwrap()
}

/// Converts an XDR value back to its host form.
fn to_host(env: &Env, scval: &soroban_sdk::xdr::ScVal) -> soroban_sdk::Val {
    use soroban_sdk::TryFromVal;
    soroban_sdk::Val::try_from_val(env, scval).unwrap()
}

/// Puts every map inside an ScVal into XDR canonical order. A host map is
/// stored key-ordered and refuses an out-of-order one on import, so this is the
/// wire form a record really has — whatever order its fields were declared in.
fn canonicalize(scval: soroban_sdk::xdr::ScVal) -> soroban_sdk::xdr::ScVal {
    use soroban_sdk::xdr::{ScMap, ScMapEntry, ScVal, ScVec};
    match scval {
        ScVal::Map(Some(ScMap(entries))) => {
            let mut sorted: std::vec::Vec<ScMapEntry> = entries
                .into_iter()
                .map(|entry| ScMapEntry {
                    key: canonicalize(entry.key),
                    val: canonicalize(entry.val),
                })
                .collect();
            sorted.sort();
            ScVal::Map(Some(ScMap(sorted.try_into().unwrap())))
        }
        ScVal::Vec(Some(ScVec(values))) => ScVal::Vec(Some(ScVec(
            values
                .into_iter()
                .map(canonicalize)
                .collect::<std::vec::Vec<_>>()
                .try_into()
                .unwrap(),
        ))),
        other => other,
    }
}

/// The map keys of an XDR map value, as strings, in sorted order: host maps
/// are key-ordered, so the wire order is a property of the encoding, not of
/// the declaration.
fn scval_map_keys(map: &soroban_sdk::xdr::ScVal) -> Vec<&str> {
    use soroban_sdk::xdr::ScVal;
    let ScVal::Map(Some(entries)) = map else {
        panic!("expected an ScVal map, got {map:?}");
    };
    let mut keys: Vec<&str> = entries
        .iter()
        .map(|entry| match &entry.key {
            ScVal::Symbol(sym) => std::str::from_utf8(&sym.0[..]).unwrap(),
            other => panic!("unexpected map key {other:?}"),
        })
        .collect();
    keys.sort();
    keys
}

/// The field names of a layout, in the order the host stores them.
fn sorted_field_names(fields: &[&'static str]) -> Vec<&'static str> {
    let mut names = fields.to_vec();
    names.sort_unstable();
    names
}

/// Hand-encodes the legacy v1 blob for `s` as raw XDR: a map of the eleven
/// original field names, assembled from per-field ScVals rather than through
/// `Stream`'s own derive, so the test pins the *wire layout*.
fn hand_encode_v1_blob(env: &Env, s: &crate::Stream) -> soroban_sdk::xdr::ScVal {
    use soroban_sdk::xdr::{ScMap, ScMapEntry, ScSymbol, ScVal};
    let fields: std::vec::Vec<(&str, soroban_sdk::Val)> = std::vec![
        ("id", s.id.into_val(env)),
        ("sender", s.sender.into_val(env)),
        ("recipient", s.recipient.into_val(env)),
        ("token", s.token.into_val(env)),
        ("deposit", s.deposit.into_val(env)),
        ("withdrawn", s.withdrawn.into_val(env)),
        ("start_time", s.start_time.into_val(env)),
        ("end_time", s.end_time.into_val(env)),
        ("cancelable", s.cancelable.into_val(env)),
        ("status", s.status.into_val(env)),
        ("use_oracle", s.use_oracle.into_val(env)),
    ];
    let entries: std::vec::Vec<ScMapEntry> = fields
        .into_iter()
        .map(|(name, val)| ScMapEntry {
            key: ScVal::Symbol(ScSymbol(name.as_bytes().to_vec().try_into().unwrap())),
            val: canonicalize(to_scval(env, val)),
        })
        .collect();
    canonicalize(ScVal::Map(Some(ScMap(entries.try_into().unwrap()))))
}

/// Overwrites a stored record with raw XDR, as a pre-versioning deploy would
/// have written it. Storage is contract-scoped, so the write happens inside the
/// contract's own context — the same footprint its entrypoints read.
fn store_raw_record(f: &Fixture, id: u64, blob: &soroban_sdk::xdr::ScVal) {
    let canonical = canonicalize(blob.clone());
    f.env.as_contract(&f.client.address, || {
        let val = to_host(&f.env, &canonical);
        f.env
            .storage()
            .persistent()
            .set(&crate::stream::DataKey::Stream(id), &val);
    });
}

fn raw_record(f: &Fixture, id: u64) -> soroban_sdk::xdr::ScVal {
    f.env.as_contract(&f.client.address, || {
        let val: soroban_sdk::Val = f
            .env
            .storage()
            .persistent()
            .get(&crate::stream::DataKey::Stream(id))
            .unwrap();
        to_scval(&f.env, val)
    })
}

#[test]
fn records_are_written_with_an_explicit_version_tag() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    assert_eq!(
        f.client.stream_record_version(&id),
        crate::CURRENT_STREAM_RECORD_VERSION
    );
    // The tag is on the wire, not inferred: the stored map names it.
    assert_eq!(
        scval_map_keys(&raw_record(&f, id)),
        sorted_field_names(&["stream", "version"])
    );
}

#[test]
fn an_unknown_stream_has_no_record_version() {
    let f = Fixture::setup();
    let client = f.client.mock_all_auths();
    let err = client.try_stream_record_version(&999).unwrap_err().unwrap();
    assert_eq!(err, StreamError::StreamNotFound);
    let err = client
        .try_migrate_stream_version(&999)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::StreamNotFound);
}

#[test]
fn xdr_v1_blob_migrates_to_a_field_for_field_identical_v2_record() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let native = f.client.get_stream(&id);
    // The natively-written record is the reference the migration must match.
    let native_blob = raw_record(&f, id);

    // The hand-encoder is faithful: it reproduces the derive's v1 output.
    let legacy = hand_encode_v1_blob(&f.env, &native);
    assert_eq!(
        legacy,
        canonicalize(to_scval(&f.env, native.into_val(&f.env))),
        "hand-encoded v1 blob diverged from the Stream wire layout"
    );
    assert_eq!(
        scval_map_keys(&legacy),
        sorted_field_names(&V1_STREAM_FIELDS)
    );

    // Downgrade the record in place to the legacy layout.
    store_raw_record(&f, id, &legacy);

    // A v1 record stays readable, and reports its version as 1.
    assert_eq!(
        f.client.stream_record_version(&id),
        crate::STREAM_RECORD_VERSION_V1
    );
    assert_eq!(f.client.get_stream(&id), native);

    let report = f.client.mock_all_auths().migrate_stream_version(&id);
    assert_eq!(
        report,
        crate::StreamVersionReport {
            stream_id: id,
            from_version: crate::STREAM_RECORD_VERSION_V1,
            to_version: crate::CURRENT_STREAM_RECORD_VERSION,
            migrated: true,
        }
    );

    // Field-for-field *and* byte-for-byte identical to the native v2 record.
    assert_eq!(raw_record(&f, id), native_blob);
    assert_eq!(f.client.get_stream(&id), native);
    assert_eq!(
        f.client.stream_record_version(&id),
        crate::CURRENT_STREAM_RECORD_VERSION
    );
}

#[test]
fn migrating_a_current_record_twice_is_a_no_op() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let before = raw_record(&f, id);
    let _ = f.env.events().all();

    let report = f.client.mock_all_auths().migrate_stream_version(&id);
    assert!(!report.migrated);
    assert_eq!(report.from_version, report.to_version);
    assert_eq!(report.to_version, crate::CURRENT_STREAM_RECORD_VERSION);
    assert_eq!(raw_record(&f, id), before);
    // No rewrite means no event: the second call is provably inert.
    assert!(f
        .env
        .events()
        .all()
        .filter_by_contract(&f.client.address)
        .events()
        .is_empty());

    // Idempotence is not a one-shot property.
    assert!(
        !f.client
            .mock_all_auths()
            .migrate_stream_version(&id)
            .migrated
    );
}

#[test]
fn migrating_a_legacy_record_emits_one_event_with_its_version_span() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let native = f.client.get_stream(&id);
    store_raw_record(&f, id, &hand_encode_v1_blob(&f.env, &native));
    let _ = f.env.events().all();

    f.client.mock_all_auths().migrate_stream_version(&id);
    let expected = crate::StreamRecordMigrated {
        stream_id: id,
        from_version: crate::STREAM_RECORD_VERSION_V1,
        to_version: crate::CURRENT_STREAM_RECORD_VERSION,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.client.address),
        [expected.to_xdr(&f.env, &f.client.address)],
    );
}

#[test]
fn an_unknown_record_version_fails_closed_on_every_path() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let unknown = crate::stream::VersionedStream {
        version: crate::CURRENT_STREAM_RECORD_VERSION + 1,
        stream: f.client.get_stream(&id),
    };
    store_raw_record(&f, id, &to_scval(&f.env, unknown.into_val(&f.env)));

    // Refuse to decode: a layout this build has never seen is never guessed at.
    let client = f.client.mock_all_auths();
    let attempts: std::vec::Vec<Result<(), Result<StreamError, soroban_sdk::InvokeError>>> = std::vec![
        client.try_get_stream(&id).map(|_| ()),
        client.try_available(&id).map(|_| ()),
        client.try_withdraw(&id, &1).map(|_| ()),
        client.try_withdraw_max(&id).map(|_| ()),
        client.try_cancel_stream(&f.sender, &id).map(|_| ()),
        client.try_top_up(&id, &1).map(|_| ()),
        client.try_stream_record_version(&id).map(|_| ()),
        client.try_migrate_stream_version(&id).map(|_| ()),
    ];
    for attempt in attempts {
        assert_eq!(
            attempt.unwrap_err().unwrap(),
            StreamError::SchemaVersionUnsupported
        );
    }
}

#[test]
fn a_record_of_unrecognisable_shape_is_refused_not_mis_decoded() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    // Neither the v1 field set nor the tagged layout: garbage must not decode
    // into a plausible-looking stream.
    let mut bogus = hand_encode_v1_blob(&f.env, &f.client.get_stream(&id));
    if let soroban_sdk::xdr::ScVal::Map(Some(map)) = &mut bogus {
        let mut entries: std::vec::Vec<soroban_sdk::xdr::ScMapEntry> =
            map.0.iter().cloned().collect();
        entries.retain(|entry| {
            !matches!(&entry.key, soroban_sdk::xdr::ScVal::Symbol(sym)
                if sym.0.iter().as_slice() == b"start_time"
                    || sym.0.iter().as_slice() == b"end_time")
        });
        *map = soroban_sdk::xdr::ScMap(entries.try_into().unwrap());
    }
    store_raw_record(&f, id, &bogus);
    let err = f
        .client
        .mock_all_auths()
        .try_get_stream(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::SchemaVersionUnsupported);
}

#[test]
fn accrual_is_identical_across_layouts_at_window_boundaries() {
    let f = Fixture::setup();
    // Two streams sharing one window: one forced back to the legacy layout, one
    // written natively. Their accrual must agree at every boundary.
    let legacy_id = f.create_stream(DEPOSIT, DAY, 4 * DAY, false);
    let native_id = f.create_stream(DEPOSIT, DAY, 4 * DAY, false);
    let legacy = f.client.get_stream(&legacy_id);
    store_raw_record(&f, legacy_id, &hand_encode_v1_blob(&f.env, &legacy));

    // Boundaries walked in order: before start, mid-window, end-1, end, past end.
    let mut before_end = None;
    for step in 0..6 {
        f.advance_time(DAY);
        let legacy_available = f.client.available(&legacy_id);
        assert_eq!(
            legacy_available,
            f.client.available(&native_id),
            "legacy and native layouts diverged at step {step}"
        );
        if step == 3 {
            before_end = Some(legacy_available);
        }
    }
    assert!(before_end.is_some());

    f.client.mock_all_auths().migrate_stream_version(&legacy_id);
    // Past the window end both records settle on the full deposit, and the
    // migrated record pays exactly what the native one owes.
    assert_eq!(
        f.client.available(&legacy_id),
        f.client.available(&native_id)
    );
    assert_eq!(f.client.available(&legacy_id), DEPOSIT);
    let paid = f.client.mock_all_auths().withdraw_max(&legacy_id);
    assert_eq!(paid, DEPOSIT);
}

/// The migration path's own Checks-Effects-Interactions trace: it never
/// transfers tokens, so a rewrite is `read -> write -> event` and nothing else.
#[test]
fn migrate_stream_version_operation_order_matches_golden() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let native = f.client.get_stream(&id);
    store_raw_record(&f, id, &hand_encode_v1_blob(&f.env, &native));

    crate::cei_trace::begin();
    f.client.mock_all_auths().migrate_stream_version(&id);
    let actual = crate::cei_trace::finish();

    assert_eq!(
        actual,
        include_str!("../test_orderings/migrate_stream_version.txt").trim_end()
    );
}

// ---------------------------------------------- consented sender transfers --
//
// The payer role moves only on the recipient's consent: the sender proposes a
// new sender with a nonce and a window, the recipient executes it (or anybody
// reclaims it after the window), the hop is written to an append-only sender
// log, both discovery indexes are re-pointed, and the deposit's refund claim
// follows only when the proposal said it should.

/// MMIX 64-bit linear congruential generator: the schedule shapes in
/// [`piecewise_accrual_matches_the_reference_models`] must be reproducible from
/// the seed alone, so a CI failure can be re-run exactly without a corpus file.
struct ScheduleRng(u64);

impl ScheduleRng {
    fn next_u64(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0 >> 1
    }

    fn below(&mut self, bound: u64) -> u64 {
        if bound == 0 {
            0
        } else {
            self.next_u64() % bound
        }
    }
}

/// One stored proposal as the outside world expects to see it, tracked
/// independently of the contract's own storage.
#[derive(Clone)]
struct ExpectedProposal {
    target: Address,
    nonce: u64,
    rights: bool,
    expires_at: u64,
}

/// Seconds of `segment`'s window elapsed at `now`, written straight from the
/// definition rather than through the contract's helper.
fn window_elapsed(window_start: u64, window_end: u64, now: u64) -> u64 {
    if now <= window_start {
        0
    } else if now >= window_end {
        window_end - window_start
    } else {
        now - window_start
    }
}

/// The rounding-error analysis for piecewise accrual: `trials_count` randomly
/// shaped schedules, priced at randomly probed timestamps, against two models
/// that share no code with the contract path.
///
/// * A segment in the shape `accept_rate_change` writes (`allocation = rate *
///   window`, `basis_seconds = window`) must accrue *exactly* `rate * elapsed`:
///   an integer product with no division and therefore no residue. Every diff
///   against this model is the funds bug #54 warns about, and it is asserted to
///   be zero.
/// * A segment that carries an old `allocation / basis_seconds` pair through a
///   clip (the head of a schedule, whose basis is the original full duration)
///   does not divide evenly, so it is checked against a `u128` long-division
///   model, floor included.
///
/// Each trial also re-checks the invariants a wrong rounding would break:
/// accrual is monotone in `now`, never exceeds the sum of the allocations, and
/// for an all-exact schedule reaches exactly that sum at `end_time`. Returns the
/// number of windows priced, so a caller can report the size of its run.
fn price_random_schedules(trials_count: usize) -> usize {
    // Host objects live per-`Env`, so schedules are built in chunks and each
    // chunk's environment is dropped before the next one starts.
    const TRIALS_PER_ENV: usize = 1_000;
    let mut windows = 0usize;

    /// One window of a randomly shaped schedule, in the model's own terms.
    struct Shape {
        start_time: u64,
        length: u64,
        allocation: i128,
        basis_seconds: u64,
        /// `Some(rate)` for a window `accept_rate_change` wrote, `None` for a
        /// clipped head whose basis is the original, longer duration.
        rate: Option<i128>,
    }

    let mut rng = ScheduleRng(0x5EED_54F5_0000_0001);
    let mut trials = 0usize;
    while trials < trials_count {
        let env = Env::default();
        let sender = Address::generate(&env);
        let recipient = Address::generate(&env);
        let token = Address::generate(&env);
        for _ in 0..TRIALS_PER_ENV.min(trials_count - trials) {
            trials += 1;

            let start_time = rng.below(1_000);
            let mut cursor = start_time;
            let mut totals = 0i128;
            let mut exact = true;
            let mut shapes: Vec<Shape> = Vec::new();
            let mut segments = soroban_sdk::Vec::new(&env);
            for _ in 0..1 + rng.below(5) {
                let length = 1 + rng.below(500);
                let rate = 1 + rng.below(1_000_000) as i128;
                // Half the windows carry the shape acceptance writes, the rest
                // a clipped head: a basis longer than the window it covers.
                let head_shaped = rng.below(2) == 0;
                exact &= !head_shaped;
                let basis_seconds = if head_shaped {
                    length * (1 + rng.below(3))
                } else {
                    length
                };
                let allocation = rate * length as i128;
                shapes.push(Shape {
                    start_time: cursor,
                    length,
                    allocation,
                    basis_seconds,
                    rate: if head_shaped { None } else { Some(rate) },
                });
                segments.push_back(RateSegment {
                    start_time: cursor,
                    end_time: cursor + length,
                    allocation,
                    basis_seconds,
                });
                totals += allocation;
                cursor += length;
                windows += 1;
            }
            let end_time = cursor;
            let stream = Stream {
                id: 1,
                sender: sender.clone(),
                recipient: recipient.clone(),
                token: token.clone(),
                deposit: totals,
                withdrawn: 0,
                start_time,
                end_time,
                cancelable: false,
                status: StreamStatus::Active,
                use_oracle: Some(false),
            };

            // Ascending probes, so the monotonicity assertion has an ordering
            // to check: before the window, inside it, and past its end.
            let mut probes: Vec<u64> = Vec::new();
            probes.push(start_time.saturating_sub(1));
            probes.push(end_time + 1);
            for _ in 0..4 {
                probes.push(rng.below(end_time + 2));
            }
            probes.sort_unstable();

            let mut previous = 0i128;
            for now in probes.iter() {
                let mut floor_model = 0i128;
                let mut exact_model = 0i128;
                for shape in shapes.iter() {
                    let elapsed =
                        window_elapsed(shape.start_time, shape.start_time + shape.length, *now);
                    let product = (shape.allocation as u128) * (elapsed as u128);
                    floor_model += (product / shape.basis_seconds as u128)
                        .min(shape.allocation as u128) as i128;
                    exact_model += shape.rate.map_or(0, |rate| rate * elapsed as i128);
                }
                let accrued = streamed_amount_at_segments(&stream, *now, &segments)
                    .unwrap_or_else(|error| panic!("{error:?} in trial {trials} at {now}"));

                assert!(
                    accrued >= 0 && accrued <= totals,
                    "trial {trials} at {now}: {accrued} escaped [0, {totals}]"
                );
                assert!(
                    accrued >= previous,
                    "trial {trials}: accrual went backwards at {now}"
                );
                previous = accrued;
                assert_eq!(
                    accrued, floor_model,
                    "trial {trials} at {now}: contract disagreed with the u128 model"
                );
                if exact {
                    assert_eq!(
                        accrued, exact_model,
                        "trial {trials} at {now}: an exact schedule rounded"
                    );
                }
            }

            if exact {
                assert_eq!(
                    streamed_amount_at_segments(&stream, end_time, &segments).unwrap(),
                    totals,
                    "trial {trials}: an exact schedule did not settle at its deposit"
                );
            }
        }
    }
    assert_eq!(trials, trials_count);
    windows
}

/// The suite-facing run: enough random schedules to catch a rounding change the
/// moment it lands, without turning `cargo test` into a benchmark.
#[test]
fn piecewise_accrual_matches_the_reference_models() {
    let windows = price_random_schedules(20_000);
    std::println!("ROUNDING ANALYSIS: 20_000 segment sets, {windows} windows priced, 0 diffs");
}

/// The review-facing run: 10^6 random segment sets, the number #54 asks a rate
/// change to be checked against. Ignored in the default suite because pricing a
/// million host-object schedules takes minutes; run it deliberately with
/// `cargo test --lib -- --ignored --nocapture` when a schedule change needs the
/// full analysis in the PR.
#[test]
#[ignore]
fn piecewise_accrual_rounding_analysis_over_a_million_schedules() {
    let windows = price_random_schedules(1_000_000);
    std::println!("ROUNDING ANALYSIS: 1_000_000 segment sets, {windows} windows priced, 0 diffs");
}

// ------------------------------------------------------------- refund routing --

/// Routes `id`'s refund claim to `target`, acting as `caller`, asserting that
/// the amendment was accepted.
fn route_refund(f: &Fixture, caller: &Address, id: u64, target: &Address) {
    f.client
        .mock_all_auths()
        .set_refund_target(caller, &id, target);
}

/// The sum of every token in play. The fixture mints `2 * DEPOSIT` to the
/// sender and nothing else, so this total is conserved through creation,
/// routing, withdrawal and cancellation — a routed refund must move the
/// remainder between the escrow and a destination, never create or destroy it.
fn total_supply(f: &Fixture, holders: &[Address]) -> i128 {
    let token = TokenClient::new(&f.env, &f.token);
    holders.iter().map(|holder| token.balance(holder)).sum()
}

#[test]
fn a_routed_refund_pays_the_designated_address_and_nobody_else() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let vault = Address::generate(&f.env);
    let all = std::vec![
        f.sender.clone(),
        f.recipient.clone(),
        vault.clone(),
        f.client.address.clone(),
    ];
    let supply_before = total_supply(&f, &all);

    f.advance_time(2 * DAY);
    let accrued = f.client.available(&id);
    assert!(
        accrued > 0,
        "some of the stream must have accrued to cancel"
    );

    route_refund(&f, &f.sender, id, &vault);
    assert_eq!(f.client.refund_target(&id), vault);

    f.client.mock_all_auths().cancel_stream(&f.sender, &id);

    let token = TokenClient::new(&f.env, &f.token);
    assert_eq!(
        token.balance(&f.recipient),
        accrued,
        "the accrued leg is identical to an unrouted cancel"
    );
    assert_eq!(
        token.balance(&vault),
        DEPOSIT - accrued,
        "the remainder follows the routing"
    );
    assert_eq!(
        token.balance(&f.sender),
        DEPOSIT,
        "routing a refund is not a payment to the sender"
    );
    assert_eq!(
        token.balance(&f.client.address),
        0,
        "cancellation drains the escrow exactly"
    );
    assert_eq!(
        total_supply(&f, &all),
        supply_before,
        "conservation holds across a routed cancellation"
    );
    assert_eq!(f.client.get_stream(&id).status, StreamStatus::Cancelled);
}

#[test]
fn a_stream_can_be_created_with_its_refund_already_routed() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let vault = Address::generate(&f.env);
    let id = f.client.mock_all_auths().create_stream_with_refund(
        &f.sender,
        &f.recipient,
        &f.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + 11 * DAY),
        &false,
        &vault,
    );

    // A destination, not a role: everything the sender owns stays theirs.
    assert_eq!(f.client.refund_target(&id), vault);
    assert_eq!(f.client.get_stream(&id).sender, f.sender);
    assert_eq!(f.client.get_stream(&id).deposit, DEPOSIT);
    assert_eq!(f.client.sender_history(&id).sender_at_creation, f.sender);
    assert!(f.client.sender_history(&id).transfers.is_empty());

    // The plain creation path still refunds its sender — the routing is per
    // stream, never global.
    let plain = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    assert_eq!(f.client.refund_target(&plain), f.sender);

    f.advance_time(2 * DAY);
    let accrued = f.client.available(&id);
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let token = TokenClient::new(&f.env, &f.token);
    assert_eq!(token.balance(&vault), DEPOSIT - accrued);
    assert_eq!(token.balance(&f.recipient), accrued);
    assert_eq!(
        token.balance(&f.sender),
        0,
        "the sender paid for both streams and receives nothing back"
    );
}

#[test]
fn routing_to_the_address_that_already_holds_the_claim_is_refused() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let vault = Address::generate(&f.env);

    // At creation the claim sits with the sender by definition.
    assert_eq!(
        f.client
            .mock_all_auths()
            .try_create_stream_with_refund(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
                &f.sender,
            )
            .unwrap_err()
            .unwrap(),
        StreamError::RefundTargetUnchanged
    );

    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    assert_eq!(
        f.client
            .mock_all_auths()
            .try_set_refund_target(&f.sender, &id, &f.sender)
            .unwrap_err()
            .unwrap(),
        StreamError::RefundTargetUnchanged,
        "an unrouted stream is already refunding its sender"
    );

    route_refund(&f, &f.sender, id, &vault);
    assert_eq!(
        f.client
            .mock_all_auths()
            .try_set_refund_target(&f.sender, &id, &vault)
            .unwrap_err()
            .unwrap(),
        StreamError::RefundTargetUnchanged,
        "restating the live target is the same no-op"
    );

    // Undoing a routing is a real change, because the pinned target differs
    // from the role holder's address.
    route_refund(&f, &f.sender, id, &f.sender);
    assert_eq!(f.client.refund_target(&id), f.sender);

    // A stream created routed refuses to re-state its own target too.
    let routed = f.client.mock_all_auths().create_stream_with_refund(
        &f.sender,
        &f.recipient,
        &f.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + 2 * DAY),
        &false,
        &vault,
    );
    assert_eq!(
        f.client
            .mock_all_auths()
            .try_set_refund_target(&f.sender, &routed, &vault)
            .unwrap_err()
            .unwrap(),
        StreamError::RefundTargetUnchanged
    );
}

#[test]
fn routing_never_touches_the_accrual_math() {
    let f = Fixture::setup();
    let plain = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let routed = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let vault = Address::generate(&f.env);
    route_refund(&f, &f.sender, routed, &vault);

    let token = TokenClient::new(&f.env, &f.token);
    // Get both streams past their start so every step below has something to
    // claim.
    f.advance_time(2 * DAY);
    let mut paid_each = 0i128;
    for _ in 0..5 {
        f.advance_time(DAY);
        assert_eq!(
            f.client.available(&plain),
            f.client.available(&routed),
            "routing cannot change what accrues"
        );
        let claim = f.client.available(&routed) / 2;
        assert!(claim > 0);
        f.client.mock_all_auths().withdraw(&plain, &claim);
        f.client.mock_all_auths().withdraw(&routed, &claim);
        paid_each += claim;
        assert_eq!(
            token.balance(&f.recipient),
            paid_each * 2,
            "both legs pay the recipient from their own escrow"
        );
        assert_eq!(f.client.get_stream(&routed).withdrawn, paid_each);
        assert_eq!(
            f.client.refund_target(&routed),
            vault,
            "withdrawals do not disturb the routing"
        );
        assert_eq!(f.client.refund_target(&plain), f.sender);
    }

    // The records are the same machine with a different id: routing lives in
    // its own key precisely so that nothing in the stream layout changes.
    let a = f.client.get_stream(&plain);
    let mut b = f.client.get_stream(&routed);
    b.id = a.id;
    assert_eq!(
        a, b,
        "a routed stream stores the same record as an unrouted one"
    );

    // Same deposit, same accrual, so the same remainder is on offer — only its
    // destination differs.
    let accrued = f.client.available(&routed);
    assert_eq!(accrued, f.client.available(&plain));
    let remainder = DEPOSIT - paid_each - accrued;
    assert!(remainder > 0);

    f.client.mock_all_auths().cancel_stream(&f.sender, &plain);
    assert_eq!(
        token.balance(&f.sender),
        remainder,
        "unrouted: the sender is paid"
    );
    assert_eq!(token.balance(&vault), 0);

    f.client.mock_all_auths().cancel_stream(&f.sender, &routed);
    assert_eq!(
        token.balance(&vault),
        remainder,
        "routed: the same amount, a different address"
    );
    assert_eq!(token.balance(&f.sender), remainder, "one of two refunds");
    assert_eq!(token.balance(&f.client.address), 0, "both escrows drained");
}

#[test]
fn a_terminal_stream_has_no_remainder_to_route() {
    let f = Fixture::setup();
    let vault = Address::generate(&f.env);

    // Cancelled: the refund already went out, so there is nothing left to aim.
    let cancelled = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.client
        .mock_all_auths()
        .cancel_stream(&f.sender, &cancelled);
    assert_eq!(
        f.client
            .mock_all_auths()
            .try_set_refund_target(&f.sender, &cancelled, &vault)
            .unwrap_err()
            .unwrap(),
        StreamError::StreamNotActive
    );
    assert_eq!(f.client.refund_target(&cancelled), f.sender);

    // Depleted: the deposit is entirely the recipient's, so a refund claim on
    // it would be a claim on zero.
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    f.advance_time(11 * DAY);
    assert_eq!(f.client.mock_all_auths().withdraw_max(&id), DEPOSIT);
    assert_eq!(f.client.get_stream(&id).status, StreamStatus::Depleted);
    assert_eq!(
        f.client
            .mock_all_auths()
            .try_set_refund_target(&f.sender, &id, &vault)
            .unwrap_err()
            .unwrap(),
        StreamError::StreamNotActive
    );

    // A routing taken while active still reads after the stream ends.
    let routed = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    route_refund(&f, &f.sender, routed, &vault);
    f.client.mock_all_auths().cancel_stream(&f.sender, &routed);
    assert_eq!(f.client.refund_target(&routed), vault);
}

#[test]
fn routing_overwrites_one_key_per_stream_and_keeps_it_warm() {
    use soroban_sdk::testutils::storage::Persistent as _;

    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let key = || crate::stream::DataKey::RefundTarget(id);
    let ttl = || {
        f.env.as_contract(&f.client.address, || {
            f.env.storage().persistent().get_ttl(&key())
        })
    };

    // Unrouted: no key at all, so the default fallback costs nothing on write.
    assert!(
        !f.env.as_contract(&f.client.address, || f
            .env
            .storage()
            .persistent()
            .has(&key())),
        "a stream that never routed has no refund key"
    );

    let vault = Address::generate(&f.env);
    let second = Address::generate(&f.env);
    route_refund(&f, &f.sender, id, &vault);
    assert!(f.env.as_contract(&f.client.address, || f
        .env
        .storage()
        .persistent()
        .has(&key())));
    assert_eq!(ttl(), crate::stream::TTL_EXTEND_LEDGERS);

    // Re-routing replaces the value under the same key rather than appending a
    // history: the growth this feature costs is one Address per routed stream,
    // once, however many amendments follow.
    for _ in 0..4 {
        route_refund(&f, &f.sender, id, &second);
        route_refund(&f, &f.sender, id, &vault);
    }
    assert_eq!(f.client.refund_target(&id), vault);
    assert!(f.env.as_contract(&f.client.address, || f
        .env
        .storage()
        .persistent()
        .has(&key())));

    // Reading the routing extends the same key, so a long-lived routed stream
    // does not go cold between amendments.
    f.env.ledger().with_mut(|li| {
        li.sequence_number +=
            crate::stream::TTL_EXTEND_LEDGERS - crate::stream::TTL_THRESHOLD_LEDGERS + 1
    });
    assert!(ttl() < crate::stream::TTL_THRESHOLD_LEDGERS);
    assert_eq!(f.client.refund_target(&id), vault);
    assert_eq!(ttl(), crate::stream::TTL_EXTEND_LEDGERS);
}

#[test]
fn refund_routing_operation_order_matches_golden() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let vault = Address::generate(&f.env);

    crate::cei_trace::begin();
    f.advance_time(2 * DAY);
    route_refund(&f, &f.sender, id, &vault);
    // The routed cancellation: state first, then the event, then both payout
    // legs — the destination is resolved before anything is written.
    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let lifecycle = crate::cei_trace::finish();
    assert_eq!(
        lifecycle,
        include_str!("../test_orderings/refund_routing.txt").trim_end()
    );
}

// ------------------------------------------------- batch withdraw (#205) ---

// -------------------------------------------- release-line storage reads ----

/// The struct-field symbol the SDK keys a `Stream` record by for the oracle
/// flag — a map key, not a Rust name, on the wire.
fn oracle_key() -> soroban_sdk::xdr::ScVal {
    soroban_sdk::xdr::ScVal::Symbol(soroban_sdk::xdr::ScSymbol("use_oracle".try_into().unwrap()))
}

/// The `Stream` record as an already-deployed instance wrote it: this build's
/// own encoding of `s` with the `use_oracle` key removed. Derived by
/// subtraction rather than written out field by field, so it stays the
/// pre-oracle shape even as the rest of the struct moves.
fn pre_oracle_stream_record(env: &Env, s: &Stream) -> soroban_sdk::xdr::ScVal {
    use soroban_sdk::xdr::{self, VecM};
    use soroban_sdk::{TryFromVal, TryIntoVal, Val};

    let val: Val = s.try_into_val(env).expect("encode stream");
    let written = xdr::ScVal::try_from_val(env, &val).expect("stream scval");
    let map = match written {
        xdr::ScVal::Map(Some(ref m)) => m.clone(),
        other => panic!("a stream is not encoded as a map: {other:?}"),
    };
    let entries: Vec<xdr::ScMapEntry> = map
        .0
        .iter()
        .filter(|e| e.key != oracle_key())
        .cloned()
        .collect();
    assert_eq!(
        map.0.len() - entries.len(),
        1,
        "the current encoding must carry exactly one `use_oracle` key to drop"
    );
    xdr::ScVal::Map(Some(xdr::ScMap(
        VecM::try_from(entries).expect("pre-oracle map"),
    )))
}

// ------------------------------------------------------------ pause / resume

#[test]
fn pause_freezes_accrual_and_resume_continues_from_the_frozen_point() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
    f.advance_time(2 * DAY);
    let before = f.client.available(&id);
    assert_eq!(before, DEPOSIT / 5);

    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    f.advance_time(3 * DAY);
    assert_eq!(f.client.available(&id), before, "accrual must freeze");

    f.client.mock_all_auths().resume_stream(&f.sender, &id);
    let s = f.client.get_stream(&id);
    assert_eq!(s.end_time - s.start_time, 10 * DAY, "rate is unchanged");
    assert_eq!(f.client.available(&id), before);

    f.advance_time(DAY);
    assert_eq!(f.client.available(&id), 3 * DEPOSIT / 10);

    // The full deposit still streams, three days later than planned.
    f.advance_time(7 * DAY);
    assert_eq!(f.client.available(&id), DEPOSIT);
}

#[test]
fn withdraw_and_cancel_while_paused_use_the_frozen_amount() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(DAY);
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    f.advance_time(DAY);
    let frozen = DEPOSIT / 10;
    f.client.mock_all_auths().withdraw(&id, &frozen);
    let err = f
        .client
        .mock_all_auths()
        .try_withdraw(&id, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::AmountExceedsAvailable);

    f.client.mock_all_auths().cancel_stream(&f.sender, &id);
    let s = f.client.get_stream(&id);
    assert_eq!(s.withdrawn, frozen);
}

#[test]
fn only_the_sender_pauses_and_double_transitions_are_rejected() {
    let f = Fixture::setup_quiet();
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
    let err = f
        .client
        .mock_all_auths()
        .try_pause_stream(&f.recipient, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotAuthorized);
    let err = f
        .client
        .mock_all_auths()
        .try_resume_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InvalidPauseTransition);
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    let err = f
        .client
        .mock_all_auths()
        .try_pause_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InvalidPauseTransition);
}

// ----------------------------- pause / resume accrual conservation proptests --

fn assert_pause_resume_conservation(
    f: &Fixture,
    id: u64,
    context: &str,
) -> Result<(), TestCaseError> {
    let s = f.client.get_stream(&id);
    let contract_balance = TokenClient::new(&f.env, &f.token).balance(&f.client.address);

    match s.status {
        StreamStatus::Active => {
            let available = f.client.available(&id);
            prop_assert!(
                available >= 0,
                "{}: stream {} available negative: {}",
                context,
                id,
                available
            );
            prop_assert!(
                s.withdrawn >= 0,
                "{}: stream {} withdrawn negative: {}",
                context,
                id,
                s.withdrawn
            );
            prop_assert!(
                s.withdrawn + available <= s.deposit,
                "{}: stream {} payout exceeds deposit: {} + {} > {}",
                context,
                id,
                s.withdrawn,
                available,
                s.deposit
            );
            let refundable = s.deposit - (s.withdrawn + available);
            prop_assert!(
                refundable >= 0,
                "{}: stream {} refundable negative: {}",
                context,
                id,
                refundable
            );
            // Conservation invariant: deposit == withdrawn + refundable + remaining_streamable (available)
            prop_assert_eq!(
                s.deposit,
                s.withdrawn + refundable + available,
                "{}: stream {} conservation invariant failed: deposit != withdrawn + refundable + available",
                context,
                id
            );
            // Contract token balance conservation
            prop_assert_eq!(
                contract_balance,
                s.deposit - s.withdrawn,
                "{}: stream {} contract balance mismatch: {} != {}",
                context,
                id,
                contract_balance,
                s.deposit - s.withdrawn
            );
        }
        StreamStatus::Depleted => {
            prop_assert_eq!(
                s.withdrawn,
                s.deposit,
                "{}: depleted stream {} withdrawn != deposit",
                context,
                id
            );
            prop_assert_eq!(
                f.client.available(&id),
                0,
                "{}: depleted stream {} available != 0",
                context,
                id
            );
            prop_assert_eq!(
                contract_balance,
                0,
                "{}: depleted stream {} contract balance != 0",
                context,
                id
            );
        }
        StreamStatus::Cancelled => {
            prop_assert_eq!(
                f.client.available(&id),
                0,
                "{}: cancelled stream {} available != 0",
                context,
                id
            );
            prop_assert_eq!(
                contract_balance,
                0,
                "{}: cancelled stream {} contract balance != 0",
                context,
                id
            );
        }
    }
    Ok(())
}

/// Proptest suite proving pause_stream and resume_stream preserve value conservation
/// across random sequences of pause, resume, top_up, withdraw, withdraw_max, and
/// ledger time advances.
#[test]
fn property_pause_resume_accrual_conservation() {
    const SEEDS: [u64; 3] = [0x51A7_0001, 0x51A7_0002, 0x51A7_0003];
    const CASES_PER_SEED: u32 = 16;

    let sequence = proptest::collection::vec(any::<(u8, u16, u16)>(), 1..65);
    for seed in SEEDS {
        let mut runner = TestRunner::new(ProptestConfig {
            cases: CASES_PER_SEED,
            rng_seed: RngSeed::Fixed(seed),
            ..ProptestConfig::default()
        });
        if let Err(error) = runner.run(&sequence, |steps| run_pause_resume_sequence(seed, &steps)) {
            panic!("pause-resume accrual conservation failed with seed {seed:#x}: {error}");
        }
    }
}

fn run_pause_resume_sequence(seed: u64, steps: &[(u8, u16, u16)]) -> Result<(), TestCaseError> {
    let f = Fixture::setup_quiet();

    // Ensure sender has ample mint and allowance for dynamic top-ups
    StellarAssetClient::new(&f.env, &f.token).mint(&f.sender, &(1_000_000 * DEPOSIT));
    StellarAssetClient::new(&f.env, &f.token).approve(
        &f.sender,
        &f.client.address,
        &(1_000_000 * DEPOSIT),
        &1_000_000u32,
    );

    let duration = 1000u64;
    let initial_deposit = DEPOSIT;
    let id = f.create_stream(initial_deposit, 0, duration, true);

    let mut is_paused = false;
    let mut frozen_available = 0i128;

    assert_pause_resume_conservation(&f, id, "initial state")?;

    for (step_idx, &(op, first, second)) in steps.iter().enumerate() {
        let context = format!("seed {seed:#x}, step {step_idx}, op {op}");
        let s = f.client.get_stream(&id);

        match op % 6 {
            0 => {
                // Pause action
                if !is_paused && s.status == StreamStatus::Active {
                    frozen_available = f.client.available(&id);
                    f.client.mock_all_auths().pause_stream(&f.sender, &id);
                    is_paused = true;
                    let avail = f.client.available(&id);
                    prop_assert_eq!(
                        avail,
                        frozen_available,
                        "{}: available after pause must match frozen amount",
                        context
                    );
                } else if is_paused && s.status == StreamStatus::Active {
                    let err = f
                        .client
                        .mock_all_auths()
                        .try_pause_stream(&f.sender, &id)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(
                        err,
                        StreamError::InvalidPauseTransition,
                        "{}: double pause must fail",
                        context
                    );
                }
            }
            1 => {
                // Resume action
                if is_paused && s.status == StreamStatus::Active {
                    f.client.mock_all_auths().resume_stream(&f.sender, &id);
                    is_paused = false;
                    let avail = f.client.available(&id);
                    prop_assert_eq!(
                        avail,
                        frozen_available,
                        "{}: available immediately after resume must match frozen amount",
                        context
                    );
                } else if !is_paused && s.status == StreamStatus::Active {
                    let err = f
                        .client
                        .mock_all_auths()
                        .try_resume_stream(&f.sender, &id)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(
                        err,
                        StreamError::InvalidPauseTransition,
                        "{}: resume when not paused must fail",
                        context
                    );
                }
            }
            2 => {
                // Advance time
                let delta = 1 + (first as u64 % 500);
                f.advance_time(delta);
                if is_paused && s.status == StreamStatus::Active {
                    let avail = f.client.available(&id);
                    prop_assert_eq!(
                        avail,
                        frozen_available,
                        "{}: accrual must remain frozen while paused",
                        context
                    );
                }
            }
            3 if s.status == StreamStatus::Active => {
                // Partial withdraw
                let avail = f.client.available(&id);
                // The dust floor binds only while accruing (#78).
                let floor_binds = !is_paused && f.ledger_time() < s.end_time;
                if avail > 0 {
                    let amount = 1 + (second as i128 % avail);
                    if floor_binds && amount < crate::MIN_CLAIM_AMOUNT {
                        let err = f
                            .client
                            .mock_all_auths()
                            .try_withdraw(&id, &amount)
                            .unwrap_err()
                            .unwrap();
                        prop_assert_eq!(err, StreamError::ClaimBelowMinimum, "{}", context);
                    } else {
                        f.client.mock_all_auths().withdraw(&id, &amount);
                        if is_paused {
                            frozen_available = f.client.available(&id);
                        }
                    }
                }
            }
            4 if s.status == StreamStatus::Active => {
                // Withdraw max
                let avail = f.client.available(&id);
                let floor_binds = !is_paused && f.ledger_time() < s.end_time;
                if avail > 0 && floor_binds && avail < crate::MIN_CLAIM_AMOUNT {
                    let err = f
                        .client
                        .mock_all_auths()
                        .try_withdraw_max(&id)
                        .unwrap_err()
                        .unwrap();
                    prop_assert_eq!(err, StreamError::ClaimBelowMinimum, "{}", context);
                } else if avail > 0 {
                    let paid = f.client.mock_all_auths().withdraw_max(&id);
                    prop_assert_eq!(paid, avail, "{}: withdraw_max amount mismatch", context);
                    if is_paused {
                        frozen_available = 0;
                    }
                }
            }
            5 if s.status == StreamStatus::Active => {
                // Top up
                let amount = 1 + (second as i128 % 1000) * 1_000_000;
                f.client.mock_all_auths().top_up(&id, &amount);
                if is_paused {
                    frozen_available = f.client.available(&id);
                }
            }
            _ => {}
        }

        assert_pause_resume_conservation(&f, id, &context)?;
    }

    Ok(())
}

/// Boundary 1: Pause at start_time exactly.
#[test]
fn pause_resume_boundary_at_start_time() {
    let f = Fixture::setup_quiet();
    let duration = 1000u64;
    let start_in = 100u64;
    let id = f.create_stream(DEPOSIT, start_in, duration, false);
    let start_time = f.client.get_stream(&id).start_time;

    // Advance to exactly start_time
    f.advance_time(start_in);
    assert_eq!(f.ledger_time(), start_time);
    assert_eq!(f.client.available(&id), 0);

    // Pause at exact start_time
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    assert_pause_resume_conservation(&f, id, "boundary 1: pause at start_time").unwrap();

    // Advance time while paused: accrual stays 0
    f.advance_time(300);
    assert_eq!(
        f.client.available(&id),
        0,
        "accrual must remain 0 while paused at start"
    );
    assert_pause_resume_conservation(&f, id, "boundary 1: advance while paused at start").unwrap();

    // Resume: start_time and end_time shifted by 300
    f.client.mock_all_auths().resume_stream(&f.sender, &id);
    let s = f.client.get_stream(&id);
    assert_eq!(s.start_time, start_time + 300);
    assert_eq!(s.end_time, start_time + 300 + duration);
    assert_eq!(f.client.available(&id), 0);
    assert_pause_resume_conservation(&f, id, "boundary 1: resume after pause at start").unwrap();

    // Advance 500 seconds: half duration streamed
    f.advance_time(500);
    assert_eq!(f.client.available(&id), DEPOSIT / 2);
    f.client.mock_all_auths().withdraw(&id, &(DEPOSIT / 4));
    assert_pause_resume_conservation(&f, id, "boundary 1: partial withdraw").unwrap();

    // Advance past end_time and withdraw max
    f.advance_time(600);
    assert_eq!(f.client.available(&id), 3 * DEPOSIT / 4);
    f.client.mock_all_auths().withdraw_max(&id);
    assert_eq!(f.client.get_stream(&id).status, StreamStatus::Depleted);
    assert_pause_resume_conservation(&f, id, "boundary 1: completed").unwrap();
}

/// Boundary 2: Resume at end_time exactly.
#[test]
fn pause_resume_boundary_at_end_time() {
    let f = Fixture::setup_quiet();
    let duration = 1000u64;
    let id = f.create_stream(DEPOSIT, 0, duration, false);
    let s0 = f.client.get_stream(&id);
    let t_end = s0.end_time;

    // Advance 400s (40% accrued)
    f.advance_time(400);
    let frozen_avail = f.client.available(&id);
    assert_eq!(frozen_avail, DEPOSIT * 400 / 1000);

    // Pause at 400s
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    assert_pause_resume_conservation(&f, id, "boundary 2: paused at 400s").unwrap();

    // Advance time to exactly the original end_time (400 -> 1000: 600s advance)
    f.advance_time(t_end - f.ledger_time());
    assert_eq!(f.ledger_time(), t_end);
    assert_eq!(
        f.client.available(&id),
        frozen_avail,
        "accrual must remain frozen at 40%"
    );

    // Resume at exact original end_time: shift = t_end - 400 = 600s
    f.client.mock_all_auths().resume_stream(&f.sender, &id);
    let s1 = f.client.get_stream(&id);
    assert_eq!(s1.end_time, t_end + 600);
    assert_eq!(f.client.available(&id), frozen_avail);
    assert_pause_resume_conservation(&f, id, "boundary 2: resume at end_time").unwrap();

    // Advance to new end_time
    f.advance_time(s1.end_time - f.ledger_time());
    assert_eq!(f.client.available(&id), DEPOSIT);
    f.client.mock_all_auths().withdraw_max(&id);
    assert_eq!(f.client.get_stream(&id).status, StreamStatus::Depleted);
    assert_pause_resume_conservation(&f, id, "boundary 2: completed").unwrap();
}

/// Boundary 3: Zero-length pauses (pause and resume at same timestamp).
#[test]
fn pause_resume_boundary_zero_length() {
    let f = Fixture::setup_quiet();
    let duration = 1000u64;
    let id = f.create_stream(DEPOSIT, 0, duration, false);
    let s0 = f.client.get_stream(&id);

    // Advance 300s
    f.advance_time(300);
    let avail_before = f.client.available(&id);
    assert_eq!(avail_before, DEPOSIT * 300 / 1000);

    // Pause
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    assert_pause_resume_conservation(&f, id, "boundary 3: paused").unwrap();

    // Resume immediately without advancing time (zero-length pause)
    f.client.mock_all_auths().resume_stream(&f.sender, &id);
    let s1 = f.client.get_stream(&id);
    assert_eq!(s1.start_time, s0.start_time, "start_time must not shift");
    assert_eq!(s1.end_time, s0.end_time, "end_time must not shift");
    assert_eq!(f.client.available(&id), avail_before, "accrual unchanged");
    assert_pause_resume_conservation(&f, id, "boundary 3: zero-length resumed").unwrap();

    // Multiple back-to-back zero-length pauses
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    f.client.mock_all_auths().resume_stream(&f.sender, &id);
    let s2 = f.client.get_stream(&id);
    assert_eq!(s2.start_time, s0.start_time);
    assert_eq!(s2.end_time, s0.end_time);
    assert_eq!(f.client.available(&id), avail_before);
    assert_pause_resume_conservation(&f, id, "boundary 3: second zero-length resumed").unwrap();

    // Advance to end and verify full payout
    f.advance_time(s0.end_time - f.ledger_time());
    f.client.mock_all_auths().withdraw_max(&id);
    assert_eq!(f.client.get_stream(&id).status, StreamStatus::Depleted);
    assert_pause_resume_conservation(&f, id, "boundary 3: completed").unwrap();
}

/// Boundary 4: Pauses spanning the stream's natural end.
#[test]
fn pause_resume_boundary_spans_natural_end() {
    let f = Fixture::setup_quiet();
    let duration = 1000u64;
    let id = f.create_stream(DEPOSIT, 0, duration, true);
    let s0 = f.client.get_stream(&id);
    let t_end = s0.end_time;

    // Advance 500s (50% streamed)
    f.advance_time(500);
    assert_eq!(f.client.available(&id), DEPOSIT / 2);

    // Pause at 50%
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    assert_pause_resume_conservation(&f, id, "boundary 4: paused at 50%").unwrap();

    // Advance ledger far beyond natural end (e.g. 2000s past original end_time)
    f.advance_time((t_end + 2000) - f.ledger_time());
    assert_eq!(
        f.client.available(&id),
        DEPOSIT / 2,
        "accrual must remain frozen even past original end_time"
    );
    assert_pause_resume_conservation(&f, id, "boundary 4: past natural end while paused").unwrap();

    // Withdraw while paused past natural end
    f.client.mock_all_auths().withdraw(&id, &(DEPOSIT / 4));
    assert_eq!(f.client.available(&id), DEPOSIT / 4);
    assert_pause_resume_conservation(&f, id, "boundary 4: withdraw while paused").unwrap();

    // Resume stream now: paused length was now - paused_at
    let resume_now = f.ledger_time();
    let paused_at = s0.start_time + 500;
    let shift = resume_now - paused_at;
    f.client.mock_all_auths().resume_stream(&f.sender, &id);
    let s1 = f.client.get_stream(&id);
    assert_eq!(s1.end_time, s0.end_time + shift);
    assert_eq!(f.client.available(&id), DEPOSIT / 4);
    assert_pause_resume_conservation(&f, id, "boundary 4: resumed").unwrap();

    // Advance to new end_time and withdraw max
    f.advance_time(s1.end_time - f.ledger_time());
    assert_eq!(f.client.available(&id), 3 * DEPOSIT / 4);
    f.client.mock_all_auths().withdraw_max(&id);
    assert_eq!(f.client.get_stream(&id).status, StreamStatus::Depleted);
    assert_pause_resume_conservation(&f, id, "boundary 4: completed").unwrap();

    // Boundary 4b: Pausing at or after natural end
    let id2 = f.create_stream(DEPOSIT, 0, duration, true);
    let s2_0 = f.client.get_stream(&id2);
    // Advance to end_time + 100
    f.advance_time((s2_0.end_time + 100) - f.ledger_time());
    assert_eq!(f.client.available(&id2), DEPOSIT);
    f.client.mock_all_auths().pause_stream(&f.sender, &id2);
    // Advance another 500s
    f.advance_time(500);
    assert_eq!(f.client.available(&id2), DEPOSIT);
    // Resume: shift must be 0 because paused_at >= end_time
    f.client.mock_all_auths().resume_stream(&f.sender, &id2);
    let s2_1 = f.client.get_stream(&id2);
    assert_eq!(s2_1.end_time, s2_0.end_time);
    assert_eq!(f.client.available(&id2), DEPOSIT);
    f.client.mock_all_auths().withdraw_max(&id2);
    assert_eq!(f.client.get_stream(&id2).status, StreamStatus::Depleted);
    assert_pause_resume_conservation(&f, id2, "boundary 4b: pause after end completed").unwrap();
}
