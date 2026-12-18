//! Governance timelock, direct treasury/freeze/upgrade admin, fee and value-conservation properties (moved from core, #441).
#![cfg(test)]

use std::format;
use std::vec::Vec as StdVec;

use proptest::prelude::*;
use proptest::test_runner::{Config as ProptestConfig, RngSeed, TestCaseError, TestRunner};
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _, MockAuth, MockAuthInvoke};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, Event as _, IntoVal, MuxedAddress, String as SdkString, Vec,
};
use streampay_contract::{
    test_client::StreamingPaymentsClient as CoreClient, MigrationStatus, StreamInput,
    StreamingPayments, INITIAL_SCHEMA_VERSION, MAX_FEE_BPS, MIN_UPGRADE_DELAY_SECONDS,
    TARGET_SCHEMA_VERSION,
};
use streampay_types::{StreamError, StreamPolicy, StreamStatus};

use crate::fixture::Fixture;
use crate::governance::{MIN_VETO_WINDOW_SECONDS, REQUIRED_SIGNATURES, ROTATION_WINDOW_MULTIPLIER};
use crate::test_client::StreamAdminClient;
use crate::GovernanceAction;
use crate::StreamAdmin;

const DAY: u64 = 24 * 60 * 60;
const DEPOSIT: i128 = 10_000_000_000;
/// The window the fixtures bootstrap with: the module default.
const WINDOW: u64 = crate::governance::DEFAULT_VETO_WINDOW_SECONDS;

/// A fixture with governance bootstrapped over two distinct signers `a` and `b`.
///
/// The governor is a third key: bootstrap is the one act it performs directly,
/// and keeping it out of the signer set is what makes "the governor can no longer
/// act alone" observable in the tests.
struct Gov {
    f: Fixture,
    a: Address,
    b: Address,
}

impl Gov {
    fn setup() -> Self {
        let f = Fixture::setup_quiet();
        let a = Address::generate(&f.env);
        let b = Address::generate(&f.env);
        f.admin.mock_all_auths().governance_bootstrap(
            &f.governor,
            &addrs(&f.env, &[a.clone(), b.clone()]),
            &WINDOW,
        );
        Gov { f, a, b }
    }

    /// Propose a fee change from `caller`.
    fn propose_fee(&self, caller: &Address, new_fee_bps: u32) -> u64 {
        self.propose(caller, GovernanceAction::SetFeeBps(new_fee_bps))
    }

    fn propose(&self, caller: &Address, action: GovernanceAction) -> u64 {
        self.f
            .admin
            .mock_all_auths()
            .governance_propose(caller, &action)
    }

    fn sign(&self, caller: &Address, id: u64) -> u32 {
        self.f.admin.mock_all_auths().governance_sign(caller, &id)
    }

    /// Collect both signatures.
    fn sign_both(&self, id: u64) {
        self.sign(&self.a, id);
        self.sign(&self.b, id);
    }

    /// Move past the end of a proposal's window.
    fn mature(&self) {
        self.f.advance_time(WINDOW + 1);
    }

    /// Mature a rotation (its window is `ROTATION_WINDOW_MULTIPLIER` longer).
    fn mature_rotation(&self) {
        self.f.advance_time(WINDOW * ROTATION_WINDOW_MULTIPLIER + 1);
    }

    /// Execute as a keyholder with no interest in the proposal.
    fn execute(&self, id: u64) {
        let executor = Address::generate(&self.f.env);
        self.f
            .admin
            .mock_all_auths()
            .governance_execute(&executor, &id);
    }

    fn proposal(&self, id: u64) -> crate::Proposal {
        self.f
            .admin
            .mock_all_auths()
            .governance_proposal(&id)
            .expect("proposal should exist")
    }

    /// The contract's own events, in emission order. Reading the log drains it,
    /// so a test that asserts a sequence can call this first to discard the
    /// bootstrap event.
    fn emitted(&self) -> std::vec::Vec<soroban_sdk::xdr::ContractEvent> {
        self.f
            .env
            .events()
            .all()
            .filter_by_contract(&self.f.admin_id)
            .events()
            .to_vec()
    }
}

/// `soroban_sdk::Vec` of addresses.
fn addrs(env: &Env, set: &[Address]) -> Vec<Address> {
    let mut v = Vec::new(env);
    for a in set {
        v.push_back(a.clone());
    }
    v
}

// ------------------------------------------------------------- bootstrap ----

#[test]
fn bootstrap_binds_the_signer_set_and_window() {
    let g = Gov::setup();
    // Read the log before any further call: the test environment keeps only the
    // events of the most recent invocation.
    let emitted = g.emitted();
    let client = g.f.admin.mock_all_auths();

    assert!(client.governance_is_initialized());
    assert_eq!(
        client.governance_signers(),
        addrs(&g.f.env, &[g.a.clone(), g.b.clone()])
    );
    assert_eq!(client.governance_veto_window(), WINDOW);
    assert_eq!(client.governance_proposal_count(), 0);
    assert_eq!(client.governance_proposal(&0), None);

    assert_eq!(
        emitted,
        std::vec![crate::events::GovernanceSignersSet {
            set_by: g.f.governor.clone(),
            signers: addrs(&g.f.env, &[g.a.clone(), g.b.clone()]),
            veto_window: WINDOW,
        }
        .to_xdr(&g.f.env, &g.f.admin_id)],
    );
}

#[test]
fn before_bootstrap_the_reads_have_neutral_defaults() {
    let f = Fixture::setup_quiet();
    let client = f.admin.mock_all_auths();

    assert!(!client.governance_is_initialized());
    assert_eq!(client.governance_signers(), Vec::new(&f.env));
    assert_eq!(client.governance_veto_window(), WINDOW);
    assert_eq!(client.governance_proposal_count(), 0);
    assert_eq!(client.governance_proposal(&1), None);
}

#[test]
fn bootstrap_is_governor_only() {
    let f = Fixture::setup_quiet();
    let stranger = Address::generate(&f.env);
    let err = f
        .admin
        .mock_all_auths()
        .try_governance_bootstrap(
            &stranger,
            &addrs(
                &f.env,
                &[Address::generate(&f.env), Address::generate(&f.env)],
            ),
            &WINDOW,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);
    assert!(!f.admin.mock_all_auths().governance_is_initialized());
}

#[test]
fn bootstrap_refuses_a_signer_set_that_is_not_two_distinct_keys() {
    let f = Fixture::setup_quiet();
    let one = Address::generate(&f.env);
    let two = Address::generate(&f.env);

    // Empty.
    let err = f
        .admin
        .mock_all_auths()
        .try_governance_bootstrap(&f.governor, &Vec::new(&f.env), &WINDOW)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceSignerSetEmpty);

    // One key: below the two-signature requirement.
    let err = f
        .admin
        .mock_all_auths()
        .try_governance_bootstrap(
            &f.governor,
            &addrs(&f.env, core::slice::from_ref(&one)),
            &WINDOW,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceSignersNotDistinct);

    // One key in two slots: rejected rather than deduplicated.
    let err = f
        .admin
        .mock_all_auths()
        .try_governance_bootstrap(
            &f.governor,
            &addrs(&f.env, &[one.clone(), one.clone()]),
            &WINDOW,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceDuplicateSigner);

    // A duplicate anywhere in a larger set.
    let err = f
        .admin
        .mock_all_auths()
        .try_governance_bootstrap(
            &f.governor,
            &addrs(&f.env, &[one.clone(), two.clone(), one.clone()]),
            &WINDOW,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceDuplicateSigner);

    // More keys than the ceremony can hold.
    let mut too_many = std::vec::Vec::new();
    for _ in 0..crate::governance::MAX_SIGNERS + 1 {
        too_many.push(Address::generate(&f.env));
    }
    let err = f
        .admin
        .mock_all_auths()
        .try_governance_bootstrap(&f.governor, &addrs(&f.env, &too_many), &WINDOW)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceTooManySigners);

    // Exactly MAX_SIGNERS is fine.
    let maxed: std::vec::Vec<Address> =
        too_many[..crate::governance::MAX_SIGNERS as usize].to_vec();
    f.admin
        .mock_all_auths()
        .governance_bootstrap(&f.governor, &addrs(&f.env, &maxed), &WINDOW);
    assert_eq!(
        f.admin.mock_all_auths().governance_signers().len(),
        crate::governance::MAX_SIGNERS
    );

    // Every rejection above left governance uninitialized until that last call.
    assert!(f.admin.mock_all_auths().governance_is_initialized());
}

#[test]
fn bootstrap_refuses_a_window_shorter_than_the_floor() {
    let f = Fixture::setup_quiet();
    let err = f
        .admin
        .mock_all_auths()
        .try_governance_bootstrap(
            &f.governor,
            &addrs(
                &f.env,
                &[Address::generate(&f.env), Address::generate(&f.env)],
            ),
            &(MIN_VETO_WINDOW_SECONDS - 1),
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceVetoWindowTooShort);

    // The floor itself is allowed.
    f.admin.mock_all_auths().governance_bootstrap(
        &f.governor,
        &addrs(
            &f.env,
            &[Address::generate(&f.env), Address::generate(&f.env)],
        ),
        &MIN_VETO_WINDOW_SECONDS,
    );
    assert_eq!(
        f.admin.mock_all_auths().governance_veto_window(),
        MIN_VETO_WINDOW_SECONDS
    );
}

#[test]
fn bootstrap_is_one_time() {
    let g = Gov::setup();
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_bootstrap(
                &g.f.governor,
                &addrs(
                    &g.f.env,
                    &[Address::generate(&g.f.env), Address::generate(&g.f.env)],
                ),
                &WINDOW,
            )
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyInitialized);
    // The original set survives the attempt.
    assert_eq!(
        g.f.admin.mock_all_auths().governance_signers(),
        addrs(&g.f.env, &[g.a.clone(), g.b.clone()])
    );
}

// ------------------------------------------- the direct path and its closure --

#[test]
fn admin_entry_points_are_unchanged_until_bootstrap() {
    let f = Fixture::setup();
    let client = f.admin.mock_all_auths();
    let core = f.core.mock_all_auths();

    client.set_fee_bps(&f.governor, &100);
    client.set_frozen(&f.governor, &true);
    // SPLIT ADAPTATION (#441): `migrate_storage` is a core-side entry point
    // and the core's direct path closes once the admin contract is wired, so
    // the pre-bootstrap direct call is refused here. The migration itself
    // now runs as an executed `GovernanceAction::MigrateStorage` proposal;
    // see `stream_policy_and_oracle_config_and_migration_all_dispatch`.
    let err = core
        .try_migrate_storage(&f.governor, &0, &50)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceTimelockRequired);
    client.set_frozen(&f.governor, &false);
    client.set_oracle_config(
        &f.governor,
        &addrs(&f.env, &[Address::generate(&f.env)]),
        &1,
        &3600,
    );
    assert_eq!(core.treasury_status(&f.token).fee_bps, 100);
    assert!(!core.is_frozen());
}

#[test]
fn every_gated_entry_point_closes_after_bootstrap() {
    /// Assert the call is refused because the timelock is now the only path.
    macro_rules! gated {
        ($call:expr) => {
            assert_eq!(
                $call.unwrap_err().unwrap(),
                StreamError::GovernanceTimelockRequired
            );
        };
    }

    let g = Gov::setup();
    let client = g.f.admin.mock_all_auths();
    let core = g.f.core.mock_all_auths();
    let hash = g.f.env.deployer().upload_contract_wasm(UPGRADE_WASM);
    let no_token: Option<Address> = None;
    let publishers = Vec::new(&g.f.env);

    gated!(client.try_set_fee_bps(&g.f.governor, &100));
    gated!(client.try_nominate_governor(&g.f.governor, &g.f.recipient));
    gated!(client.try_withdraw_treasury(&g.f.governor, &g.f.token, &g.f.recipient, &1));
    gated!(client.try_set_stream_policy(&g.f.governor, &no_token, &StreamPolicy::default()));
    gated!(client.try_set_frozen(&g.f.governor, &false));
    gated!(client.try_propose_upgrade(
        &g.f.governor,
        &hash,
        &streampay_contract::MIN_UPGRADE_DELAY_SECONDS
    ));
    gated!(client.try_execute_upgrade(&g.f.governor));
    gated!(core.try_migrate_storage(&g.f.governor, &0, &50));
    gated!(client.try_set_oracle_config(&g.f.governor, &publishers, &0, &3600));

    // Nothing above changed state: the timelock check precedes every effect.
    assert_eq!(core.treasury_status(&g.f.token).fee_bps, 0);
    assert!(!core.is_frozen());
    assert_eq!(core.pending_upgrade(), None);
    assert_eq!(
        core.schema_version(),
        streampay_contract::INITIAL_SCHEMA_VERSION
    );
    assert_eq!(core.oracle_config(), None);
    assert_eq!(client.governance_proposal_count(), 0);
}

#[test]
fn freezing_stays_immediate_but_unfreezing_needs_a_proposal() {
    let g = Gov::setup();
    let client = g.f.admin.mock_all_auths();
    let core = g.f.core.mock_all_auths();

    // Break-glass is not timelocked.
    client.set_frozen(&g.f.governor, &true);
    assert!(core.is_frozen());

    // Reopening is: it re-enables activity.
    let err = client
        .try_set_frozen(&g.f.governor, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceTimelockRequired);
}

#[test]
fn cancelling_a_pending_upgrade_stays_immediate() {
    let f = Fixture::setup();
    let hash = f.env.deployer().upload_contract_wasm(UPGRADE_WASM);
    f.admin.mock_all_auths().propose_upgrade(
        &f.governor,
        &hash,
        &streampay_contract::MIN_UPGRADE_DELAY_SECONDS,
    );

    // Bootstrap governance *after* the upgrade was queued.
    let a = Address::generate(&f.env);
    let b = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .governance_bootstrap(&f.governor, &addrs(&f.env, &[a, b]), &WINDOW);

    // Cancelling it is still directly callable: withdrawal of a risk needs no window.
    f.admin.mock_all_auths().cancel_upgrade(&f.governor);
    assert_eq!(f.core.mock_all_auths().pending_upgrade(), None);
}

#[test]
fn the_governor_alone_cannot_do_anything_after_bootstrap() {
    let g = Gov::setup();
    // The governor still governs the things that stayed immediate, and can still
    // bootstrap nothing else; only two signatures move money or authority.
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_propose(&g.f.governor, &GovernanceAction::SetFeeBps(100))
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::NotGovernanceSigner);
}

// --------------------------------------------------------------- lifecycle --

#[test]
fn a_proposal_matures_then_executes_on_two_signatures() {
    let g = Gov::setup();
    let client = g.f.admin.mock_all_auths();
    let core = g.f.core.mock_all_auths();
    let now = g.f.env.ledger().timestamp();

    let id = g.propose_fee(&g.a, 100);
    assert_eq!(id, 1);
    assert_eq!(g.proposal(id).executable_at, now + WINDOW);

    assert_eq!(g.sign(&g.a, id), 1);
    assert_eq!(g.sign(&g.b, id), 2);

    // Window still open.
    let err = client
        .try_governance_execute(&Address::generate(&g.f.env), &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceVetoWindowOpen);
    assert_eq!(core.treasury_status(&g.f.token).fee_bps, 0);

    g.mature();
    // The executor need not be a signer, or even known to the contract.
    g.execute(id);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        100
    );

    let record = g.proposal(id);
    assert!(record.executed);
    assert!(!record.vetoed);
    assert_eq!(record.signers.len(), REQUIRED_SIGNATURES);
    assert_eq!(record.proposed_by, g.a);
}

#[test]
fn lifecycle_events_are_published_in_order() {
    let g = Gov::setup();
    let now = g.f.env.ledger().timestamp();
    let action = GovernanceAction::SetFeeBps(50);

    // The test environment reports the events of the most recent invocation, so
    // each lifecycle step is asserted right after it runs.
    let id = g.propose_fee(&g.a, 50);
    assert_eq!(
        g.emitted(),
        std::vec![crate::events::GovernanceActionProposed {
            proposal_id: id,
            proposed_by: g.a.clone(),
            executable_at: now + WINDOW,
            action: action.clone(),
        }
        .to_xdr(&g.f.env, &g.f.admin_id)],
    );

    g.sign(&g.a, id);
    assert_eq!(
        g.emitted(),
        std::vec![crate::events::GovernanceActionSigned {
            proposal_id: id,
            signer: g.a.clone(),
            signature_count: 1,
        }
        .to_xdr(&g.f.env, &g.f.admin_id)],
    );

    g.sign(&g.b, id);
    assert_eq!(
        g.emitted(),
        std::vec![crate::events::GovernanceActionSigned {
            proposal_id: id,
            signer: g.b.clone(),
            signature_count: 2,
        }
        .to_xdr(&g.f.env, &g.f.admin_id)],
    );

    g.mature();
    let executor = Address::generate(&g.f.env);
    g.f.admin
        .mock_all_auths()
        .governance_execute(&executor, &id);
    // `set_fee_bps` has no legacy event of its own, so the governance trail is
    // the whole record of this invocation.
    assert_eq!(
        g.emitted(),
        std::vec![crate::events::GovernanceActionExecuted {
            proposal_id: id,
            action,
            signers: addrs(&g.f.env, &[g.a.clone(), g.b.clone()]),
            executed_by: executor,
        }
        .to_xdr(&g.f.env, &g.f.admin_id)],
    );
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        50
    );
}

#[test]
fn proposal_ids_are_sequential() {
    let g = Gov::setup();
    assert_eq!(g.propose_fee(&g.a, 1), 1);
    assert_eq!(g.propose_fee(&g.b, 2), 2);
    assert_eq!(g.f.admin.mock_all_auths().governance_proposal_count(), 2);

    // A proposal that is refused at propose time consumes no id.
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_propose(&g.a, &GovernanceAction::SetVetoWindow(1))
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceVetoWindowTooShort);
    assert_eq!(g.f.admin.mock_all_auths().governance_proposal_count(), 2);
    assert_eq!(g.f.admin.mock_all_auths().governance_proposal(&3), None);
}

#[test]
fn an_unknown_proposal_is_not_there() {
    let g = Gov::setup();
    let client = g.f.admin.mock_all_auths();
    assert_eq!(
        client.try_governance_sign(&g.a, &777).unwrap_err().unwrap(),
        StreamError::GovernanceProposalNotFound
    );
    assert_eq!(
        client.try_governance_veto(&g.a, &777).unwrap_err().unwrap(),
        StreamError::GovernanceProposalNotFound
    );
    assert_eq!(
        client
            .try_governance_execute(&Address::generate(&g.f.env), &777)
            .unwrap_err()
            .unwrap(),
        StreamError::GovernanceProposalNotFound
    );
}

#[test]
fn one_signature_is_not_enough_but_time_alone_does_not_void_it() {
    let g = Gov::setup();
    let id = g.propose_fee(&g.a, 100);
    g.sign(&g.a, id);
    g.mature();

    // Way past the window, still executable once the second key shows up:
    // nobody had to be online at the deadline.
    g.f.advance_time(365 * DAY);
    g.sign(&g.b, id);
    g.f.admin
        .mock_all_auths()
        .governance_execute(&Address::generate(&g.f.env), &id);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        100
    );
}

#[test]
fn a_second_signature_from_the_same_key_is_one_signature() {
    let g = Gov::setup();
    let id = g.propose_fee(&g.a, 100);
    assert_eq!(g.sign(&g.a, id), 1);
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_sign(&g.a, &id)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceDuplicateSignature);
    assert_eq!(g.proposal(id).signers.len(), 1);
}

#[test]
fn a_non_signer_cannot_sign_veto_or_propose() {
    let g = Gov::setup();
    let stranger = Address::generate(&g.f.env);
    let client = g.f.admin.mock_all_auths();
    let id = g.propose_fee(&g.a, 100);

    assert_eq!(
        client
            .try_governance_sign(&stranger, &id)
            .unwrap_err()
            .unwrap(),
        StreamError::NotGovernanceSigner
    );
    assert_eq!(
        client
            .try_governance_veto(&stranger, &id)
            .unwrap_err()
            .unwrap(),
        StreamError::NotGovernanceSigner
    );
    assert_eq!(
        client
            .try_governance_propose(&stranger, &GovernanceAction::SetFeeBps(200))
            .unwrap_err()
            .unwrap(),
        StreamError::NotGovernanceSigner
    );
    assert_eq!(client.governance_proposal_count(), 1);
}

#[test]
fn signing_consumes_the_signers_authorization() {
    let g = Gov::setup();
    let id = g.propose_fee(&g.a, 100);

    // Proposing consumed `a`'s auth; signing must consume it again, by name.
    let stranger = Address::generate(&g.f.env);
    g.f.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &g.f.admin_id,
            fn_name: "governance_sign",
            args: (g.a.clone(), id).into_val(&g.f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(g.f.admin.try_governance_sign(&g.a, &id).is_err());

    // With the right key's authorization it succeeds.
    g.f.env.mock_auths(&[MockAuth {
        address: &g.a,
        invoke: &MockAuthInvoke {
            contract: &g.f.admin_id,
            fn_name: "governance_sign",
            args: (g.a.clone(), id).into_val(&g.f.env),
            sub_invokes: &[],
        },
    }]);
    assert_eq!(g.f.admin.governance_sign(&g.a, &id), 1);

    // Executing needs no authorization at all: it is permissionless.
    g.f.env.mock_auths(&[MockAuth {
        address: &g.b,
        invoke: &MockAuthInvoke {
            contract: &g.f.admin_id,
            fn_name: "governance_sign",
            args: (g.b.clone(), id).into_val(&g.f.env),
            sub_invokes: &[],
        },
    }]);
    g.f.admin.governance_sign(&g.b, &id);
    g.mature();
    let executor = Address::generate(&g.f.env);
    g.f.env.mock_auths(&[]);
    g.f.admin.governance_execute(&executor, &id);
    assert_eq!(g.f.core.treasury_status(&g.f.token).fee_bps, 100);
}

// ------------------------------------------------------------------- veto ---

#[test]
fn one_signer_can_veto_and_that_kills_the_proposal() {
    let g = Gov::setup();
    let id = g.propose_fee(&g.a, 100);
    g.sign(&g.a, id);

    // The *other* key vetoes alone — no quorum needed to remove risk.
    g.f.admin.mock_all_auths().governance_veto(&g.b, &id);

    let client = g.f.admin.mock_all_auths();
    let core = g.f.core.mock_all_auths();
    assert!(client.governance_proposal(&id).unwrap().vetoed);
    g.mature();
    let err = client
        .try_governance_execute(&Address::generate(&g.f.env), &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyVetoed);
    assert_eq!(core.treasury_status(&g.f.token).fee_bps, 0);

    // Dead proposals accept neither more signatures nor a second veto.
    let err = client.try_governance_sign(&g.b, &id).unwrap_err().unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyVetoed);
    let err = client.try_governance_veto(&g.b, &id).unwrap_err().unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyVetoed);
}

#[test]
fn the_veto_window_shuts_at_the_execution_instant() {
    let g = Gov::setup();
    let now = g.f.env.ledger().timestamp();
    let id = g.propose_fee(&g.a, 100);
    assert_eq!(g.proposal(id).executable_at, now + WINDOW);

    // One second before the deadline: still vetoable.
    g.f.advance_time(WINDOW - 1);
    g.f.admin.mock_all_auths().governance_veto(&g.b, &id);

    // A fresh proposal, vetoed exactly at `executable_at`, is refused: the
    // window is [proposed_at, executable_at).
    let g = Gov::setup();
    let now = g.f.env.ledger().timestamp();
    let id = g.propose_fee(&g.a, 100);
    g.f.advance_time(WINDOW);
    assert_eq!(g.f.env.ledger().timestamp(), now + WINDOW);
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_veto(&g.b, &id)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceVetoWindowClosed);
    // And it is executable at exactly that instant.
    g.f.admin.mock_all_auths().governance_sign(&g.a, &id);
    g.f.admin.mock_all_auths().governance_sign(&g.b, &id);
    g.f.admin
        .mock_all_auths()
        .governance_execute(&Address::generate(&g.f.env), &id);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        100
    );
}

// --------------------------------------------------------------- rotation ---

#[test]
fn a_rotation_waits_longer_and_needs_only_one_signature() {
    let g = Gov::setup();
    let c = Address::generate(&g.f.env);
    let now = g.f.env.ledger().timestamp();

    let id = g.propose(
        &g.a,
        GovernanceAction::SetSigners(addrs(&g.f.env, &[g.b.clone(), c.clone()])),
    );
    assert_eq!(
        g.proposal(id).executable_at,
        now + WINDOW * ROTATION_WINDOW_MULTIPLIER
    );

    // One signature is the whole point: it is the containment path for a lost key.
    assert_eq!(g.sign(&g.a, id), 1);

    // An ordinary window is not enough.
    g.mature();
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_execute(&Address::generate(&g.f.env), &id)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceVetoWindowOpen);

    g.f.advance_time(WINDOW * (ROTATION_WINDOW_MULTIPLIER - 1));
    g.f.admin
        .mock_all_auths()
        .governance_execute(&Address::generate(&g.f.env), &id);
    assert_eq!(
        g.f.admin.mock_all_auths().governance_signers(),
        addrs(&g.f.env, &[g.b.clone(), c.clone()])
    );
    // The window itself is untouched by a rotation.
    assert_eq!(g.f.admin.mock_all_auths().governance_veto_window(), WINDOW);
}

#[test]
fn a_rotation_revokes_what_the_removed_key_half_signed() {
    let g = Gov::setup();
    let c = Address::generate(&g.f.env);

    // A ordinary proposal, signed only by `a`.
    let fee_id = g.propose_fee(&g.a, 100);
    g.sign(&g.a, fee_id);

    // `b` rotates `a` out. `b` signs alone, the long window passes, it executes.
    let rotation = g.propose(
        &g.b,
        GovernanceAction::SetSigners(addrs(&g.f.env, &[g.b.clone(), c.clone()])),
    );
    g.sign(&g.b, rotation);
    g.mature_rotation();
    g.f.admin
        .mock_all_auths()
        .governance_execute(&Address::generate(&g.f.env), &rotation);

    // Now `a` is gone. The fee proposal is mature and still carries two slots of
    // history, but only one signature from a *current* signer.
    g.mature();
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_execute(&Address::generate(&g.f.env), &fee_id)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceSignaturesInsufficient);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        0
    );

    // A fresh signature from a surviving key does not rescue it: `a`'s slot is
    // dead weight that can never become live again, so the proposal stays
    // unexecutable rather than silently counting a revoked key.
    g.f.admin.mock_all_auths().governance_sign(&c, &fee_id);
    assert_eq!(g.proposal(fee_id).signers.len(), 2);
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_execute(&Address::generate(&g.f.env), &fee_id)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceSignaturesInsufficient);

    // The remedy is to propose again under the new set, which does execute.
    let fresh = g.propose_fee(&g.b, 100);
    g.f.admin.mock_all_auths().governance_sign(&g.b, &fresh);
    g.f.admin.mock_all_auths().governance_sign(&c, &fresh);
    g.mature();
    g.f.admin
        .mock_all_auths()
        .governance_execute(&Address::generate(&g.f.env), &fresh);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        100
    );
}

#[test]
fn a_rotation_with_a_broken_candidate_never_enters_the_queue() {
    let g = Gov::setup();

    // Duplicate keys.
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_propose(
                &g.a,
                &GovernanceAction::SetSigners(addrs(&g.f.env, &[g.a.clone(), g.a.clone()])),
            )
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceDuplicateSigner);

    // A single key: would leave governance with nobody able to execute.
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_propose(
                &g.a,
                &GovernanceAction::SetSigners(addrs(&g.f.env, core::slice::from_ref(&g.b))),
            )
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceSignersNotDistinct);

    assert_eq!(g.f.admin.mock_all_auths().governance_proposal_count(), 0);
    assert_eq!(
        g.f.admin.mock_all_auths().governance_signers(),
        addrs(&g.f.env, &[g.a.clone(), g.b.clone()])
    );
}

#[test]
fn the_veto_window_changes_through_the_timelock() {
    let g = Gov::setup();
    let id = g.propose(&g.a, GovernanceAction::SetVetoWindow(3 * DAY));
    g.sign_both(id);
    g.mature();
    g.execute(id);
    assert_eq!(g.f.admin.mock_all_auths().governance_veto_window(), 3 * DAY);
    // And the *next* proposal is timed against the new window.
    let fee = g.propose_fee(&g.a, 100);
    let now = g.f.env.ledger().timestamp();
    assert_eq!(g.proposal(fee).executable_at, now + 3 * DAY);
}

// ------------------------------------------------------------- dispatch ----

/// Run one action through the timelock and return nothing: each test below
/// asserts the effect it produced.
fn through_timelock(g: &Gov, caller: &Address, action: GovernanceAction) -> u64 {
    let id = g.propose(caller, action);
    g.sign_both(id);
    g.mature();
    g.execute(id);
    id
}

#[test]
fn treasury_withdrawal_through_the_timelock_moves_the_same_amount() {
    let f = Fixture::setup();
    f.admin.mock_all_auths().set_fee_bps(&f.governor, &100);
    f.create_stream(DEPOSIT, 0, DAY, true);
    let fee = DEPOSIT / 100;

    let a = Address::generate(&f.env);
    let b = Address::generate(&f.env);
    f.admin.mock_all_auths().governance_bootstrap(
        &f.governor,
        &addrs(&f.env, &[a.clone(), b.clone()]),
        &WINDOW,
    );
    let g = Gov { f, a, b };

    through_timelock(
        &g,
        &g.a,
        GovernanceAction::WithdrawTreasury(g.f.token.clone(), g.f.recipient.clone(), fee),
    );
    // Captured immediately: the environment reports only the latest invocation,
    // and the balance reads below are separate invocations.
    // SPLIT ADAPTATION (#441): `FeeWithdrawn` is emitted by the core
    // contract, so it is read from the core's events, not the admin's.
    let emitted =
        g.f.env
            .events()
            .all()
            .filter_by_contract(&g.f.core_id)
            .events()
            .to_vec();

    let status = g.f.core.mock_all_auths().treasury_status(&g.f.token);
    assert_eq!(status.charged_total, fee);
    assert_eq!(status.withdrawn_total, fee);
    assert_eq!(status.collectible, 0);
    // The money actually moved to the proposal's recipient.
    assert_eq!(
        TokenClient::new(&g.f.env, &g.f.token).balance(&g.f.recipient),
        fee
    );

    // The legacy audit trail is intact: `FeeWithdrawn` names the proposer (a
    // signer), not the anonymous executor.
    let withdrawn = streampay_contract::FeeWithdrawn {
        token: g.f.token.clone(),
        governor: g.a.clone(),
        recipient: g.f.recipient.clone(),
        amount: fee,
        withdrawn_total: fee,
    }
    .to_xdr(&g.f.env, &g.f.core_id);
    assert!(
        emitted.contains(&withdrawn),
        "FeeWithdrawn should still fire, with the proposer as governor"
    );
}

#[test]
fn governor_nomination_through_the_timelock_still_needs_the_nominee_to_accept() {
    let g = Gov::setup();
    let nominee = Address::generate(&g.f.env);

    through_timelock(
        &g,
        &g.a,
        GovernanceAction::NominateGovernor(nominee.clone()),
    );
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .pending_governor,
        Some(nominee.clone())
    );

    // Step two is unchanged: the nominee proves control.
    let err =
        g.f.admin
            .mock_all_auths_allowing_non_root_auth()
            .try_accept_governor(&g.f.governor)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::NotGovernor);
    g.f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_governor(&nominee);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .governor,
        nominee
    );
}

#[test]
fn an_upgrade_proposed_and_executed_through_the_timelock() {
    let g = Gov::setup();
    let hash = g.f.env.deployer().upload_contract_wasm(UPGRADE_WASM);
    let now = g.f.env.ledger().timestamp();

    let id = through_timelock(
        &g,
        &g.a,
        GovernanceAction::ProposeUpgrade(
            hash.clone(),
            streampay_contract::MIN_UPGRADE_DELAY_SECONDS,
        ),
    );
    let pending =
        g.f.core
            .mock_all_auths()
            .pending_upgrade()
            .expect("upgrade should be pending");
    assert_eq!(pending.new_wasm_hash, hash);
    // The upgrade timelock starts when the governance proposal executes, which
    // is already a veto window after it was proposed.
    assert_eq!(
        pending.unlock_time,
        now + WINDOW + 1 + streampay_contract::MIN_UPGRADE_DELAY_SECONDS
    );
    assert!(g.proposal(id).executed);

    // Executing the upgrade is itself a timelocked action.
    g.f.advance_time(streampay_contract::MIN_UPGRADE_DELAY_SECONDS + 1);
    let exec = g.propose(&g.b, GovernanceAction::ExecuteUpgrade);
    g.sign(&g.a, exec);
    g.sign(&g.b, exec);
    g.mature();
    let executor = Address::generate(&g.f.env);
    g.f.admin
        .mock_all_auths()
        .governance_execute(&executor, &exec);
    // SPLIT ADAPTATION (#441): `ContractUpgraded` is emitted by the core
    // contract, so it is read from the core's events, not the admin's.
    let emitted =
        g.f.env
            .events()
            .all()
            .filter_by_contract(&g.f.core_id)
            .events()
            .to_vec();

    // The wasm really was swapped, and the legacy event still names a signer as
    // the actor. Asserted through the event log because the contract instance is
    // now the upgraded wasm, which answers none of the old entry points.
    let upgraded = streampay_contract::ContractUpgraded {
        new_wasm_hash: hash,
        executed_by: g.b.clone(),
    }
    .to_xdr(&g.f.env, &g.f.core_id);
    assert!(emitted.contains(&upgraded));
}

#[test]
fn stream_policy_and_oracle_config_and_migration_all_dispatch() {
    let g = Gov::setup();

    // Stream policy.
    let policy = StreamPolicy {
        min_rate: 1,
        max_rate: i128::MAX,
        min_duration: DAY,
        max_duration: 30 * DAY,
        min_deposit: 1,
    };
    through_timelock(
        &g,
        &g.a,
        GovernanceAction::SetStreamPolicy(Some(g.f.token.clone()), policy.clone()),
    );
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .get_stream_policy(&Some(g.f.token.clone())),
        Some(policy)
    );

    // Oracle configuration.
    let publisher = Address::generate(&g.f.env);
    through_timelock(
        &g,
        &g.a,
        GovernanceAction::SetOracleConfig(
            addrs(&g.f.env, core::slice::from_ref(&publisher)),
            1,
            3600,
        ),
    );
    let config =
        g.f.core
            .mock_all_auths()
            .oracle_config()
            .expect("oracle config should be set");
    assert_eq!(config.publishers.len(), 1);
    assert_eq!(config.threshold, 1);

    // Unfreeze through governance, then migrate through governance.
    g.f.admin.mock_all_auths().set_frozen(&g.f.governor, &true);
    through_timelock(&g, &g.a, GovernanceAction::SetFrozen(false));
    assert!(!g.f.core.mock_all_auths().is_frozen());

    // Migration requires the freeze, and that precondition belongs to the
    // action: a proposal whose action fails rolls back unscored and stays
    // executable once the state allows it.
    let migrate = g.propose(&g.a, GovernanceAction::MigrateStorage(0, 50));
    g.sign_both(migrate);
    g.mature();
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_execute(&Address::generate(&g.f.env), &migrate)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::ContractNotFrozen);
    // Not consumed: the flag rolled back with the failed action.
    assert!(!g.proposal(migrate).executed);

    g.f.admin.mock_all_auths().set_frozen(&g.f.governor, &true);
    g.f.admin
        .mock_all_auths()
        .governance_execute(&Address::generate(&g.f.env), &migrate);
    let status: MigrationStatus = g.f.core.mock_all_auths().migration_progress();
    assert_eq!(status.current_version, TARGET_SCHEMA_VERSION);
    assert!(status.is_complete);
    assert!(g.proposal(migrate).executed);

    // …and a second execution is refused.
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_execute(&Address::generate(&g.f.env), &migrate)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyExecuted);
}

#[test]
fn a_failing_action_rolls_back_its_executed_flag() {
    let g = Gov::setup();
    // Above the protocol cap: the action's own validation rejects it at dispatch.
    let id = g.propose(&g.a, GovernanceAction::SetFeeBps(MAX_FEE_BPS + 1));
    g.sign_both(id);
    g.mature();
    let err =
        g.f.admin
            .mock_all_auths()
            .try_governance_execute(&Address::generate(&g.f.env), &id)
            .unwrap_err()
            .unwrap();
    assert_eq!(err, StreamError::FeeRateTooHigh);
    assert!(!g.proposal(id).executed);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        0
    );
}

#[test]
fn executing_a_consumed_proposal_is_refused() {
    let g = Gov::setup();
    let id = through_timelock(&g, &g.a, GovernanceAction::SetFeeBps(25));
    let executor = Address::generate(&g.f.env);
    let client = g.f.admin.mock_all_auths();

    let err = client
        .try_governance_execute(&executor, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyExecuted);
    // Signing a consumed proposal is refused too, rather than resurrecting it.
    let err = client.try_governance_sign(&g.a, &id).unwrap_err().unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyExecuted);
    let err = client.try_governance_veto(&g.a, &id).unwrap_err().unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyExecuted);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        25
    );
}

#[test]
fn governance_is_usable_before_the_first_stream_exists() {
    // The timelock is orthogonal to stream lifecycle: a stream created while a
    // proposal is in flight is unaffected, and its funds still move normally.
    let g = Gov::setup();
    let id = g.propose_fee(&g.a, 100);
    let stream = g.f.create_stream(DEPOSIT, 0, DAY, true);
    g.f.advance_time(DAY / 2);
    let half = g.f.core.mock_all_auths().withdraw_max(&stream);
    assert!(half > 0);

    g.sign_both(id);
    g.mature();
    g.execute(id);
    assert_eq!(
        g.f.core
            .mock_all_auths()
            .treasury_status(&g.f.token)
            .fee_bps,
        100
    );
    // The earlier stream keeps its original (fee-less) economics.
    assert_eq!(g.f.core.mock_all_auths().stream_fee(&stream), 0);
}

const KEY_COUNT: usize = 4;

struct ProposalModel {
    id: u64,
    executable_at: u64,
    rotation_to: Option<StdVec<usize>>,
    signers: StdVec<usize>,
    vetoed: bool,
    executed: bool,
}

fn contract_addresses(env: &soroban_sdk::Env, signers: &[Address]) -> Vec<Address> {
    let mut addresses = Vec::new(env);
    for signer in signers {
        addresses.push_back(signer.clone());
    }
    addresses
}

fn current_addresses(keys: &[Address], current: &[usize]) -> StdVec<Address> {
    current.iter().map(|&index| keys[index].clone()).collect()
}

fn selected_signers(mask: u8) -> StdVec<usize> {
    let selected: StdVec<_> = (0..KEY_COUNT)
        .filter(|&index| mask & (1 << index) != 0)
        .collect();
    if selected.len() >= 2 {
        selected
    } else {
        std::vec![0, 1]
    }
}

fn run_governance_sequence(seed: u64, steps: &[(u8, u8, u8, u16)]) -> Result<(), TestCaseError> {
    let f = Fixture::setup_quiet();
    let keys: StdVec<_> = (0..KEY_COUNT).map(|_| Address::generate(&f.env)).collect();
    let mut current = std::vec![0, 1];
    f.admin.mock_all_auths().governance_bootstrap(
        &f.governor,
        &contract_addresses(&f.env, &current_addresses(&keys, &current)),
        &WINDOW,
    );

    let mut proposals = StdVec::<ProposalModel>::new();
    for (step_index, &(operation, selector, signer_mask, time_delta)) in steps.iter().enumerate() {
        let context =
            format!("seed {seed:#x}, step {step_index}, operation {operation}, sequence {steps:?}");
        match operation % 7 {
            0 => {
                let proposer = current[selector as usize % current.len()];
                let id = f.admin.mock_all_auths().governance_propose(
                    &keys[proposer],
                    &GovernanceAction::SetFeeBps(time_delta as u32 % (MAX_FEE_BPS + 1)),
                );
                let now = f.env.ledger().timestamp();
                proposals.push(ProposalModel {
                    id,
                    executable_at: now + WINDOW,
                    rotation_to: None,
                    signers: StdVec::new(),
                    vetoed: false,
                    executed: false,
                });
            }
            1 => {
                let proposer = current[selector as usize % current.len()];
                let rotation_to = selected_signers(signer_mask);
                let candidate = current_addresses(&keys, &rotation_to);
                let id = f.admin.mock_all_auths().governance_propose(
                    &keys[proposer],
                    &GovernanceAction::SetSigners(contract_addresses(&f.env, &candidate)),
                );
                let now = f.env.ledger().timestamp();
                proposals.push(ProposalModel {
                    id,
                    executable_at: now + WINDOW * ROTATION_WINDOW_MULTIPLIER,
                    rotation_to: Some(rotation_to),
                    signers: StdVec::new(),
                    vetoed: false,
                    executed: false,
                });
            }
            2 if !proposals.is_empty() => {
                let index = selector as usize % proposals.len();
                let id = proposals[index].id;
                let attempted: StdVec<_> = current
                    .iter()
                    .copied()
                    .filter(|&key| signer_mask & (1 << key) != 0)
                    .collect();
                for key in attempted {
                    let should_sign = !proposals[index].executed
                        && !proposals[index].vetoed
                        && !proposals[index].signers.contains(&key);
                    let result = f
                        .admin
                        .mock_all_auths()
                        .try_governance_sign(&keys[key], &id);
                    prop_assert_eq!(result.is_ok(), should_sign, "{}", context);
                    if should_sign {
                        proposals[index].signers.push(key);
                    }
                }
            }
            3 if !proposals.is_empty() => {
                let index = selector as usize % proposals.len();
                let proposal = &proposals[index];
                let required = if proposal.rotation_to.is_some() {
                    1
                } else {
                    REQUIRED_SIGNATURES as usize
                };
                let live_signatures = proposal
                    .signers
                    .iter()
                    .filter(|key| current.contains(key))
                    .count();
                let should_execute = !proposal.executed
                    && !proposal.vetoed
                    && f.env.ledger().timestamp() >= proposal.executable_at
                    && live_signatures >= required;
                let id = proposal.id;
                let result = f
                    .admin
                    .mock_all_auths()
                    .try_governance_execute(&Address::generate(&f.env), &id);
                prop_assert_eq!(result.is_ok(), should_execute, "{}", context);
                if should_execute {
                    proposals[index].executed = true;
                    if let Some(rotation) = &proposals[index].rotation_to {
                        current = rotation.clone();
                    }
                }
            }
            4 if !proposals.is_empty() => {
                let index = selector as usize % proposals.len();
                let signer = current[signer_mask as usize % current.len()];
                let should_veto = !proposals[index].executed
                    && !proposals[index].vetoed
                    && f.env.ledger().timestamp() < proposals[index].executable_at;
                let result = f
                    .admin
                    .mock_all_auths()
                    .try_governance_veto(&keys[signer], &proposals[index].id);
                prop_assert_eq!(result.is_ok(), should_veto, "{}", context);
                if should_veto {
                    proposals[index].vetoed = true;
                }
            }
            5 => {
                let delta = time_delta as u64 % (WINDOW * 2 + 1);
                f.advance_time(delta);
            }
            6 if !proposals.is_empty() => {
                // Maturity closes the veto window but does not void the proposal.
                let index = selector as usize % proposals.len();
                let now = f.env.ledger().timestamp();
                if now < proposals[index].executable_at {
                    f.advance_time(proposals[index].executable_at - now + (time_delta as u64 % 3));
                }
                let signer = current[signer_mask as usize % current.len()];
                let result = f
                    .admin
                    .mock_all_auths()
                    .try_governance_veto(&keys[signer], &proposals[index].id);
                prop_assert!(
                    !result.is_ok(),
                    "{}: veto succeeded after maturity",
                    context
                );
            }
            _ => {}
        }

        let client = f.admin.mock_all_auths();
        prop_assert_eq!(
            client.governance_signers(),
            contract_addresses(&f.env, &current_addresses(&keys, &current)),
            "{}: current signer set diverged",
            context
        );
        for proposal in &proposals {
            let record = client
                .governance_proposal(&proposal.id)
                .expect("model proposal must exist");
            prop_assert_eq!(record.executed, proposal.executed, "{}", context);
            prop_assert_eq!(record.vetoed, proposal.vetoed, "{}", context);
            prop_assert_eq!(record.executable_at, proposal.executable_at, "{}", context);
            prop_assert_eq!(
                record.signers,
                contract_addresses(&f.env, &current_addresses(&keys, &proposal.signers)),
                "{}: recorded signatures diverged",
                context
            );
            if record.executed {
                prop_assert!(!record.vetoed, "{}: vetoed proposal executed", context);
                prop_assert!(
                    f.env.ledger().timestamp() >= record.executable_at,
                    "{}: proposal executed before its delay",
                    context
                );
            }
        }
    }
    Ok(())
}

#[test]
fn property_governance_lifecycle_sequences_preserve_timelock_invariants() {
    const SEEDS: [u64; 3] = [0x60A7_1101, 0x60A7_1102, 0x60A7_1103];
    const CASES_PER_SEED: u32 = 12;

    let sequence = proptest::collection::vec(any::<(u8, u8, u8, u16)>(), 1..33);
    for seed in SEEDS {
        let mut runner = TestRunner::new(ProptestConfig {
            cases: CASES_PER_SEED,
            rng_seed: RngSeed::Fixed(seed),
            ..ProptestConfig::default()
        });
        if let Err(error) = runner.run(&sequence, |steps| run_governance_sequence(seed, &steps)) {
            panic!("governance lifecycle property failed with seed {seed:#x}: {error}");
        }
    }
}

#[test]
fn create_streams_charges_fees_for_each_stream() {
    let f = Fixture::setup();
    f.admin.mock_all_auths().set_fee_bps(&f.governor, &100);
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
                start_time: now,
                end_time: now + DAY,
                cancelable: false,
            },
        ],
    );

    let ids = f.admin.mock_all_auths().create_streams(&f.sender, &inputs);
    assert_eq!(
        f.core.mock_all_auths().stream_fee(&ids.get(0).unwrap()),
        DEPOSIT / 200
    );
    assert_eq!(
        f.core.mock_all_auths().stream_fee(&ids.get(1).unwrap()),
        DEPOSIT / 200
    );
    assert_eq!(
        f.core
            .mock_all_auths()
            .treasury_status(&f.token)
            .charged_total,
        DEPOSIT / 100
    );
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.core_id),
        DEPOSIT + DEPOSIT / 100
    );
}

#[test]
fn set_fee_bps_enforces_cap_and_governance() {
    let f = Fixture::setup();
    // Exactly at the cap: accepted.
    f.admin
        .mock_all_auths()
        .set_fee_bps(&f.governor, &streampay_contract::MAX_FEE_BPS);
    assert_eq!(
        f.core.treasury_status(&f.token).fee_bps,
        streampay_contract::MAX_FEE_BPS
    );

    // One basis point above the protocol cap: rejected, state unchanged.
    let err = f
        .admin
        .mock_all_auths()
        .try_set_fee_bps(&f.governor, &(streampay_contract::MAX_FEE_BPS + 1))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::FeeRateTooHigh);
    assert_eq!(
        f.core.treasury_status(&f.token).fee_bps,
        streampay_contract::MAX_FEE_BPS
    );

    // A non-governor cannot touch the rate, even below the cap.
    let stranger = Address::generate(&f.env);
    let err = f
        .admin
        .mock_all_auths()
        .try_set_fee_bps(&stranger, &10)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);
    assert_eq!(
        f.core.treasury_status(&f.token).fee_bps,
        streampay_contract::MAX_FEE_BPS
    );
}

#[test]
fn withdraw_treasury_pays_out_and_tracks_totals() {
    let f = Fixture::setup();
    set_fee(&f, 100);
    let fee = DEPOSIT / 100;
    let _ = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let vault = Address::generate(&f.env);
    let half = fee / 2;

    f.admin
        .mock_all_auths()
        .withdraw_treasury(&f.governor, &f.token, &vault, &half);

    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&vault), half);
    let status = f.core.treasury_status(&f.token);
    assert_eq!(status.charged_total, fee);
    assert_eq!(status.withdrawn_total, half);
    assert_eq!(status.collectible, fee - half);

    // The rest drains cleanly, then not a unit more.
    f.admin
        .mock_all_auths()
        .withdraw_treasury(&f.governor, &f.token, &vault, &(fee - half));
    let err = f
        .admin
        .mock_all_auths()
        .try_withdraw_treasury(&f.governor, &f.token, &vault, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::InsufficientTreasuryBalance);
    // Stream funds are untouched by the treasury drain.
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.core_id),
        DEPOSIT
    );
}

#[test]
fn withdraw_treasury_rejects_zero_and_non_governor() {
    let f = Fixture::setup();
    set_fee(&f, 100);
    let _ = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);

    let err = f
        .admin
        .mock_all_auths()
        .try_withdraw_treasury(&f.governor, &f.token, &f.governor, &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ZeroAmount);

    let stranger = Address::generate(&f.env);
    let err = f
        .admin
        .mock_all_auths()
        .try_withdraw_treasury(&stranger, &f.token, &stranger, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);

    // An attacker "signing" the call still fails the governor identity check.
    f.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &f.admin_id,
            fn_name: "withdraw_treasury",
            args: (stranger.clone(), f.token.clone(), stranger.clone(), 1i128).into_val(&f.env),
            sub_invokes: &[],
        },
    }]);
    assert!(f
        .admin
        .try_withdraw_treasury(&stranger, &f.token, &stranger, &1)
        .is_err());
}

#[test]
fn fully_withdrawn_stream_leaves_only_fees_in_contract() {
    let f = Fixture::setup();
    set_fee(&f, 100);
    let fee = DEPOSIT / 100;
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, false);
    f.advance_time(20 * DAY);

    f.core.mock_all_auths().withdraw_max(&id); // pays the full deposit

    assert_eq!(f.core.get_stream(&id).status, StreamStatus::Depleted);
    assert_eq!(
        TokenClient::new(&f.env, &f.token).balance(&f.recipient),
        DEPOSIT
    );
    // Every deposit unit went to the recipient; the contract now holds
    // exactly the fees.
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.core_id), fee);

    let vault = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .withdraw_treasury(&f.governor, &f.token, &vault, &fee);
    assert_eq!(TokenClient::new(&f.env, &f.token).balance(&f.core_id), 0);
}

#[test]
fn fee_events_are_emitted_with_expected_payloads() {
    let f = Fixture::setup();
    set_fee(&f, 50);
    let now = f.env.ledger().timestamp();
    let id = f.core.mock_all_auths().create_stream(
        &f.sender,
        &f.recipient,
        &f.token,
        &DEPOSIT,
        &(now + DAY),
        &(now + DAY + 10 * DAY),
        &true,
    );
    let fee = DEPOSIT * 50 / 10_000;

    // StreamCreated then FeeCharged, in that order, typed as full XDR.
    let created = streampay_contract::StreamCreated {
        stream_id: id,
        sender: f.sender.clone(),
        recipient: f.recipient.clone(),
        token: f.token.clone(),
        deposit: DEPOSIT,
        start_time: now + DAY,
        end_time: now + DAY + 10 * DAY,
        cancelable: true,
    };
    let charged = streampay_contract::FeeCharged {
        stream_id: id,
        token: f.token.clone(),
        payer: f.sender.clone(),
        amount: fee,
        fee_bps: 50,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.core_id),
        [
            created.to_xdr(&f.env, &f.core_id),
            charged.to_xdr(&f.env, &f.core_id),
        ],
    );

    // FeeWithdrawn after a treasury withdrawal (event log drains on read).
    f.admin
        .mock_all_auths()
        .withdraw_treasury(&f.governor, &f.token, &f.governor, &fee);
    let withdrawn = streampay_contract::FeeWithdrawn {
        token: f.token.clone(),
        governor: f.governor.clone(),
        recipient: f.governor.clone(),
        amount: fee,
        withdrawn_total: fee,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.core_id),
        [withdrawn.to_xdr(&f.env, &f.core_id)],
    );
}

#[test]
fn governor_rotation_is_two_step() {
    let f = Fixture::setup();
    let next = Address::generate(&f.env);

    // A stranger cannot nominate.
    let stranger = Address::generate(&f.env);
    let err = f
        .admin
        .mock_all_auths()
        .try_nominate_governor(&stranger, &next)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);

    // Accepting before any nomination reverts.
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_governor(&next)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NoPendingGovernor);

    // The governor nominates; only the nominee can accept.
    f.admin
        .mock_all_auths()
        .nominate_governor(&f.governor, &next);
    assert_eq!(
        f.core.treasury_status(&f.token).pending_governor,
        Some(next.clone())
    );
    let other = Address::generate(&f.env);
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_governor(&other)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);

    // Acceptance moves the powers.
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_governor(&next);
    let status = f.core.treasury_status(&f.token);
    assert_eq!(status.governor, next.clone());
    assert_eq!(status.pending_governor, None::<Address>);

    // Acceptance moves the powers — including the admin contract's cached
    // governor, so the old governor loses all powers on acceptance and the
    // new governor can govern. (Issue #441: the split initially forgot to
    // update `AdminDataKey::Governor` in `accept_governor`, so the old
    // governor kept passing `require_governor` while the new one was locked
    // out. This test pinned that gap; it now pins the fix.)
    assert_eq!(f.admin.governor(), next);
    let err = f
        .admin
        .mock_all_auths()
        .try_set_fee_bps(&f.governor, &10)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);
    f.admin.mock_all_auths().set_fee_bps(&next, &10);
    assert_eq!(f.core.treasury_status(&f.token).fee_bps, 10);

    // The nomination is consumed: a second accept reverts.
    let err = f
        .admin
        .mock_all_auths_allowing_non_root_auth()
        .try_accept_governor(&next)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NoPendingGovernor);
}

#[test]
fn freeze_and_unfreeze_governor_controls_and_mutation_gates() {
    let f = Fixture::setup();
    let now = f.env.ledger().timestamp();
    let stranger = Address::generate(&f.env);

    // Initial state: not frozen, schema version 1.
    assert!(!f.core.is_frozen());
    assert_eq!(f.core.schema_version(), INITIAL_SCHEMA_VERSION);

    // Create an active stream before freezing.
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    assert_eq!(f.core.get_stream(&id).status, StreamStatus::Active);

    // Stranger cannot freeze.
    let res = f.admin.mock_all_auths().try_set_frozen(&stranger, &true);
    assert_eq!(res.unwrap_err().unwrap(), StreamError::NotGovernor);

    // Governor freezes the contract.
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    assert!(f.core.is_frozen());

    // Advance time into the stream window so funds accrue.
    f.advance_time(5 * DAY);

    // All mutating entrypoints revert with ContractFrozen:
    // 1. create_stream
    let err = f
        .core
        .mock_all_auths()
        .try_create_stream(
            &f.sender,
            &f.recipient,
            &f.token,
            &DEPOSIT,
            &(now + 6 * DAY),
            &(now + 16 * DAY),
            &false,
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);

    // 2. withdraw
    let err = f
        .core
        .mock_all_auths()
        .try_withdraw(&id, &100)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);

    // 3. withdraw_max
    let err = f
        .core
        .mock_all_auths()
        .try_withdraw_max(&id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);

    // 4. cancel_stream
    let err = f
        .core
        .mock_all_auths()
        .try_cancel_stream(&f.sender, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);

    // 5. top_up
    let err = f
        .core
        .mock_all_auths()
        .try_top_up(&id, &DEPOSIT)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);

    // 6. withdraw_many — the batch gate runs before any entry is read, so a
    // frozen contract cannot be claimed through the batch path either.
    let mut ids = soroban_sdk::Vec::new(&f.env);
    ids.push_back(id);
    let err = f
        .admin
        .mock_all_auths()
        .try_withdraw_many(&f.recipient, &ids, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);

    // All read-only views remain completely functional while frozen:
    let s = f.core.get_stream(&id);
    assert_eq!(s.id, id);
    let avail = f.core.available(&id);
    assert!(avail > 0);
    assert_eq!(f.core.recipient_streams(&f.recipient, &0, &10).len(), 1);
    assert_eq!(f.core.sender_streams(&f.sender, &0, &10).len(), 1);
    assert_eq!(f.core.total_streams(), 1);
    assert_eq!(f.core.schema_version(), INITIAL_SCHEMA_VERSION);
    let status = f.core.treasury_status(&f.token);
    assert_eq!(status.governor, f.governor);
    let progress = f.core.migration_progress();
    assert_eq!(progress.current_version, INITIAL_SCHEMA_VERSION);
    assert!(!progress.is_complete);

    // Stranger cannot unfreeze.
    let res = f.admin.mock_all_auths().try_set_frozen(&stranger, &false);
    assert_eq!(res.unwrap_err().unwrap(), StreamError::NotGovernor);

    // Governor unfreezes the contract.
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    assert!(!f.core.is_frozen());

    // Mutations succeed again after unfreeze.
    let withdrawn = f.core.mock_all_auths().withdraw_max(&id);
    assert!(withdrawn > 0);
    assert_eq!(f.core.get_stream(&id).withdrawn, withdrawn);
}

#[test]
fn upgrade_timelock_proposal_cancellation_and_execution() {
    let f = Fixture::setup();
    let stranger = Address::generate(&f.env);
    let wasm_hash = f.env.deployer().upload_contract_wasm(UPGRADE_WASM);

    assert_eq!(f.core.pending_upgrade(), None);

    // Non-governor cannot propose upgrade.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_upgrade(&stranger, &wasm_hash, &MIN_UPGRADE_DELAY_SECONDS)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);

    // Proposed delay below MIN_UPGRADE_DELAY_SECONDS is rejected.
    let err = f
        .admin
        .mock_all_auths()
        .try_propose_upgrade(&f.governor, &wasm_hash, &(MIN_UPGRADE_DELAY_SECONDS - 1))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::UpgradeDelayTooShort);

    // Governor proposes upgrade with valid timelock delay.
    let now = f.env.ledger().timestamp();
    f.admin
        .mock_all_auths()
        .propose_upgrade(&f.governor, &wasm_hash, &MIN_UPGRADE_DELAY_SECONDS);

    let pending = f.core.pending_upgrade().expect("pending upgrade expected");
    assert_eq!(pending.new_wasm_hash, wasm_hash);
    assert_eq!(pending.unlock_time, now + MIN_UPGRADE_DELAY_SECONDS);

    // Non-governor cannot cancel or execute upgrade.
    let err = f
        .admin
        .mock_all_auths()
        .try_cancel_upgrade(&stranger)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);
    let err = f
        .admin
        .mock_all_auths()
        .try_execute_upgrade(&stranger)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);

    // Governor cannot execute before timelock expires.
    f.advance_time(MIN_UPGRADE_DELAY_SECONDS - 10);
    let err = f
        .admin
        .mock_all_auths()
        .try_execute_upgrade(&f.governor)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::TimelockNotExpired);

    // Governor can cancel the upgrade.
    f.admin.mock_all_auths().cancel_upgrade(&f.governor);
    assert_eq!(f.core.pending_upgrade(), None);

    // Cannot execute after cancellation.
    let err = f
        .admin
        .mock_all_auths()
        .try_execute_upgrade(&f.governor)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NoPendingUpgrade);

    // Cannot cancel when nothing is pending.
    let err = f
        .admin
        .mock_all_auths()
        .try_cancel_upgrade(&f.governor)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NoPendingUpgrade);

    // Propose again and execute after timelock expires.
    f.admin
        .mock_all_auths()
        .propose_upgrade(&f.governor, &wasm_hash, &MIN_UPGRADE_DELAY_SECONDS);
    f.advance_time(MIN_UPGRADE_DELAY_SECONDS + 1);

    f.admin.mock_all_auths().execute_upgrade(&f.governor);
}

#[test]
fn freezing_the_contract_gates_both_refund_routing_paths() {
    let f = Fixture::setup();
    let id = f.create_stream(DEPOSIT, DAY, 10 * DAY, false);
    let vault = Address::generate(&f.env);
    let now = f.env.ledger().timestamp();

    f.admin.mock_all_auths().set_frozen(&f.governor, &true);

    assert_eq!(
        f.core
            .mock_all_auths()
            .try_set_refund_target(&f.sender, &id, &vault)
            .unwrap_err()
            .unwrap(),
        StreamError::ContractFrozen
    );
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_create_stream_with_refund(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(now + DAY),
                &(now + 2 * DAY),
                &false,
                &vault,
            )
            .unwrap_err()
            .unwrap(),
        StreamError::ContractFrozen
    );
    // Read-only routing state stays available while frozen, like every other
    // view: an auditor must be able to see where a refund would go.
    assert_eq!(f.core.refund_target(&id), f.sender);

    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    route_refund(&f, &f.sender, id, &vault);
    assert_eq!(f.core.refund_target(&id), vault);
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
    /// The contract paying out (the core): matched against `transfer.from`.
    payer: Address,
    /// The contract to re-enter (the admin): owns `withdraw_treasury` now.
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
    pub fn arm(
        env: Env,
        payer: Address,
        target: Address,
        token: Address,
        governor: Address,
        amount: i128,
    ) {
        env.storage().temporary().set(
            &TreasuryAttackKey::Armed,
            &Some(TreasuryAttack {
                payer,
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
            if a.payer == from {
                // Disarm first, then reenter. The treasury accounting has
                // already been updated, so the inner withdrawal must fail.
                env.storage().temporary().remove(&TreasuryAttackKey::Armed);
                let inner = crate::test_client::StreamAdminClient::new(&env, &a.target);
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

#[test]
fn reentrant_treasury_withdrawal_cannot_double_spend() {
    let env = Env::default();
    env.mock_all_auths();

    let mal_id = env.register(ReentrantTreasuryToken, ());
    let mal = ReentrantTreasuryTokenClient::new(&env, &mal_id);
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let governor = Address::generate(&env);

    let contract_id = env.register(StreamingPayments, (governor.clone(),));
    let core = CoreClient::new(&env, &contract_id);
    let admin_id = env.register(StreamAdmin, (contract_id.clone(), governor.clone()));
    let admin = StreamAdminClient::new(&env, &admin_id);
    core.mock_all_auths()
        .set_admin_contract(&governor, &admin_id);

    // Fee on: 100 bps of DEPOSIT collected at creation.
    admin.mock_all_auths().set_fee_bps(&governor, &100);
    let now = env.ledger().timestamp();
    let id = core.create_stream(
        &sender,
        &recipient,
        &mal_id,
        &DEPOSIT,
        &(now + DAY),
        &(now + DAY + 10 * DAY),
        &false,
    );
    let fee = DEPOSIT / 100;
    assert_eq!(core.stream_fee(&id), fee);
    assert_eq!(core.treasury_status(&mal_id).charged_total, fee);

    // Arm the trap: while the treasury payout transfers, the token reenters
    // withdraw_treasury trying to grab the same fee again.
    mal.arm(&contract_id, &admin_id, &mal_id, &governor, &fee);
    admin.withdraw_treasury(&governor, &mal_id, &governor, &fee);

    // Exactly one withdrawal happened: the reentrant call saw the
    // already-persisted accounting and failed.
    let status = core.treasury_status(&mal_id);
    assert_eq!(status.withdrawn_total, fee);
    assert_eq!(status.collectible, 0);
}

/// Property: across random activity sequences (creates, withdrawals,
/// over-withdraw attempts, cancels, top-ups, fee reconfigurations, treasury
/// drains), after every single step
///   1. `treasury_status` equals the model ledger per token,
///   2. the paged `verify_treasury` scan sums exactly to `charged_total`
///      (the verifier always agrees), and
///   3. the contract's token balance equals outstanding stream funds plus
///      the collectible fees — fee funds and stream funds never mix.
#[test]
fn property_random_activity_sequences_keep_the_verifier_in_agreement() {
    for seed in [0x5EED_C0DE_0001, 0x5EED_C0DE_0002, 0x5EED_C0DE_0003] {
        run_fee_property(seed, 120);
    }
}

/// Property: every state-mutating entrypoint (`create_stream`, `create_streams`,
/// `withdraw`, `withdraw_max`, `top_up`, `cancel_stream`, `withdraw_treasury`)
/// strictly preserves value conservation:
///   1. For every stream: deposit == withdrawn + available_recipient + refundable_sender.
///   2. For each token: token_balance(contract) == sum(active_escrows) + treasury_fees_retained.
#[test]
fn property_value_conservation_across_all_state_mutating_entrypoints() {
    for seed in [0xC011_5EED_0001, 0xC011_5EED_0002, 0xC011_5EED_0003] {
        run_value_conservation_property(seed, 100);
    }
}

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

fn scan_all_fees(core: &CoreClient<'_>, token: &Address) -> i128 {
    let mut total: i128 = 0;
    let mut start: u64 = 1;
    let mut pages = 0;
    loop {
        let scan = core.verify_treasury(token, &start, &50);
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

/// Sets the fee via the admin contract (moved from core `test.rs`).
fn set_fee(f: &Fixture, bps: u32) {
    f.admin.mock_all_auths().set_fee_bps(&f.governor, &bps);
}

/// Routes the refund claim of `id` to `target` as `caller` (moved from core
/// `test.rs`).
fn route_refund(f: &Fixture, caller: &Address, id: u64, target: &Address) {
    f.core
        .mock_all_auths()
        .set_refund_target(caller, &id, target);
}

/// A minimal but valid contract wasm. The upgrade tests upload it so that a
/// proposed `new_wasm_hash` really resolves in the test environment.
#[rustfmt::skip]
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

fn run_fee_property(seed: u64, steps: usize) {
    let env = Env::default();
    env.mock_all_auths();

    let sacs: [Address; 2] = [
        env.register_stellar_asset_contract_v2(Address::generate(&env))
            .address(),
        env.register_stellar_asset_contract_v2(Address::generate(&env))
            .address(),
    ];
    let sender = Address::generate(&env);
    let recipient = Address::generate(&env);
    let governor = Address::generate(&env);
    let vault = Address::generate(&env);

    let contract_id = env.register(StreamingPayments, (governor.clone(),));
    let core = CoreClient::new(&env, &contract_id);
    let admin_id = env.register(StreamAdmin, (contract_id.clone(), governor.clone()));
    let admin = StreamAdminClient::new(&env, &admin_id);
    core.mock_all_auths()
        .set_admin_contract(&governor, &admin_id);
    for token in &sacs {
        StellarAssetClient::new(&env, token).mint(&sender, &1_000_000_000_000i128);
        StellarAssetClient::new(&env, token).approve(
            &sender,
            &contract_id,
            &(i128::MAX / 2),
            &1_000_000u32,
        );
    }

    let mut rng = Rng(seed | 1);
    let mut streams: StdVec<PStream> = StdVec::new();
    let mut charged = [0i128; 2];
    let mut twithdrawn = [0i128; 2];
    let mut fee_bps: u32 = 0;

    for step in 0..steps {
        let ctx = format!("seed {seed:#x} step {step}");
        match rng.below(8) {
            0 => {
                // create a stream
                let ti = rng.below(2) as usize;
                let deposit =
                    streampay_contract::MIN_STREAM_DEPOSIT + rng.below(1_000_000_000) as i128;
                let duration = 1 + rng.below(200);
                let start_in = rng.below(3);
                let cancelable = rng.below(2) == 0;
                let now = env.ledger().timestamp();
                let fee = streampay_contract::fee_amount(deposit, fee_bps).unwrap();
                let id = core.mock_all_auths().create_stream(
                    &sender,
                    &recipient,
                    &sacs[ti],
                    &deposit,
                    &(now + start_in),
                    &(now + start_in + duration),
                    &cancelable,
                );
                assert_eq!(id as usize, streams.len() + 1, "{ctx}: id sequence");
                charged[ti] += fee;
                streams.push(PStream {
                    token_idx: ti,
                    deposit,
                    withdrawn: 0,
                    fee,
                    start: now + start_in,
                    end: now + start_in + duration,
                    cancelable,
                    live: true,
                });
            }
            1 => {
                // advance time
                env.ledger()
                    .with_mut(|li| li.timestamp += 1 + rng.below(50));
            }
            2 => {
                // withdraw / withdraw_max / over-withdraw attempt
                if streams.is_empty() {
                    continue;
                }
                let idx = rng.below(streams.len() as u64) as usize;
                if !streams[idx].live {
                    continue;
                }
                let id = (idx as u64) + 1;
                let now = env.ledger().timestamp();
                let avail = streams[idx].available(now);
                // Mid-window claims below the dust floor are refused (#78).
                let end = streams[idx].end;
                let dust =
                    move |amount: i128| now < end && amount < streampay_contract::MIN_CLAIM_AMOUNT;
                match rng.below(4) {
                    0 | 1 if avail > 0 => {
                        let amount = if rng.below(2) == 0 {
                            avail
                        } else {
                            1 + rng.below(avail as u64) as i128
                        };
                        if dust(amount) {
                            let err = core
                                .mock_all_auths()
                                .try_withdraw(&id, &amount)
                                .unwrap_err()
                                .unwrap();
                            assert_eq!(err, StreamError::ClaimBelowMinimum, "{ctx}: dust claim");
                        } else {
                            core.mock_all_auths().withdraw(&id, &amount);
                            streams[idx].withdrawn += amount;
                        }
                    }
                    2 => {
                        // Over-withdrawal must always revert, leaving state intact.
                        let err = core
                            .mock_all_auths()
                            .try_withdraw(&id, &(avail + 1))
                            .unwrap_err()
                            .unwrap();
                        assert_eq!(
                            err,
                            StreamError::AmountExceedsAvailable,
                            "{ctx}: over-withdraw"
                        );
                    }
                    _ => {
                        if avail > 0 && dust(avail) {
                            let err = core
                                .mock_all_auths()
                                .try_withdraw_max(&id)
                                .unwrap_err()
                                .unwrap();
                            assert_eq!(err, StreamError::ClaimBelowMinimum, "{ctx}: dust max");
                        } else if avail > 0 {
                            let paid = core.mock_all_auths().withdraw_max(&id);
                            assert_eq!(paid, avail, "{ctx}: withdraw_max pays available");
                            streams[idx].withdrawn += paid;
                        } else {
                            let err = core
                                .mock_all_auths()
                                .try_withdraw_max(&id)
                                .unwrap_err()
                                .unwrap();
                            assert_eq!(err, StreamError::NothingToWithdraw, "{ctx}");
                        }
                    }
                }
                if streams[idx].withdrawn == streams[idx].deposit {
                    streams[idx].live = false;
                }
            }
            3 => {
                // cancel (sender)
                if streams.is_empty() {
                    continue;
                }
                let idx = rng.below(streams.len() as u64) as usize;
                if !streams[idx].live {
                    continue;
                }
                let id = (idx as u64) + 1;
                let now = env.ledger().timestamp();
                let avail = streams[idx].available(now);
                core.mock_all_auths().cancel_stream(&sender, &id);
                streams[idx].withdrawn += avail;
                streams[idx].live = false;
            }
            4 => {
                // top up
                if streams.is_empty() {
                    continue;
                }
                let idx = rng.below(streams.len() as u64) as usize;
                if !streams[idx].live {
                    continue;
                }
                let amount = 1 + rng.below(10_000) as i128;
                core.mock_all_auths().top_up(&((idx as u64) + 1), &amount);
                streams[idx].deposit += amount;
            }
            5 => {
                // reconfigure the fee rate
                fee_bps = rng.below(streampay_contract::MAX_FEE_BPS as u64 + 1) as u32;
                admin.mock_all_auths().set_fee_bps(&governor, &fee_bps);
            }
            6 => {
                // treasury withdrawal (valid drain, exact drain, or a
                // guaranteed-to-fail attempt)
                let ti = rng.below(2) as usize;
                let collectible = charged[ti] - twithdrawn[ti];
                match rng.below(3) {
                    0 if collectible > 0 => {
                        let amount = 1 + rng.below(collectible as u64) as i128;
                        admin
                            .mock_all_auths()
                            .withdraw_treasury(&governor, &sacs[ti], &vault, &amount);
                        twithdrawn[ti] += amount;
                    }
                    1 => {
                        let amount = if collectible == 0 {
                            0
                        } else {
                            collectible + 1 + rng.below(1_000) as i128
                        };
                        let expected = if amount == 0 {
                            StreamError::ZeroAmount
                        } else {
                            StreamError::InsufficientTreasuryBalance
                        };
                        let err = admin
                            .mock_all_auths()
                            .try_withdraw_treasury(&governor, &sacs[ti], &vault, &amount)
                            .unwrap_err()
                            .unwrap();
                        assert_eq!(err, expected, "{ctx}: treasury overdraw guard");
                    }
                    _ => {
                        if collectible > 0 {
                            admin.mock_all_auths().withdraw_treasury(
                                &governor,
                                &sacs[ti],
                                &vault,
                                &collectible,
                            );
                            twithdrawn[ti] += collectible;
                        }
                    }
                }
            }
            _ => {
                // cancel by the recipient (only on cancelable streams)
                if streams.is_empty() {
                    continue;
                }
                let idx = rng.below(streams.len() as u64) as usize;
                if !streams[idx].live || !streams[idx].cancelable {
                    continue;
                }
                let id = (idx as u64) + 1;
                let now = env.ledger().timestamp();
                let avail = streams[idx].available(now);
                core.mock_all_auths().cancel_stream(&recipient, &id);
                streams[idx].withdrawn += avail;
                streams[idx].live = false;
            }
        }

        // --- invariants, after every step ---
        assert_eq!(
            core.total_streams() as usize,
            streams.len(),
            "{ctx}: total_streams"
        );

        for (i, s) in streams.iter().enumerate() {
            assert_eq!(
                core.stream_fee(&((i as u64) + 1)),
                s.fee,
                "{ctx}: per-stream fee {}",
                i + 1
            );
        }

        for ti in 0..2 {
            let status = core.treasury_status(&sacs[ti]);
            assert_eq!(status.fee_bps, fee_bps, "{ctx}: fee_bps");
            assert_eq!(status.charged_total, charged[ti], "{ctx}: charged");
            assert_eq!(status.withdrawn_total, twithdrawn[ti], "{ctx}: withdrawn");
            assert_eq!(
                status.collectible,
                charged[ti] - twithdrawn[ti],
                "{ctx}: collectible"
            );

            // The verifier always agrees.
            let scanned = scan_all_fees(&core, &sacs[ti]);
            assert_eq!(
                scanned, charged[ti],
                "{ctx}: verifier disagrees for token {ti}"
            );

            // Conservation: the contract holds exactly what it owes —
            // outstanding stream funds + collectible fees.
            let outstanding: i128 = streams
                .iter()
                .filter(|s| s.token_idx == ti && s.live)
                .map(|s| s.deposit - s.withdrawn)
                .sum();
            assert_eq!(
                TokenClient::new(&env, &sacs[ti]).balance(&contract_id),
                outstanding + charged[ti] - twithdrawn[ti],
                "{ctx}: balance conservation for token {ti}"
            );
        }
    }
}

fn run_value_conservation_property(seed: u64, steps: usize) {
    let env = Env::default();
    env.mock_all_auths();

    // Multi-token: Native XLM SAC and issued asset SAC
    let token_native = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let token_sac = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let tokens = [token_native, token_sac];

    let sender = Address::generate(&env);
    let recipients = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let governor = Address::generate(&env);
    let vault = Address::generate(&env);

    let contract_id = env.register(StreamingPayments, (governor.clone(),));
    let core = CoreClient::new(&env, &contract_id);
    let admin_id = env.register(StreamAdmin, (contract_id.clone(), governor.clone()));
    let admin = StreamAdminClient::new(&env, &admin_id);
    core.mock_all_auths()
        .set_admin_contract(&governor, &admin_id);

    for token in &tokens {
        StellarAssetClient::new(&env, token).mint(&sender, &1_000_000_000_000_000i128);
        StellarAssetClient::new(&env, token).approve(
            &sender,
            &contract_id,
            &(i128::MAX / 2),
            &1_000_000u32,
        );
    }

    let mut rng = Rng(seed | 1);
    let mut stream_ids: StdVec<u64> = StdVec::new();

    for step in 0..steps {
        let ctx = format!("conservation seed {seed:#x} step {step}");
        match rng.below(9) {
            0 => {
                // 1. create_stream
                let ti = rng.below(2) as usize;
                let ri = rng.below(3) as usize;
                let deposit = streampay_contract::MIN_STREAM_DEPOSIT + rng.below(1_000_000) as i128;
                let duration = 10 + rng.below(500);
                let start_in = rng.below(10);
                let cancelable = rng.below(2) == 0;
                let now = env.ledger().timestamp();
                let id = core.mock_all_auths().create_stream(
                    &sender,
                    &recipients[ri],
                    &tokens[ti],
                    &deposit,
                    &(now + start_in),
                    &(now + start_in + duration),
                    &cancelable,
                );
                stream_ids.push(id);
            }
            1 => {
                // 2. create_streams (atomic batch)
                let count = 1 + rng.below(3) as usize;
                let mut inputs = soroban_sdk::Vec::new(&env);
                let now = env.ledger().timestamp();
                for _ in 0..count {
                    let ti = rng.below(2) as usize;
                    let ri = rng.below(3) as usize;
                    let deposit =
                        streampay_contract::MIN_STREAM_DEPOSIT + rng.below(500_000) as i128;
                    let duration = 10 + rng.below(300);
                    let start_in = rng.below(5);
                    let cancelable = rng.below(2) == 0;
                    inputs.push_back(StreamInput {
                        recipient: recipients[ri].clone(),
                        token: tokens[ti].clone(),
                        deposit_amount: deposit,
                        start_time: now + start_in,
                        end_time: now + start_in + duration,
                        cancelable,
                    });
                }
                let ids = admin.mock_all_auths().create_streams(&sender, &inputs);
                for id in ids.iter() {
                    stream_ids.push(id);
                }
            }
            2 => {
                // advance time
                env.ledger()
                    .with_mut(|li| li.timestamp += 1 + rng.below(60));
            }
            3 => {
                // 3. withdraw (partial or available)
                if !stream_ids.is_empty() {
                    let id = stream_ids[rng.below(stream_ids.len() as u64) as usize];
                    let stream = core.get_stream(&id);
                    if stream.status == StreamStatus::Active {
                        let avail = core.available(&id);
                        if avail > 0 {
                            let withdraw_amt = 1 + rng.below(avail as u64) as i128;
                            // Mid-window claims below the dust floor are refused (#78).
                            if env.ledger().timestamp() < stream.end_time
                                && withdraw_amt < streampay_contract::MIN_CLAIM_AMOUNT
                            {
                                let err = core
                                    .mock_all_auths()
                                    .try_withdraw(&id, &withdraw_amt)
                                    .unwrap_err()
                                    .unwrap();
                                assert_eq!(err, StreamError::ClaimBelowMinimum, "{ctx}");
                            } else {
                                core.mock_all_auths().withdraw(&id, &withdraw_amt);
                            }
                        }
                    }
                }
            }
            4 => {
                // 4. withdraw_max
                if !stream_ids.is_empty() {
                    let id = stream_ids[rng.below(stream_ids.len() as u64) as usize];
                    let stream = core.get_stream(&id);
                    if stream.status == StreamStatus::Active {
                        let avail = core.available(&id);
                        if avail > 0
                            && env.ledger().timestamp() < stream.end_time
                            && avail < streampay_contract::MIN_CLAIM_AMOUNT
                        {
                            let err = core
                                .mock_all_auths()
                                .try_withdraw_max(&id)
                                .unwrap_err()
                                .unwrap();
                            assert_eq!(err, StreamError::ClaimBelowMinimum, "{ctx}");
                        } else if avail > 0 {
                            let paid = core.mock_all_auths().withdraw_max(&id);
                            assert_eq!(paid, avail, "{ctx}: withdraw_max mismatch");
                        }
                    }
                }
            }
            5 => {
                // 5. top_up
                if !stream_ids.is_empty() {
                    let id = stream_ids[rng.below(stream_ids.len() as u64) as usize];
                    let stream = core.get_stream(&id);
                    if stream.status == StreamStatus::Active {
                        let add = 1 + rng.below(100_000) as i128;
                        core.mock_all_auths().top_up(&id, &add);
                    }
                }
            }
            6 => {
                // 6. cancel_stream (by sender or recipient if cancelable)
                if !stream_ids.is_empty() {
                    let id = stream_ids[rng.below(stream_ids.len() as u64) as usize];
                    let stream = core.get_stream(&id);
                    if stream.status == StreamStatus::Active {
                        let by_recipient = rng.below(2) == 0;
                        if by_recipient && stream.cancelable {
                            core.mock_all_auths().cancel_stream(&stream.recipient, &id);
                        } else if !by_recipient {
                            core.mock_all_auths().cancel_stream(&stream.sender, &id);
                        }
                    }
                }
            }
            7 => {
                // 7. withdraw_treasury
                let ti = rng.below(2) as usize;
                let status = core.treasury_status(&tokens[ti]);
                if status.collectible > 0 {
                    let amount = 1 + rng.below(status.collectible as u64) as i128;
                    admin.mock_all_auths().withdraw_treasury(
                        &governor,
                        &tokens[ti],
                        &vault,
                        &amount,
                    );
                }
            }
            _ => {
                // fee bps reconfiguration
                let fee_bps = rng.below(streampay_contract::MAX_FEE_BPS as u64 + 1) as u32;
                admin.mock_all_auths().set_fee_bps(&governor, &fee_bps);
            }
        }

        // --- Value Conservation Checks after every single mutation ---
        // 1. Per-stream invariant: deposit == withdrawn + available + refundable
        for &id in &stream_ids {
            let stream = core.get_stream(&id);
            if stream.status == StreamStatus::Active {
                let avail = core.available(&id);
                assert!(avail >= 0, "{ctx}: stream {id} available negative");
                assert!(
                    stream.withdrawn + avail <= stream.deposit,
                    "{ctx}: stream {id} payout exceeds deposit"
                );
                let refundable = stream.deposit - (stream.withdrawn + avail);
                assert!(refundable >= 0, "{ctx}: stream {id} refundable negative");
                assert_eq!(
                    stream.deposit,
                    stream.withdrawn + avail + refundable,
                    "{ctx}: stream {id} conservation invariant failed"
                );
            }
        }

        // 2. Contract-wide balance cross-check:
        // token_balance(contract) == sum(active_stream_escrows) + treasury_fees_retained
        for (ti, token) in tokens.iter().enumerate() {
            let status = core.treasury_status(token);
            let retained = status.charged_total - status.withdrawn_total;
            assert_eq!(
                status.collectible, retained,
                "{ctx}: treasury collectible mismatch for token {ti}"
            );

            let mut active_escrows: i128 = 0;
            for &id in &stream_ids {
                let stream = core.get_stream(&id);
                if stream.status == StreamStatus::Active && stream.token == *token {
                    active_escrows += stream.deposit - stream.withdrawn;
                }
            }

            let contract_balance = TokenClient::new(&env, token).balance(&contract_id);
            assert_eq!(
                contract_balance,
                active_escrows + retained,
                "{ctx}: contract balance conservation failed for token {ti}"
            );
        }
    }
}
