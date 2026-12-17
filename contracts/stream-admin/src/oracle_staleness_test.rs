//! Oracle report staleness boundary tests (moved from core, #441).
#![cfg(test)]

use soroban_sdk::{
    testutils::{Address as _, Events as _},
    Address, Event as _, Vec,
};
use streampay_contract::OracleStaleFallback;

use crate::fixture::Fixture;

const MAX_STALE_SECONDS: u64 = 10;

#[test]
fn staleness_boundary_and_fallback_lifecycle() {
    let f = Fixture::setup();
    let publisher = Address::generate(&f.env);
    let mut publishers = Vec::new(&f.env);
    publishers.push_back(publisher.clone());
    f.admin
        .mock_all_auths()
        .set_oracle_config(&f.governor, &publishers, &1, &MAX_STALE_SECONDS);

    let stream_id =
        f.create_stream_with_oracle(streampay_contract::MIN_STREAM_DEPOSIT, 0, 100, false, true);
    let report_ledger_time = f.ledger_time() + 100;
    f.set_ledger_time(report_ledger_time);
    let oracle_time = report_ledger_time + 5;
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&publisher, &oracle_time);

    for age in [MAX_STALE_SECONDS - 1, MAX_STALE_SECONDS] {
        f.set_ledger_time(report_ledger_time + age);
        let resolved = f.core.resolve_time(&stream_id, &true);
        assert_eq!(resolved.timestamp, oracle_time, "report age {age}");
        assert!(resolved.is_oracle, "report age {age}");
        assert_eq!(
            f.env
                .events()
                .all()
                .filter_by_contract(&f.core_id)
                .events()
                .len(),
            0
        );
    }

    let stale_ledger_time = report_ledger_time + MAX_STALE_SECONDS + 1;
    f.set_ledger_time(stale_ledger_time);
    let resolved = f.core.resolve_time(&stream_id, &true);
    assert_eq!(resolved.timestamp, stale_ledger_time);
    assert!(!resolved.is_oracle);
    let fallback_event = OracleStaleFallback {
        stream_id,
        ledger_time: stale_ledger_time,
    };
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.core_id),
        [fallback_event.to_xdr(&f.env, &f.core_id)]
    );

    // Each stale resolution emits one fallback event, including repeated
    // resolutions while the report remains stale.
    let repeated_stale_ledger_time = stale_ledger_time + 1;
    f.set_ledger_time(repeated_stale_ledger_time);
    let resolved = f.core.resolve_time(&stream_id, &true);
    assert_eq!(resolved.timestamp, repeated_stale_ledger_time);
    assert!(!resolved.is_oracle);
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.core_id),
        [OracleStaleFallback {
            stream_id,
            ledger_time: repeated_stale_ledger_time,
        }
        .to_xdr(&f.env, &f.core_id)]
    );

    let fresh_report_ledger_time = f.ledger_time();
    let refreshed_oracle_time = fresh_report_ledger_time - 1;
    f.admin
        .mock_all_auths()
        .submit_oracle_time(&publisher, &refreshed_oracle_time);
    let resolved = f.core.resolve_time(&stream_id, &true);
    assert_eq!(resolved.timestamp, refreshed_oracle_time);
    assert!(resolved.is_oracle);
    assert_eq!(
        f.env
            .events()
            .all()
            .filter_by_contract(&f.core_id)
            .events()
            .len(),
        0
    );

    let stale_again_ledger_time = fresh_report_ledger_time + MAX_STALE_SECONDS + 1;
    f.set_ledger_time(stale_again_ledger_time);
    let resolved = f.core.resolve_time(&stream_id, &true);
    assert_eq!(resolved.timestamp, stale_again_ledger_time);
    assert!(!resolved.is_oracle);
    assert_eq!(
        f.env.events().all().filter_by_contract(&f.core_id),
        [OracleStaleFallback {
            stream_id,
            ledger_time: stale_again_ledger_time,
        }
        .to_xdr(&f.env, &f.core_id)]
    );
}
