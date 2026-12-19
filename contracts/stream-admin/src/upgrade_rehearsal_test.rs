//! Paired core + admin upgrade rehearsal, version-skew matrix and pre-flight
//! pairing check (issue #835).
//!
//! Runs entirely on the local Soroban test host: no network, no funded key.
//! The happy path upgrades the core Wasm in place to the freshly built
//! `streampay_contract.wasm` (the only contract with an in-place upgrade path;
//! the admin contract has no self-upgrade entrypoint by design), migrates the
//! storage under governance and unfreezes, asserting exact fund and accrual
//! continuity at every step.
//!
//! `scripts/paired_upgrade_rehearsal.sh` builds both Wasm artifacts and runs
//! these tests with `UPGRADE_REHEARSAL_REQUIRE_WASM=1`.

extern crate std;

use std::format;
use std::string::String;

use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{Address, Env, Vec};
use streampay_contract::test_client::StreamingPaymentsClient as CoreClient;
use streampay_contract::{
    StreamingPayments, INITIAL_SCHEMA_VERSION, MIN_UPGRADE_DELAY_SECONDS, TARGET_SCHEMA_VERSION,
};
use streampay_types::{StreamError, StreamStatus};

use crate::fixture::{Fixture, DEPOSIT};
use crate::governance::GovernanceAction;
use crate::test_client::StreamAdminClient;
use crate::StreamAdmin;

const DAY: u64 = 24 * 60 * 60;

fn wasm_path(env_key: &str, default_rel: &str) -> String {
    match std::env::var(env_key) {
        Ok(p) if !p.is_empty() => p,
        _ => format!("{}/{}", env!("CARGO_MANIFEST_DIR"), default_rel),
    }
}

fn load_wasm(env_key: &str, default_rel: &str) -> Option<std::vec::Vec<u8>> {
    let path = wasm_path(env_key, default_rel);
    match std::fs::read(&path) {
        Ok(bytes) if !bytes.is_empty() => Some(bytes),
        other => {
            if std::env::var("UPGRADE_REHEARSAL_REQUIRE_WASM")
                .ok()
                .as_deref()
                == Some("1")
            {
                panic!("paired upgrade rehearsal requires {env_key} at {path}: {other:?}");
            }
            std::println!(
                "SKIP paired upgrade rehearsal: no Wasm at {path}. Build it or run scripts/paired_upgrade_rehearsal.sh."
            );
            None
        }
    }
}

fn core_wasm() -> Option<std::vec::Vec<u8>> {
    load_wasm(
        "UPGRADE_REHEARSAL_CORE_WASM",
        "../../target/wasm32v1-none/release/streampay_contract.wasm",
    )
}

fn admin_wasm() -> Option<std::vec::Vec<u8>> {
    load_wasm(
        "UPGRADE_REHEARSAL_ADMIN_WASM",
        "../../target/wasm32v1-none/release/stream_admin.wasm",
    )
}

fn addrs(env: &Env, set: &[Address]) -> Vec<Address> {
    let mut v = Vec::new(env);
    for a in set {
        v.push_back(a.clone());
    }
    v
}

fn contract_escrow(f: &Fixture) -> i128 {
    soroban_sdk::token::Client::new(&f.env, &f.token).balance(&f.core_id)
}

fn sender_balance(f: &Fixture) -> i128 {
    soroban_sdk::token::Client::new(&f.env, &f.token).balance(&f.sender)
}

fn recipient_balance(f: &Fixture) -> i128 {
    soroban_sdk::token::Client::new(&f.env, &f.token).balance(&f.recipient)
}

/// Exact floor accrual for the single-window test streams (small deposits, so
/// the u128 product cannot overflow).
fn expected_accrued(deposit: i128, duration: u64, elapsed: u64) -> i128 {
    if elapsed == 0 || deposit <= 0 || duration == 0 {
        return 0;
    }
    let elapsed = elapsed.min(duration);
    ((deposit as u128) * (elapsed as u128) / (duration as u128)) as i128
}

fn bootstrap_governance(f: &Fixture) -> (Address, Address) {
    let a = Address::generate(&f.env);
    let b = Address::generate(&f.env);
    f.admin.mock_all_auths().governance_bootstrap(
        &f.governor,
        &addrs(&f.env, &[a.clone(), b.clone()]),
        &DAY,
    );
    (a, b)
}

fn propose_mature(
    f: &Fixture,
    proposer: &Address,
    signer_a: &Address,
    signer_b: &Address,
    action: GovernanceAction,
) -> u64 {
    let id = f
        .admin
        .mock_all_auths()
        .governance_propose(proposer, &action);
    f.admin.mock_all_auths().governance_sign(signer_a, &id);
    f.admin.mock_all_auths().governance_sign(signer_b, &id);
    f.env.ledger().with_mut(|li| li.timestamp += DAY + 1);
    id
}

fn execute_proposal(f: &Fixture, id: u64) {
    let executor = Address::generate(&f.env);
    f.admin.mock_all_auths().governance_execute(&executor, &id);
}

fn through_timelock(
    f: &Fixture,
    proposer: &Address,
    signer_a: &Address,
    signer_b: &Address,
    action: GovernanceAction,
) -> u64 {
    let id = propose_mature(f, proposer, signer_a, signer_b, action);
    execute_proposal(f, id);
    id
}

/// Pre-flight pairing check an operator runs before unfreezing.
///
/// Reads the immutable views the two contracts expose and names the first
/// mismatch. It does not move funds and needs no signing key.
fn pairing_check(
    env: &Env,
    core_id: &Address,
    admin_id: &Address,
    token: &Address,
) -> Result<(), String> {
    let core = CoreClient::new(env, core_id);
    let expected_governor = core.treasury_status(token).governor;

    let admin_core = match env.try_invoke_contract::<Address, soroban_sdk::InvokeError>(
        admin_id,
        &soroban_sdk::Symbol::new(env, "core_contract"),
        Vec::new(env),
    ) {
        Ok(Ok(c)) => c,
        _ => {
            return Err(format!(
            "admin contract {admin_id:?} does not expose core_contract(): it is not a stream-admin"
        ))
        }
    };
    let admin_governor = match env.try_invoke_contract::<Address, soroban_sdk::InvokeError>(
        admin_id,
        &soroban_sdk::Symbol::new(env, "governor"),
        Vec::new(env),
    ) {
        Ok(Ok(g)) => g,
        _ => {
            return Err(format!(
                "admin contract {admin_id:?} does not expose governor(): it is not a stream-admin"
            ))
        }
    };
    if admin_core != *core_id {
        return Err(format!(
            "admin/{admin_id:?} is paired to core {admin_core:?}, not core {core_id:?} (admin wired to wrong core)"
        ));
    }
    if admin_governor != expected_governor {
        return Err(format!(
            "admin/{admin_id:?} names governor {admin_governor:?}, core names {expected_governor:?} (governor mismatch)"
        ));
    }
    Ok(())
}

fn new_core(env: &Env, governor: &Address) -> (Address, CoreClient<'static>) {
    let id = env.register(StreamingPayments, (governor.clone(),));
    let client = CoreClient::new(env, &id);
    (id, client)
}

fn new_admin(
    env: &Env,
    core_id: &Address,
    governor: &Address,
) -> (Address, StreamAdminClient<'static>) {
    let id = env.register(StreamAdmin, (core_id.clone(), governor.clone()));
    let client = StreamAdminClient::new(env, &id);
    (id, client)
}

#[test]
fn upgrade_rehearsal_happy_path_preserves_funds_and_accrual() {
    let Some(core_bytes) = core_wasm() else {
        return;
    };
    let Some(admin_bytes) = admin_wasm() else {
        return;
    };
    let f = Fixture::setup_quiet();
    let env = &f.env;
    // Both release artifacts must be loadable Wasm; the admin artifact is not
    // installed in place because the admin contract has no self-upgrade path.
    let _admin_hash = env.deployer().upload_contract_wasm(admin_bytes.as_slice());
    let core_hash = env.deployer().upload_contract_wasm(core_bytes.as_slice());

    // Deploy pair + wire is done by the fixture; assert the starting pair.
    assert_eq!(f.admin.core_contract(), f.core_id);
    assert!(!f.core.is_frozen());
    assert_eq!(f.core.schema_version(), INITIAL_SCHEMA_VERSION);

    // Create a mid-accrual stream, settle part of it, and record exact state.
    let duration = 100 * DAY;
    let stream_id = f.create_stream(DEPOSIT, 0, duration, true);
    let start = f.core.get_stream(&stream_id).start_time;
    f.advance_time(3 * DAY);
    let first_withdraw = streampay_contract::MIN_CLAIM_AMOUNT * 3;
    f.core
        .mock_all_auths()
        .withdraw(&stream_id, &first_withdraw);
    let before = f.core.get_stream(&stream_id);
    let escrow_pre = contract_escrow(&f);
    let recipient_pre = recipient_balance(&f);
    let sender_pre = sender_balance(&f);
    assert_eq!(escrow_pre, DEPOSIT - first_withdraw);
    assert_eq!(
        before.withdrawn + f.core.available(&stream_id),
        expected_accrued(DEPOSIT, duration, f.ledger_time() - start)
    );

    // Bootstrap the two-key timelock, then freeze (freezing stays immediate).
    let (signer_a, signer_b) = bootstrap_governance(&f);
    // Pending rate proposal created before the freeze must survive the upgrade.
    f.admin
        .mock_all_auths()
        .propose_rate_change(&f.sender, &stream_id, &500i128);
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    assert!(f.core.is_frozen());

    // While frozen, every value-moving path is blocked before any state change.
    let escrow_frozen = contract_escrow(&f);
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_withdraw(&stream_id, &1)
            .unwrap_err()
            .unwrap(),
        StreamError::ContractFrozen
    );
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_withdraw_max(&stream_id)
            .unwrap_err()
            .unwrap(),
        StreamError::ContractFrozen
    );
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_create_stream(
                &f.sender,
                &f.recipient,
                &f.token,
                &DEPOSIT,
                &(f.ledger_time() + DAY),
                &(f.ledger_time() + 10 * DAY),
                &false
            )
            .unwrap_err()
            .unwrap(),
        StreamError::ContractFrozen
    );
    assert_eq!(contract_escrow(&f), escrow_frozen);

    // A governance proposal created before the upgrade stays executable across it.
    let unfreeze_id = propose_mature(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::SetFrozen(false),
    );
    assert!(!f.admin.governance_proposal(&unfreeze_id).unwrap().executed);

    // Upgrade the core through the governance timelock (the admin contract has
    // no self-upgrade entrypoint; the same admin stays paired and wired).
    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::ProposeUpgrade(core_hash.clone(), MIN_UPGRADE_DELAY_SECONDS),
    );
    assert_eq!(
        f.core
            .pending_upgrade()
            .expect("upgrade pending")
            .new_wasm_hash,
        core_hash
    );
    f.advance_time(MIN_UPGRADE_DELAY_SECONDS + 1);

    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::ExecuteUpgrade,
    );
    assert_eq!(f.core.pending_upgrade(), None);
    assert!(f.core.is_frozen(), "upgrade keeps the freeze in place");
    assert!(!f.admin.governance_proposal(&unfreeze_id).unwrap().executed);

    // After the core Wasm swap, the old admin still reads and drives the core.
    assert_eq!(f.admin.core_contract(), f.core_id);
    assert!(f.core.is_frozen());
    assert_eq!(f.core.get_stream(&stream_id), before);
    assert_eq!(contract_escrow(&f), escrow_pre);
    assert!(f.admin.pending_rate_change(&stream_id).is_some());

    // Migrate storage under the freeze, then execute the pre-upgrade unfreeze
    // proposal. Both go through the timelock because governance is bootstrapped.
    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::MigrateStorage(0, 50),
    );
    let progress = f.core.migration_progress();
    assert_eq!(progress.current_version, TARGET_SCHEMA_VERSION);
    assert!(progress.is_complete);
    assert_eq!(f.core.get_stream(&stream_id), before);

    execute_proposal(&f, unfreeze_id);
    assert!(!f.core.is_frozen());
    assert_eq!(contract_escrow(&f), escrow_pre);
    assert_eq!(recipient_balance(&f), recipient_pre);
    assert_eq!(sender_balance(&f), sender_pre);

    // Settle again after unfreeze: the amount is the exact floor accrual since
    // start minus what was already withdrawn, and balances move by exactly it.
    let after_unfreeze = f.core.get_stream(&stream_id);
    assert_eq!(after_unfreeze.deposit, before.deposit);
    assert_eq!(after_unfreeze.withdrawn, before.withdrawn);
    assert_eq!(after_unfreeze.start_time, before.start_time);
    assert_eq!(after_unfreeze.end_time, before.end_time);
    let expected_now = expected_accrued(
        before.deposit,
        duration,
        f.ledger_time().saturating_sub(start),
    );
    let claimable_after = f.core.available(&stream_id);
    assert_eq!(after_unfreeze.withdrawn + claimable_after, expected_now);
    let paid = f.core.mock_all_auths().withdraw_max(&stream_id);
    assert_eq!(paid, claimable_after);
    assert_eq!(recipient_balance(&f) - recipient_pre, paid);
    assert_eq!(escrow_pre - contract_escrow(&f), paid);
    assert_eq!(f.core.get_stream(&stream_id).withdrawn, expected_now);

    // The pending rate proposal accepted after the upgrade is still valid.
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_rate_change(&f.recipient, &stream_id);
    assert_eq!(f.core.rate_segments(&stream_id).len(), 2);

    // A new stream works after unfreeze, and the stream's full value settles.
    let new_id = f.create_stream(DEPOSIT / 10, 0, 10 * DAY, true);
    f.advance_time(duration + 10 * DAY);
    let _ = f.core.mock_all_auths().withdraw_max(&stream_id);
    let _ = f.core.mock_all_auths().withdraw_max(&new_id);
    assert_eq!(contract_escrow(&f), 0, "all escrow settled exactly");
}

#[test]
fn upgrade_rehearsal_preflight_names_each_pairing_mismatch() {
    let f = Fixture::setup_quiet();
    let other_core_governor = Address::generate(&f.env);
    let other_core = f
        .env
        .register(StreamingPayments, (other_core_governor.clone(),));

    // Correct pair passes.
    assert_eq!(
        pairing_check(&f.env, &f.core_id, &f.admin_id, &f.token),
        Ok(())
    );
    std::println!("PASS pairing: core <-> admin constructed for that core and governor");

    // Admin constructed for another core: wrong core.
    let wrong_core_admin = f
        .env
        .register(StreamAdmin, (other_core.clone(), f.governor.clone()));
    let err = pairing_check(&f.env, &f.core_id, &wrong_core_admin, &f.token).unwrap_err();
    assert!(err.contains("admin wired to wrong core"), "{err}");
    std::println!("FAIL pairing (expected): {err}");

    // Admin constructed for this core but another governor.
    let wrong_gov_admin = f
        .env
        .register(StreamAdmin, (f.core_id.clone(), other_core_governor));
    let err = pairing_check(&f.env, &f.core_id, &wrong_gov_admin, &f.token).unwrap_err();
    assert!(err.contains("governor mismatch"), "{err}");
    std::println!("FAIL pairing (expected): {err}");

    // Non-admin address: the views do not resolve.
    let err = pairing_check(&f.env, &f.core_id, &f.token, &f.token).unwrap_err();
    assert!(err.contains("not a stream-admin"), "{err}");
    std::println!("FAIL pairing (expected): {err}");
}

#[test]
fn upgrade_rehearsal_skew_and_wiring_mismatches_fail_before_value_moves() {
    let f = Fixture::setup_quiet();
    let stream_id = f.create_stream(DEPOSIT / 2, 0, 30 * DAY, true);
    f.advance_time(2 * DAY);
    let before_stream = f.core.get_stream(&stream_id);
    let escrow = contract_escrow(&f);
    let recipient = recipient_balance(&f);
    let sender = sender_balance(&f);
    let assert_untouched = |f: &Fixture| {
        assert_eq!(f.core.get_stream(&stream_id), before_stream);
        assert_eq!(contract_escrow(f), escrow);
        assert_eq!(recipient_balance(f), recipient);
        assert_eq!(sender_balance(f), sender);
    };

    // 1. old core + new admin / re-wire attempt: the one-shot wiring refuses.
    let (same_core_new_admin, _) = new_admin(&f.env, &f.core_id, &f.governor);
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_set_admin_contract(&f.governor, &same_core_new_admin)
            .unwrap_err()
            .unwrap(),
        StreamError::GovernanceAlreadyInitialized
    );
    assert_untouched(&f);
    // Re-wiring the same admin is refused too; trust is not silently repointed.
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_set_admin_contract(&f.governor, &f.admin_id)
            .unwrap_err()
            .unwrap(),
        StreamError::GovernanceAlreadyInitialized
    );
    assert_untouched(&f);

    // 2. unwired admin: a real admin contract for this core that was never wired
    // cannot apply actions; core refuses it with NotAuthorized before a write.
    let (_unwired_admin, unwired_client) = new_admin(&f.env, &f.core_id, &f.governor);
    assert_eq!(
        unwired_client
            .mock_all_auths()
            .try_set_frozen(&f.governor, &true)
            .unwrap_err()
            .unwrap(),
        StreamError::NotAuthorized
    );
    assert!(!f.core.is_frozen());
    assert_untouched(&f);

    // 3. admin wired to wrong core: core refuses the mismatched pair at wiring.
    let (other_core, other_core_client) = new_core(&f.env, &f.governor);
    let (wrong_core_admin, wrong_core_client) = new_admin(&f.env, &other_core, &f.governor);
    assert_eq!(
        other_core_client
            .mock_all_auths()
            .try_set_admin_contract(&f.governor, &f.admin_id)
            .unwrap_err()
            .unwrap(),
        StreamError::NotAuthorized
    );
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_set_admin_contract(&f.governor, &wrong_core_admin)
            .unwrap_err()
            .unwrap(),
        StreamError::GovernanceAlreadyInitialized
    );
    // Positive control: the matching pair wires cleanly, and only then works.
    other_core_client
        .mock_all_auths()
        .set_admin_contract(&f.governor, &wrong_core_admin);
    wrong_core_client
        .mock_all_auths()
        .set_frozen(&f.governor, &true);
    assert!(other_core_client.is_frozen());
    assert!(!f.core.is_frozen());
    wrong_core_client
        .mock_all_auths()
        .set_frozen(&f.governor, &false);
    assert_untouched(&f);

    // 4. core wired to wrong admin: core's admin_apply accepts only its wired id.
    let local_stranger = Address::generate(&f.env);
    assert_eq!(
        f.core
            .mock_all_auths()
            .try_admin_apply(
                &local_stranger,
                &f.governor,
                &streampay_types::AdminAction::SetFrozen(true)
            )
            .unwrap_err()
            .unwrap(),
        StreamError::NotAuthorized
    );
    assert!(!f.core.is_frozen());
    assert_untouched(&f);
    // A valid admin contract that targets a different core cannot touch this one.
    let _ = wrong_core_client
        .mock_all_auths()
        .try_set_frozen(&f.governor, &true);
    assert!(!f.core.is_frozen());
    wrong_core_client
        .mock_all_auths()
        .set_frozen(&f.governor, &false);
    assert_untouched(&f);

    // 5. non-admin address cannot be wired.
    let (bare_core, bare_core_client) = new_core(&f.env, &f.governor);
    assert_eq!(
        bare_core_client
            .mock_all_auths()
            .try_set_admin_contract(&f.governor, &f.token)
            .unwrap_err()
            .unwrap(),
        StreamError::NotAuthorized
    );
    let _ = bare_core;

    // 6. admin wired to wrong governor is refused at wiring.
    let other_governor = Address::generate(&f.env);
    let (wrong_gov_core, wrong_gov_core_client) = new_core(&f.env, &f.governor);
    let (wrong_gov_admin, _) = new_admin(&f.env, &wrong_gov_core, &other_governor);
    assert_eq!(
        wrong_gov_core_client
            .mock_all_auths()
            .try_set_admin_contract(&f.governor, &wrong_gov_admin)
            .unwrap_err()
            .unwrap(),
        StreamError::NotAuthorized
    );
    assert_untouched(&f);

    // 7. new core + old admin: after upgrading the core Wasm in place the old
    // admin stays wired and no value moved; this is the supported pair.
    let Some(core_bytes) = core_wasm() else {
        return;
    };
    let (signer_a, signer_b) = bootstrap_governance(&f);
    let core_hash = f.env.deployer().upload_contract_wasm(core_bytes.as_slice());
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::ProposeUpgrade(core_hash, MIN_UPGRADE_DELAY_SECONDS),
    );
    f.advance_time(MIN_UPGRADE_DELAY_SECONDS + 1);
    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::ExecuteUpgrade,
    );
    assert_eq!(f.admin.core_contract(), f.core_id);
    assert!(f.core.is_frozen());
    assert_eq!(contract_escrow(&f), escrow);
    assert_eq!(f.core.get_stream(&stream_id), before_stream);
    assert_eq!(f.core.get_stream(&stream_id).status, StreamStatus::Active);
}

#[test]
fn upgrade_rehearsal_interrupted_upgrade_and_restart_recover_exactly() {
    let Some(core_bytes) = core_wasm() else {
        return;
    };
    let f = Fixture::setup_quiet();
    let duration = 100 * DAY;
    let stream_a = f.create_stream(DEPOSIT / 2, 0, duration, true);
    let stream_b = f.create_stream(DEPOSIT / 4, 0, duration, true);
    f.advance_time(5 * DAY);
    let before_a = f.core.get_stream(&stream_a);
    let before_b = f.core.get_stream(&stream_b);
    let escrow = contract_escrow(&f);
    let core_hash = f.env.deployer().upload_contract_wasm(core_bytes.as_slice());
    let (signer_a, signer_b) = bootstrap_governance(&f);

    // Freeze, propose an upgrade, then "crash" before executing it: the state
    // stays frozen, the proposal is pending, no funds moved.
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::ProposeUpgrade(core_hash.clone(), MIN_UPGRADE_DELAY_SECONDS),
    );
    f.advance_time(MIN_UPGRADE_DELAY_SECONDS + 1);
    assert!(f.core.is_frozen());
    assert!(f.core.pending_upgrade().is_some());
    assert_eq!(contract_escrow(&f), escrow);
    assert_eq!(f.core.get_stream(&stream_a), before_a);
    assert_eq!(f.core.get_stream(&stream_b), before_b);

    // Re-run the pending execution after the crash: recoverable, no re-propose.
    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::ExecuteUpgrade,
    );
    assert_eq!(f.core.pending_upgrade(), None);
    assert!(f.core.is_frozen());
    assert_eq!(f.core.schema_version(), INITIAL_SCHEMA_VERSION);

    // First migration batch succeeds, then the process dies again before the
    // second batch. The contract remains frozen, with a resumable cursor.
    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::MigrateStorage(0, 1),
    );
    let partial = f.core.migration_progress();
    assert_eq!(partial.cursor, 1);
    assert!(!partial.is_complete);
    assert_eq!(partial.current_version, INITIAL_SCHEMA_VERSION);
    assert_eq!(contract_escrow(&f), escrow);
    assert_eq!(f.core.get_stream(&stream_a), before_a);

    // Restart from cursor 0: the migration completes exactly once.
    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::MigrateStorage(0, 50),
    );
    let complete = f.core.migration_progress();
    assert!(complete.is_complete);
    assert_eq!(complete.current_version, TARGET_SCHEMA_VERSION);
    assert_eq!(complete.cursor, 2);

    through_timelock(
        &f,
        &signer_a,
        &signer_a,
        &signer_b,
        GovernanceAction::SetFrozen(false),
    );
    assert!(!f.core.is_frozen());
    assert_eq!(f.core.get_stream(&stream_a), before_a);
    assert_eq!(f.core.get_stream(&stream_b), before_b);
    assert_eq!(contract_escrow(&f), escrow);

    // Settle both exactly after recovery.
    f.advance_time(duration + DAY);
    let paid_a = f.core.mock_all_auths().withdraw_max(&stream_a);
    let paid_b = f.core.mock_all_auths().withdraw_max(&stream_b);
    assert_eq!(
        paid_a + before_a.withdrawn,
        before_a.deposit,
        "stream A paid exactly its deposit"
    );
    assert_eq!(
        paid_b + before_b.withdrawn,
        before_b.deposit,
        "stream B paid exactly its deposit"
    );
    assert_eq!(contract_escrow(&f), 0);
}
