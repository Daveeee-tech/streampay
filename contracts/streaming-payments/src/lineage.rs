//! Stream lineage: the split/merge record (issue #197).
//!
//! A split turns one active stream into two children; a merge turns two
//! compatible streams into one. Neither moves tokens: the escrow the contract
//! already holds is re-assigned between stream records, so there is no
//! settlement, no refund/re-deposit and no transfer path at all. The planning
//! math (conservation, clipping, split/merge construction) lives in the
//! admin contract (`contracts/stream-admin/src/lineage.rs`, issue #441);
//! this module keeps only the lineage *record* and the `Planned` pair the
//! core setters apply.
//!
//! # How value is carried
//!
//! Every operation is evaluated at one *boundary* timestamp `b`:
//!
//! * the **history** of each input — what it accrued before `b` — is carried
//!   into exactly one output as the input's rate schedule clipped at `b`
//!   (see the admin `clip_schedule`). A clipped segment keeps its `allocation` and
//!   `basis_seconds`, so it accrues exactly what the input accrued, at every
//!   timestamp up to and including `b`;
//! * the **remainder** (`deposit - accrued(b)`) is re-allocated to new tail
//!   segments starting at `b`;
//! * cumulative `withdrawn` moves with the history.
//!
//! # Conservation invariant
//!
//! For every stream `s` at `b`:
//!
//! ```text
//! deposit(s) == withdrawn(s) + claimable(s, b) + refundable(s, b)
//! ```
//!
//! where `claimable = accrued - withdrawn` and `refundable = deposit - accrued`.
//! The admin contract's `check_conservation` evaluates that identity for
//! every input and every output, and requires the inputs' and outputs' sums
//! of `withdrawn`, `claimable` and `refundable` to be equal. It runs in the
//! admin contract on every split and merge, before anything is written; a
//! violation aborts the call. It is a defensive guard — the construction
//! above makes it hold by design.

use soroban_sdk::{contracttype, Env, Vec};

use crate::stream::{DataKey, RateSegment, Stream, TTL_EXTEND_LEDGERS, TTL_THRESHOLD_LEDGERS};

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Split/merge lineage of one stream, stored under `DataKey::StreamLineage`."
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `parents` are the streams this one was created from (one for a split"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " child, two for a merge child); `children` are the streams its value moved"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " to when it was split or merged.")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamLineage {
    pub parents: Vec<u64>,
    pub children: Vec<u64>,
}

/// A stream record and the rate schedule that prices it.
#[derive(Clone, Debug)]
pub struct Planned {
    pub stream: Stream,
    pub segments: Vec<RateSegment>,
}

/// Lineage record of `id` (empty when it was never split or merged).
pub fn get_lineage(env: &Env, id: u64) -> Option<StreamLineage> {
    let key = DataKey::StreamLineage(id);
    let storage = env.storage().persistent();
    let lineage = storage.get(&key);
    if lineage.is_some() {
        storage.extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    lineage
}

fn put_lineage(env: &Env, id: u64, lineage: &StreamLineage) {
    #[cfg(test)]
    crate::cei_trace::record(&std::format!("write persistent StreamLineage({id})"));
    let key = DataKey::StreamLineage(id);
    env.storage().persistent().set(&key, lineage);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Records `parents -> children` on every stream involved. A parent keeps the
/// parents it already had (a split child can be merged later, and so on), so
/// the records form the lineage graph an indexer can walk in both directions.
pub fn record_lineage(env: &Env, parents: &[u64], children: &[u64]) {
    let mut parent_ids = Vec::new(env);
    for &p in parents {
        parent_ids.push_back(p);
    }
    let mut child_ids = Vec::new(env);
    for &c in children {
        child_ids.push_back(c);
    }
    for &p in parents {
        let mut record = get_lineage(env, p).unwrap_or(StreamLineage {
            parents: Vec::new(env),
            children: Vec::new(env),
        });
        record.children = child_ids.clone();
        put_lineage(env, p, &record);
    }
    for &c in children {
        put_lineage(
            env,
            c,
            &StreamLineage {
                parents: parent_ids.clone(),
                children: Vec::new(env),
            },
        );
    }
}
