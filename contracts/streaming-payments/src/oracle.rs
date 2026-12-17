//! Oracle-based external reference clock with staleness bounds and safe fallback.
//!
//! # Threat Model & Trust Model
//! 1. **Opt-in per stream:** Default clock source remains Stellar ledger time (`env.ledger().timestamp()`).
//!    Only streams created with `use_oracle: true` settle against the oracle clock.
//! 2. **Governance Power Statement:** Publishers and threshold parameters are chosen by the contract
//!    governor (`set_oracle_config`). However, oracle reports and threshold changes *cannot brick*
//!    streams: if quorum is lost, publishers rotate, or threshold changes, the stream
//!    seamlessly falls back to native ledger time without freezing or locking funds.
//! 3. **M-of-N Quorum:** The governor configures an authorized set of `publishers: Vec<Address>`
//!    and a required threshold `threshold <= publishers.len()`. A single compromised publisher
//!    under an M-of-N scheme (e.g., 1 rogue publisher under 2-of-3) cannot manipulate the resolved time.
//! 4. **Staleness Bound (`max_stale_seconds`):** Each publisher report carries `reported_time` and
//!    `ledger_time` (the ledger timestamp when the report was submitted on-chain). A report is
//!    valid if and only if `current_ledger_time <= report.ledger_time + max_stale_seconds`.
//!    Reports older than `max_stale_seconds` are discarded.
//! 5. **Future Timestamp Protection:** Reports with `reported_time > current_ledger_time + max_stale_seconds`
//!    are rejected upon submission, preventing futuristic timestamps.
//! 6. **Safe Fallback to Ledger Time:** If fewer than `threshold` valid reports exist within
//!    `max_stale_seconds`, the oracle resolver safely falls back to the current ledger timestamp
//!    `env.ledger().timestamp()` and emits an [`OracleStaleFallback`] event. Streams never freeze.
//! 7. **Checks-Effects-Interactions (CEI):** Oracle time resolution is an effect step executed
//!    strictly *before* any state mutation or token transfers. The accrual math itself
//!    ([`crate::stream::streamed_at`]) remains a pure function of `now: u64`.

pub use streampay_types::{OracleConfig, OracleReport, ResolvedTime};

use soroban_sdk::{Address, Env, Vec};

use crate::events::{OracleConfigUpdated, OracleStaleFallback, OracleTimeReported};
use crate::stream::{DataKey, TTL_EXTEND_LEDGERS, TTL_THRESHOLD_LEDGERS};
use crate::surface::{self, Branch};
use streampay_types::StreamError;

/// Default maximum staleness: 3600 seconds (1 hour).
pub const DEFAULT_MAX_STALE_SECONDS: u64 = 3600;

/// Sets or updates the oracle publisher registry, threshold, and staleness bound.
/// Must be authorized by the governor.
pub fn set_oracle_config(
    env: &Env,
    publishers: Vec<Address>,
    threshold: u32,
    max_stale_seconds: u64,
) -> Result<(), StreamError> {
    if threshold == 0 || threshold > publishers.len() {
        return Err(surface::reject(Branch::InvalidOracleThreshold));
    }
    let effective_max_stale = if max_stale_seconds == 0 {
        DEFAULT_MAX_STALE_SECONDS
    } else {
        max_stale_seconds
    };
    let config = OracleConfig {
        publishers,
        threshold,
        max_stale_seconds: effective_max_stale,
    };
    env.storage()
        .instance()
        .set(&DataKey::OracleConfig, &config);
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    OracleConfigUpdated {
        threshold,
        max_stale_seconds: effective_max_stale,
    }
    .publish(env);

    Ok(())
}

/// Returns the current oracle configuration, if configured.
pub fn get_oracle_config(env: &Env) -> Option<OracleConfig> {
    env.storage().instance().get(&DataKey::OracleConfig)
}

/// Records a timestamp report from an authorized publisher.
pub fn submit_oracle_time(
    env: &Env,
    publisher: Address,
    timestamp: u64,
) -> Result<(), StreamError> {
    publisher.require_auth();

    let config: OracleConfig = env
        .storage()
        .instance()
        .get(&DataKey::OracleConfig)
        .ok_or_else(|| surface::reject(Branch::OraclePublishersNotConfigured))?;

    let mut is_authorized = false;
    for p in config.publishers.iter() {
        if p == publisher {
            is_authorized = true;
            break;
        }
    }
    if !is_authorized {
        return Err(surface::reject(Branch::NotOraclePublisher));
    }

    let now_ledger = env.ledger().timestamp();
    // Guard against crazy future timestamps beyond staleness bound
    if timestamp > now_ledger.saturating_add(config.max_stale_seconds) {
        return Err(surface::reject(Branch::OracleReportTooOld));
    }

    let report = OracleReport {
        reported_time: timestamp,
        ledger_time: now_ledger,
    };

    let key = DataKey::OracleReport(publisher.clone());
    env.storage().persistent().set(&key, &report);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    OracleTimeReported {
        publisher,
        reported_time: timestamp,
        ledger_time: now_ledger,
    }
    .publish(env);

    Ok(())
}

/// Reads the latest report from a publisher, if any.
pub fn get_oracle_report(env: &Env, publisher: Address) -> Option<OracleReport> {
    env.storage()
        .persistent()
        .get(&DataKey::OracleReport(publisher))
}

/// Resolves the reference timestamp for a stream.
///
/// If `use_oracle` is false, returns `env.ledger().timestamp()`.
/// If `use_oracle` is true, collects fresh reports from configured publishers.
/// If valid fresh reports >= `threshold`, calculates median timestamp.
/// If quorum cannot be formed (stale feed or insufficient reports), falls back to
/// `env.ledger().timestamp()` and emits `OracleStaleFallback`.
pub fn resolve_stream_time(env: &Env, stream_id: u64, use_oracle: bool) -> ResolvedTime {
    let ledger_time = env.ledger().timestamp();
    if !use_oracle {
        return ResolvedTime {
            timestamp: ledger_time,
            is_oracle: false,
        };
    }

    let Some(config) = get_oracle_config(env) else {
        OracleStaleFallback {
            stream_id,
            ledger_time,
        }
        .publish(env);
        return ResolvedTime {
            timestamp: ledger_time,
            is_oracle: false,
        };
    };

    let mut valid_times = Vec::new(env);
    for publisher in config.publishers.iter() {
        if let Some(report) = get_oracle_report(env, publisher) {
            // Freshness check: current ledger time must not exceed report.ledger_time + max_stale_seconds
            if ledger_time <= report.ledger_time.saturating_add(config.max_stale_seconds) {
                valid_times.push_back(report.reported_time);
            }
        }
    }

    if valid_times.len() < config.threshold {
        OracleStaleFallback {
            stream_id,
            ledger_time,
        }
        .publish(env);
        return ResolvedTime {
            timestamp: ledger_time,
            is_oracle: false,
        };
    }

    // Sort valid_times (insertion sort for small publisher count) to find the median.
    let n = valid_times.len();
    let mut i = 1;
    while i < n {
        let mut j = i;
        while j > 0 {
            let a = valid_times.get(j - 1).unwrap();
            let b = valid_times.get(j).unwrap();
            if a > b {
                valid_times.set(j - 1, b);
                valid_times.set(j, a);
                j -= 1;
            } else {
                break;
            }
        }
        i += 1;
    }

    // Median of sorted timestamps
    let median_time = valid_times.get(n / 2).unwrap();

    ResolvedTime {
        timestamp: median_time,
        is_oracle: true,
    }
}

pub use streampay_types::{
    ConditionAttestation, ConditionPredicate, ConditionStatus, StreamCondition,
};

/// Returns the next condition id, incrementing instance storage.
pub(crate) fn next_condition_id(env: &Env) -> u64 {
    let id: u64 = env
        .storage()
        .instance()
        .get(&DataKey::NextConditionId)
        .unwrap_or(1);
    env.storage()
        .instance()
        .set(&DataKey::NextConditionId, &(id + 1));
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    id
}

/// Stores a condition record (with TTL extension), as applied by the
/// admin contract's `admin_register_condition` / `admin_record_attestation`
/// setters.
pub fn put_condition(env: &Env, condition: &StreamCondition) {
    let key = DataKey::StreamCondition(condition.stream_id);
    #[cfg(test)]
    crate::cei_trace::record(&std::format!(
        "write persistent StreamCondition({})",
        condition.stream_id
    ));
    env.storage().persistent().set(&key, condition);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Stores one publisher's attestation for a stream's condition (with TTL
/// extension), as applied by the admin contract's
/// `admin_record_attestation` setter.
pub fn put_attestation(
    env: &Env,
    stream_id: u64,
    publisher: &Address,
    attestation: &ConditionPredicate,
) {
    let record = ConditionAttestation {
        publisher: publisher.clone(),
        predicate: attestation.clone(),
        ledger_time: env.ledger().timestamp(),
    };
    let key = DataKey::ConditionAttestation(stream_id, publisher.clone());
    #[cfg(test)]
    crate::cei_trace::record(&std::format!(
        "write persistent ConditionAttestation({stream_id})"
    ));
    env.storage().persistent().set(&key, &record);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Returns one publisher's attestation for a stream's condition, if recorded.
pub fn get_condition_attestation(
    env: &Env,
    stream_id: u64,
    publisher: Address,
) -> Option<ConditionAttestation> {
    env.storage()
        .persistent()
        .get(&DataKey::ConditionAttestation(stream_id, publisher))
}

/// Checks whether a stream is release-gated by a pending condition.
/// Returns true if release should be held (conservative fallback: hold release, never auto-release).
pub fn is_release_gated(env: &Env, stream_id: u64) -> bool {
    let Some(condition) = env
        .storage()
        .persistent()
        .get::<DataKey, StreamCondition>(&DataKey::StreamCondition(stream_id))
    else {
        return false;
    };

    // If condition is Met, release is allowed. Otherwise, conservative fallback holds release!
    condition.status != ConditionStatus::Met
}

/// Returns the condition configuration and status for a stream, if any.
pub fn get_condition(env: &Env, stream_id: u64) -> Option<StreamCondition> {
    #[cfg(test)]
    crate::cei_trace::record(&std::format!(
        "read persistent StreamCondition({stream_id})"
    ));
    env.storage()
        .persistent()
        .get(&DataKey::StreamCondition(stream_id))
}
