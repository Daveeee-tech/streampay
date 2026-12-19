//! Split-aware dual-contract incident drill (#838), run against the real
//! core + admin contracts in the Soroban test env — not a simulation.
//!
//! One command: `bash scripts/drill_split_incident.sh`
//! (which runs `cargo test -p stream-admin incident_drill`).
//!
//! Real geometry being drilled (verified against the contracts, not the
//! runbook's earlier guess): there is a single freeze flag on core, set via
//! `admin.set_frozen(governor, true)` -> `AdminAction::SetFrozen`, and it
//! gates core settlement (`withdraw`/`withdraw_max`/`create_stream`/…) and
//! the admin batch path (`withdraw_many`) alike. Governance itself is not
//! freeze-gated, so governor rotation and proposal cancellation remain
//! available during containment. Admin wiring (`core.set_admin_contract`)
//! is governor-only and one-time: a compromised admin contract cannot be
//! swapped out, which this drill asserts as FINDING-838-ADMIN-WIRING
//! instead of papering over it.
#![cfg(test)]

use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, Vec};
use streampay_types::StreamError;

use crate::fixture::{Fixture, DEPOSIT};

const DAY: u64 = 24 * 60 * 60;

fn batch(f: &Fixture, ids: &[u64]) -> Vec<u64> {
    let mut v = Vec::new(&f.env);
    for id in ids {
        v.push_back(*id);
    }
    v
}

fn total_balances(f: &Fixture) -> i128 {
    f.sender_balance() + f.recipient_balance() + f.contract_balance()
}

#[test]
fn incident_drill_admin_compromise_containment_and_recovery() {
    let f = Fixture::setup();
    let minted = 2 * DEPOSIT;
    let id1 = f.create_stream(DEPOSIT / 2, 0, 10 * DAY, true);
    let id2 = f.create_stream(DEPOSIT / 2, 0, 10 * DAY, true);
    f.advance_time(5 * DAY);

    // Mid-batch settlement lands before containment (partial batch state).
    let settled = f
        .admin
        .mock_all_auths()
        .withdraw_many(&f.recipient, &batch(&f, &[id1]), &false);
    assert_eq!(settled.len(), 1);
    assert!(f.recipient_balance() > 0);
    assert_eq!(total_balances(&f), minted);

    // Wrong role cannot freeze.
    let stranger = Address::generate(&f.env);
    let err = f
        .admin
        .mock_all_auths()
        .try_set_frozen(&stranger, &true)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);

    // Containment: governor freezes via admin; the core flag halts both
    // contracts' settlement paths.
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    assert!(f.core.is_frozen());
    let frozen_recipient = f.recipient_balance();
    let frozen_contract = f.contract_balance();
    let available_at_freeze = f.core.available(&id2);

    f.advance_time(2 * DAY);
    // Accrual is preserved across the freeze (not zeroed).
    assert!(f.core.available(&id2) > available_at_freeze);

    let err = f
        .core
        .mock_all_auths()
        .try_withdraw_max(&id2)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);
    let err = f
        .admin
        .mock_all_auths()
        .try_withdraw_many(&f.recipient, &batch(&f, &[id1, id2]), &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::ContractFrozen);

    // No funds moved during containment.
    assert_eq!(f.recipient_balance(), frozen_recipient);
    assert_eq!(f.contract_balance(), frozen_contract);
    assert_eq!(total_balances(&f), minted);

    // FINDING-838-ADMIN-WIRING: admin replacement is impossible — wiring is
    // one-time. Recovery from a compromised admin contract therefore needs
    // migration/upgrade, not a rewire; assert the real error so a future
    // replacement entrypoint updates this drill deliberately.
    let err = f
        .core
        .mock_all_auths()
        .try_set_admin_contract(&f.governor, &f.admin_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::GovernanceAlreadyInitialized);

    // Recovery: unfreeze and settlement resumes with conservation exact.
    f.admin.mock_all_auths().set_frozen(&f.governor, &false);
    assert!(!f.core.is_frozen());
    let withdrawn = f.core.mock_all_auths().withdraw_max(&id2);
    assert!(withdrawn > 0);
    assert_eq!(total_balances(&f), minted);
}

#[test]
fn incident_drill_governor_compromise_rotation_and_recovery() {
    let f = Fixture::setup();
    let minted = 2 * DEPOSIT;
    let id = f.create_stream(DEPOSIT, 0, 10 * DAY, true);
    f.advance_time(5 * DAY);

    // Attacker (compromised governor) queues a malicious upgrade proposal.
    let wasm_hash = f
        .env
        .deployer()
        .upload_contract_wasm(crate::governance_test::UPGRADE_WASM);
    f.admin.mock_all_auths().propose_upgrade(
        &f.governor,
        &wasm_hash,
        &streampay_contract::MIN_UPGRADE_DELAY_SECONDS,
    );
    assert!(f.core.pending_upgrade().is_some());

    // Containment freeze (still possible with the governor key; the drill
    // assumes detection + a guardian-held copy — wrong-role freeze is
    // covered in the admin-compromise scenario).
    f.admin.mock_all_auths().set_frozen(&f.governor, &true);
    assert!(f.core.is_frozen());
    let frozen_recipient = f.recipient_balance();

    // Governance is not freeze-gated: rotate the governor during containment.
    let new_governor = Address::generate(&f.env);
    f.admin
        .mock_all_auths()
        .nominate_governor(&f.governor, &new_governor);
    f.admin
        .mock_all_auths_allowing_non_root_auth()
        .accept_governor(&new_governor);
    assert_eq!(f.admin.governor(), new_governor);

    // Old governor is powerless now; new governor cancels the attacker's
    // pending proposal and unfreezes.
    let err = f
        .admin
        .mock_all_auths()
        .try_set_frozen(&f.governor, &false)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotGovernor);
    f.admin.mock_all_auths().cancel_upgrade(&new_governor);
    assert!(f.core.pending_upgrade().is_none());
    f.admin.mock_all_auths().set_frozen(&new_governor, &false);
    assert!(!f.core.is_frozen());

    // No funds moved while frozen; settlement resumes, conservation exact.
    assert_eq!(f.recipient_balance(), frozen_recipient);
    let withdrawn = f.core.mock_all_auths().withdraw_max(&id);
    assert!(withdrawn > 0);
    assert_eq!(total_balances(&f), minted);
}
