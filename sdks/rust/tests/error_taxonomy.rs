//! Parity: the Rust taxonomy table must match the canonical fixture.
use std::path::PathBuf;

use streampay_sdk::{
    classify_contract_error, synthetic_taxonomy, with_retry, CallError, DecodeError, ErrorCategory,
    StreamError,
};

#[test]
fn taxonomy_matches_canonical_fixture() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../spec/error-taxonomy.json");
    let fixture: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("fixture readable"))
            .expect("fixture is JSON");
    let entries = fixture["contractErrors"]
        .as_array()
        .expect("contractErrors");
    assert_eq!(entries.len(), StreamError::ALL.len());
    for entry in entries {
        let code = entry["code"].as_u64().expect("code") as u32;
        let got = classify_contract_error(code);
        assert_eq!(got.code, Some(code));
        assert_eq!(got.name, entry["name"].as_str().unwrap(), "code {code}");
        assert_eq!(
            got.machine_code,
            entry["machineCode"].as_str().unwrap(),
            "code {code}"
        );
        assert_eq!(
            got.category.as_str(),
            entry["category"].as_str().unwrap(),
            "code {code}"
        );
        assert_eq!(
            got.retryable,
            entry["retryable"].as_bool().unwrap(),
            "code {code}"
        );
        assert_eq!(got.hint, entry["hint"].as_str().unwrap(), "code {code}");
        assert_eq!(
            StreamError::from_code(code).expect("known code").taxonomy(),
            got
        );
    }
    // Synthetic entries are generated from the fixture too (parity).
    let synthetic = fixture["syntheticErrors"]
        .as_array()
        .expect("syntheticErrors");
    for entry in synthetic {
        let code = entry["code"].as_str().unwrap();
        let got = synthetic_taxonomy(code);
        assert_eq!(got.code, None, "{code}");
        assert_eq!(got.name, entry["name"].as_str().unwrap(), "{code}");
        assert_eq!(got.machine_code, code);
        assert_eq!(
            got.category.as_str(),
            entry["category"].as_str().unwrap(),
            "{code}"
        );
        assert_eq!(
            got.retryable,
            entry["retryable"].as_bool().unwrap(),
            "{code}"
        );
        assert_eq!(got.hint, entry["hint"].as_str().unwrap(), "{code}");
    }
    // One timeout rule: request timeout retryable, confirmation timeout not.
    assert!(synthetic_taxonomy("transport.timeout").retryable);
    let confirmation = synthetic_taxonomy("transport.confirmation_timeout");
    assert_eq!(confirmation.category, ErrorCategory::Unknown);
    assert!(!confirmation.retryable);
    // Transfer/hook/NFT failures and retired caps are not network/rate_limit.
    assert_eq!(
        classify_contract_error(26).category,
        ErrorCategory::InsufficientFunds
    );
    for code in [28, 29, 30, 124, 128, 129, 139] {
        assert_eq!(
            classify_contract_error(code).category,
            ErrorCategory::StateConflict,
            "code {code}"
        );
    }
    for (category, exit) in fixture["cliExitCodes"].as_object().unwrap() {
        let parsed = [
            ErrorCategory::Validation,
            ErrorCategory::Auth,
            ErrorCategory::InsufficientFunds,
            ErrorCategory::StateConflict,
            ErrorCategory::RateLimit,
            ErrorCategory::Network,
            ErrorCategory::Unknown,
        ]
        .into_iter()
        .find(|c| c.as_str() == category)
        .expect("known category");
        assert_eq!(parsed.cli_exit_code(), exit.as_i64().unwrap() as i32);
    }
}

#[test]
fn unknown_code_and_retry_semantics() {
    let unknown = classify_contract_error(9999);
    assert_eq!(unknown.category, ErrorCategory::Unknown);
    assert!(!unknown.retryable);

    // No retry on auth/state errors; transport retries with backoff.
    let mut calls = 0;
    let result: Result<(), CallError<String>> = with_retry(
        |_| {
            calls += 1;
            Err(CallError::Decode(DecodeError::Contract(
                StreamError::NotAuthorized,
            )))
        },
        3,
        100,
        1000,
        |_| {},
        || 0.5,
    );
    assert!(result.is_err());
    assert_eq!(calls, 1);

    let mut calls = 0;
    let mut sleeps = Vec::new();
    let result: Result<&str, CallError<String>> = with_retry(
        |attempt| {
            calls += 1;
            if attempt < 3 {
                Err(CallError::Transport("down".to_string()))
            } else {
                Ok("ok")
            }
        },
        3,
        100,
        1000,
        |ms| sleeps.push(ms),
        || 1.0,
    );
    assert_eq!(result, Ok("ok"));
    assert_eq!(calls, 3);
    assert_eq!(sleeps, vec![100, 200]);
}
