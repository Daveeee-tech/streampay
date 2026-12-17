//! Oracle administration: config, publishers, staleness, oracle-time accrual (moved from core `test.rs`, #441).
#![cfg(test)]

use soroban_sdk::testutils::Address as _;

use crate::fixture::{Fixture, DEPOSIT};
use streampay_types::StreamError;

const DAY: u64 = 24 * 60 * 60;

#[test]
fn oracle_basic_flow_and_staleness_fallback() {
    let f = Fixture::setup();
    let mut publishers = soroban_sdk::Vec::new(&f.env);
    let p1 = soroban_sdk::Address::generate(&f.env);
    let p2 = soroban_sdk::Address::generate(&f.env);
    publishers.push_back(p1.clone());
    publishers.push_back(p2.clone());

    let max_stale = 3600; // 1 hour
    f.admin.mock_all_auths().set_oracle_config(
        &f.governor,
        &publishers,
        &2, // 2-of-2
        &max_stale,
    );

    let now = f.env.ledger().timestamp();
    let id = f.create_stream_with_oracle(DEPOSIT, 0, 10 * DAY, false, true);

    // Initial resolution with no reports -> fallback to ledger time
    let res = f.core.mock_all_auths().resolve_time(&id, &true);
    assert_eq!(res.timestamp, now);
    assert!(!res.is_oracle);

    // Publishers submit fresh timestamps
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&p1, &(now + 100));
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&p2, &(now + 120));

    // Now quorum of 2 is met -> resolved timestamp is median (120)
    let res = f.core.mock_all_auths().resolve_time(&id, &true);
    assert_eq!(res.timestamp, now + 120);
    assert!(res.is_oracle);

    // Advance ledger time beyond max_stale
    f.advance_time(max_stale + 10);
    let new_ledger_time = f.env.ledger().timestamp();

    // Now reports are stale -> fallback to new ledger time!
    let res2 = f.core.mock_all_auths().resolve_time(&id, &true);
    assert_eq!(res2.timestamp, new_ledger_time);
    assert!(!res2.is_oracle);

    // Recipient can still withdraw smoothly using fallback ledger time
    let avail = f.core.mock_all_auths().available(&id);
    assert!(avail > 0);
    f.core.mock_all_auths().withdraw(&id, &avail);
}

#[test]
fn oracle_publisher_rotation() {
    let f = Fixture::setup();
    let mut pub_v1 = soroban_sdk::Vec::new(&f.env);
    let p1 = soroban_sdk::Address::generate(&f.env);
    pub_v1.push_back(p1.clone());

    f.admin
        .mock_all_auths()
        .set_oracle_config(&f.governor, &pub_v1, &1, &3600);

    let now = f.env.ledger().timestamp();
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&p1, &(now + 50));

    // Rotate publishers to set v2 (p2, p3 with threshold 2)
    let mut pub_v2 = soroban_sdk::Vec::new(&f.env);
    let p2 = soroban_sdk::Address::generate(&f.env);
    let p3 = soroban_sdk::Address::generate(&f.env);
    pub_v2.push_back(p2.clone());
    pub_v2.push_back(p3.clone());

    f.admin
        .mock_all_auths()
        .set_oracle_config(&f.governor, &pub_v2, &2, &3600);

    // Old publisher p1 can no longer submit
    let err = f
        .admin
        .mock_all_auths()
        .try_submit_oracle_time(&p1, &(now + 60))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, StreamError::NotOraclePublisher);

    // New publishers submit
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&p2, &(now + 200));
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&p3, &(now + 210));

    let cfg = f.core.mock_all_auths().oracle_config().unwrap();
    assert_eq!(cfg.publishers.len(), 2);
    assert_eq!(cfg.threshold, 2);
}

#[test]
fn oracle_manipulation_attempt_by_single_rogue_publisher_under_2_of_3() {
    let f = Fixture::setup();
    let mut publishers = soroban_sdk::Vec::new(&f.env);
    let honest1 = soroban_sdk::Address::generate(&f.env);
    let honest2 = soroban_sdk::Address::generate(&f.env);
    let rogue = soroban_sdk::Address::generate(&f.env);
    publishers.push_back(honest1.clone());
    publishers.push_back(honest2.clone());
    publishers.push_back(rogue.clone());

    let max_stale = 3600;
    f.admin.mock_all_auths().set_oracle_config(
        &f.governor,
        &publishers,
        &2, // 2-of-3 threshold
        &max_stale,
    );

    let now = f.env.ledger().timestamp();
    let id = f.create_stream_with_oracle(DEPOSIT, 0, 10 * DAY, false, true);

    // 1. Rogue publisher submits first, attempting to report a fraudulent high timestamp
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&rogue, &(now + max_stale));

    // Under 2-of-3, rogue's lone submission does NOT reach threshold (1 < 2)
    // Resolution must safely fallback to ledger time
    let res1 = f.core.mock_all_auths().resolve_time(&id, &true);
    assert_eq!(res1.timestamp, now);
    assert!(!res1.is_oracle);

    // 2. Honest publisher 1 reports accurate reference time (e.g. now + 10)
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&honest1, &(now + 10));

    // 3. Honest publisher 2 reports accurate reference time (now + 12)
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&honest2, &(now + 12));

    // Now all 3 reported:
    // Sorted times: [now + 10, now + 12, now + 3600]
    // Median (index 3/2 = 1) is now + 12! The rogue outlier is completely eliminated by the quorum median!
    let res2 = f.core.mock_all_auths().resolve_time(&id, &true);
    assert!(res2.is_oracle);
    assert_eq!(res2.timestamp, now + 12);
}

#[test]
fn oracle_config_change_under_active_stream() {
    // Tests that threshold and publisher changes mid-stream cannot brick existing streams.
    // If quorum is altered or disrupted, the stream gracefully falls back to ledger time.
    let f = Fixture::setup();
    let mut pub_v1 = soroban_sdk::Vec::new(&f.env);
    let p1 = soroban_sdk::Address::generate(&f.env);
    pub_v1.push_back(p1.clone());

    f.admin
        .mock_all_auths()
        .set_oracle_config(&f.governor, &pub_v1, &1, &3600);

    let now = f.env.ledger().timestamp();
    let id = f.create_stream_with_oracle(DEPOSIT, 0, 10 * DAY, false, true);

    f.admin
        .mock_all_auths()
        .submit_oracle_time(&p1, &(now + 200));

    // Stream resolves to oracle clock
    let res1 = f.core.mock_all_auths().resolve_time(&id, &true);
    assert!(res1.is_oracle);
    assert_eq!(res1.timestamp, now + 200);

    // Governor updates config: raises threshold to 2-of-2 without adding p2 yet
    let p2 = soroban_sdk::Address::generate(&f.env);
    let mut pub_v2 = soroban_sdk::Vec::new(&f.env);
    pub_v2.push_back(p1.clone());
    pub_v2.push_back(p2.clone());
    f.admin
        .mock_all_auths()
        .set_oracle_config(&f.governor, &pub_v2, &2, &3600);

    // Only p1 has reported; threshold is now 2. Quorum is unmet.
    // Stream does NOT fail or brick: it seamlessly falls back to ledger time!
    let res2 = f.core.mock_all_auths().resolve_time(&id, &true);
    assert!(!res2.is_oracle);
    assert_eq!(res2.timestamp, now);

    // Withdrawal and settlement continue uninterrupted under fallback
    let avail = f.core.mock_all_auths().available(&id);
    assert!(avail >= 0);

    // Once p2 reports, quorum is restored and oracle resolution resumes
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&p2, &(now + 210));
    let res3 = f.core.mock_all_auths().resolve_time(&id, &true);
    assert!(res3.is_oracle);
    assert_eq!(res3.timestamp, now + 210); // median of [now+200, now+210]
}

#[test]
fn oracle_mode_accrual_property_bounded_by_staleness() {
    // Property test:
    // Accrual under oracle mode never exceeds ledger-mode accrual by more than
    // (max_stale_seconds * rate), where rate = deposit / duration.
    let f = Fixture::setup();
    let mut publishers = soroban_sdk::Vec::new(&f.env);
    let p1 = soroban_sdk::Address::generate(&f.env);
    let p2 = soroban_sdk::Address::generate(&f.env);
    publishers.push_back(p1.clone());
    publishers.push_back(p2.clone());

    let max_stale = 1800; // 30 minutes
    f.admin
        .mock_all_auths()
        .set_oracle_config(&f.governor, &publishers, &2, &max_stale);

    let duration = 10 * DAY;
    let id_ledger = f.create_stream_with_oracle(DEPOSIT, 0, duration, false, false);
    let id_oracle = f.create_stream_with_oracle(DEPOSIT, 0, duration, false, true);

    // Advance time in steps and verify property
    for step in [100, 500, 1000, 2000, 5000, 50000] {
        f.advance_time(step);
        let current_ledger = f.env.ledger().timestamp();

        // Feed can report any timestamp bounded by [current_ledger - max_stale, current_ledger + max_stale]
        // Test an aggressive time: current_ledger + max_stale
        let reported = current_ledger + max_stale;
        f.admin.mock_all_auths().submit_oracle_time(&p1, &reported);
        f.admin.mock_all_auths().submit_oracle_time(&p2, &reported);

        let ledger_avail = f.core.mock_all_auths().available(&id_ledger);
        let oracle_avail = f.core.mock_all_auths().available(&id_oracle);

        // Maximum allowed difference is bounded by (max_stale + 1) * deposit / duration + 1
        let max_accrual_diff =
            ((DEPOSIT as u128) * ((max_stale + 1) as u128) / (duration as u128) + 1) as i128;

        assert!(
            oracle_avail >= ledger_avail,
            "oracle accrual should be >= ledger accrual when clock is ahead"
        );
        let diff = oracle_avail - ledger_avail;
        assert!(
            diff <= max_accrual_diff,
            "oracle accrual diff {diff} exceeded maximum staleness bound {max_accrual_diff}"
        );
    }
}

#[test]
fn pause_and_resume_follow_the_oracle_clock_on_an_oracle_time_stream() {
    let f = Fixture::setup_quiet();
    let publisher = soroban_sdk::Address::generate(&f.env);
    let mut publishers = soroban_sdk::Vec::new(&f.env);
    publishers.push_back(publisher.clone());
    // Wide staleness window: every report below stays fresh, and the
    // future-timestamp guard admits an oracle clock days ahead of the ledger.
    let max_stale = 30 * DAY;
    f.admin
        .mock_all_auths()
        .set_oracle_config(&f.governor, &publishers, &1, &max_stale);

    let t0 = f.env.ledger().timestamp();
    let id = f.create_stream_with_oracle(DEPOSIT, 0, 10 * DAY, false, true);

    // The oracle clock runs two days ahead of the ledger; accrual follows it.
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&publisher, &(t0 + 2 * DAY));
    assert!(f.core.mock_all_auths().resolve_time(&id, &true).is_oracle);
    assert_eq!(f.core.available(&id), DEPOSIT / 5);

    // The freeze point is the oracle time, not the (earlier) ledger time.
    f.core.mock_all_auths().pause_stream(&f.sender, &id);
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&publisher, &(t0 + 5 * DAY));
    assert_eq!(
        f.core.available(&id),
        DEPOSIT / 5,
        "accrual must freeze while the oracle clock keeps moving"
    );

    // Resume shifts the window by the paused length measured on the oracle
    // clock (three days), while the ledger has not moved at all.
    assert_eq!(f.env.ledger().timestamp(), t0);
    f.core.mock_all_auths().resume_stream(&f.sender, &id);
    let s = f.core.get_stream(&id);
    assert_eq!(s.start_time, t0 + 3 * DAY);
    assert_eq!(s.end_time, t0 + 13 * DAY);
    assert_eq!(f.core.available(&id), DEPOSIT / 5);

    // Accrual continues from the frozen amount at the original rate.
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&publisher, &(t0 + 6 * DAY));
    assert_eq!(f.core.available(&id), 3 * DEPOSIT / 10);
}
