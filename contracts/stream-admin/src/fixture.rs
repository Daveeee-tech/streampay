//! Shared test harness for the stream-admin contract (#441 split).
//!
//! Deploys a real core contract and a real admin contract in the same test
//! env, wires them via `set_admin_contract`, and drives both through their
//! test clients. Mirrors `streampay_contract::test::Fixture` so tests moved
//! from the core crate keep the same setup shape.
#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Ledger as _},
    token::StellarAssetClient,
    Address, Env,
};
use streampay_contract::{test_client::StreamingPaymentsClient as CoreClient, StreamingPayments};

use crate::test_client::StreamAdminClient;
use crate::StreamAdmin;

pub(crate) const DEPOSIT: i128 = 10_000_000_000;

pub(crate) struct Fixture {
    pub(crate) env: Env,
    pub(crate) token: Address,
    pub(crate) core: CoreClient<'static>,
    pub(crate) admin: StreamAdminClient<'static>,
    pub(crate) core_id: Address,
    pub(crate) admin_id: Address,
    pub(crate) sender: Address,
    pub(crate) recipient: Address,
    pub(crate) governor: Address,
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

        // The core constructor binds the treasury governor at "deploy" time.
        let core_id = env.register(StreamingPayments, (governor.clone(),));
        let core = CoreClient::new(&env, &core_id);

        // The admin constructor takes (core, governor).
        let admin_id = env.register(StreamAdmin, (core_id.clone(), governor.clone()));
        let admin = StreamAdminClient::new(&env, &admin_id);

        // Wire the admin contract address so admin_apply paths work: the
        // test fixture plays the admin role through the real admin contract.
        core.mock_all_auths()
            .set_admin_contract(&governor, &admin_id);

        // The sender pre-approves the streaming contract to pull tokens for
        // create_stream / top_up (real SAC allowances; mocked auth does not
        // waive allowance amounts).
        StellarAssetClient::new(&env, &token).approve(
            &sender,
            &core_id,
            &(10 * DEPOSIT),
            &1_000_000u32, // within the test env's max entry TTL
        );

        Fixture {
            env,
            token,
            core,
            admin,
            core_id,
            admin_id,
            sender,
            recipient,
            governor,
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
        self.core.mock_all_auths().create_stream_with_oracle(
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

    /// Pin the ledger clock to an absolute timestamp.
    pub(crate) fn set_ledger_time(&self, timestamp: u64) {
        self.env.ledger().with_mut(|li| li.timestamp = timestamp);
    }

    /// Shift the ledger clock by signed seconds, saturating at zero.
    #[allow(dead_code)]
    pub(crate) fn offset_ledger_time(&self, offset: i64) {
        self.env.ledger().with_mut(|li| {
            li.timestamp = li.timestamp.saturating_add_signed(offset);
        });
    }

    /// Creates an address funded with `DEPOSIT` and pre-approved as a payer.
    #[allow(dead_code)]
    pub(crate) fn fund_payer(&self) -> Address {
        let payer = Address::generate(&self.env);
        let sac = StellarAssetClient::new(&self.env, &self.token);
        sac.mint(&payer, &DEPOSIT);
        sac.approve(&payer, &self.core_id, &DEPOSIT, &1_000_000u32);
        payer
    }

    /// Gives the recipient `amount` tokens and approves the core contract to
    /// pull it: dispute bonds are pulled with `transfer_from`, exactly like
    /// `create_stream` pulls the deposit from the sender.
    pub(crate) fn fund_recipient(&self, amount: i128) {
        let sac = StellarAssetClient::new(&self.env, &self.token);
        sac.mint(&self.recipient, &amount);
        sac.approve(&self.recipient, &self.core_id, &amount, &1_000_000u32);
    }

    /// Funds the bond and raises a dispute on `id`, returning the recorded
    /// dispute.
    pub(crate) fn raise_dispute(&self, id: u64) -> streampay_types::Dispute {
        let bond = self.admin.required_dispute_bond(&id);
        self.fund_recipient(bond);
        self.admin.mock_all_auths().raise_dispute(&id)
    }

    /// Token balance of the core contract (stream escrow + held bonds).
    pub(crate) fn contract_balance(&self) -> i128 {
        use soroban_sdk::token::Client as TokenClient;
        TokenClient::new(&self.env, &self.token).balance(&self.core_id)
    }

    pub(crate) fn sender_balance(&self) -> i128 {
        use soroban_sdk::token::Client as TokenClient;
        TokenClient::new(&self.env, &self.token).balance(&self.sender)
    }

    pub(crate) fn recipient_balance(&self) -> i128 {
        use soroban_sdk::token::Client as TokenClient;
        TokenClient::new(&self.env, &self.token).balance(&self.recipient)
    }
}
