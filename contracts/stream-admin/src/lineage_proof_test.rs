//! Machine-checked bounded proof harness for split/merge conservation
//! (issue #836). Every case calls the production `plan_split`, `plan_merge`,
//! `check_conservation` and `breakdown_at` functions in `lineage.rs`.
//!
//! Bounds are finite and stated: reduced in PR CI, larger with
//! `STREAMPAY_PROOF_FULL=1` on the nightly run.

extern crate std;

use std::format;
use std::string::String;

use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, Env, Vec};
use streampay_types::{LineageChild, RateSegment, Stream, StreamError, StreamStatus};

use crate::lineage::{
    breakdown_at, check_conservation, mergeable, plan_merge, plan_split,
    streamed_amount_at_segments, streamed_at, validate_capacity,
};

const START: u64 = 1_000;

fn full_bounds() -> bool {
    std::env::var("STREAMPAY_PROOF_FULL").ok().as_deref() == Some("1")
}

fn base_stream(env: &Env, deposit: i128, start: u64, end: u64) -> Stream {
    let sender = Address::generate(env);
    let recipient = Address::generate(env);
    let token = Address::generate(env);
    Stream {
        id: 1,
        sender,
        recipient,
        token,
        deposit,
        withdrawn: 0,
        start_time: start,
        end_time: end,
        cancelable: true,
        status: StreamStatus::Active,
        use_oracle: Some(false),
    }
}

fn child(stream: Stream, segments: Vec<RateSegment>) -> LineageChild {
    LineageChild { stream, segments }
}

fn accrued_at(child: &LineageChild, t: u64) -> i128 {
    streamed_amount_at_segments(&child.stream, t, &child.segments)
        .unwrap_or_else(|e| panic!("accrual failed at {t}: {e:?}"))
}

fn sample_times(start: u64, end: u64, boundaries: &[u64]) -> std::vec::Vec<u64> {
    let mut times = std::vec![
        start.saturating_sub(1),
        start,
        end.saturating_sub(1),
        end,
        end.saturating_add(1),
    ];
    for &b in boundaries {
        times.push(b.saturating_sub(1));
        times.push(b);
        times.push(b.saturating_add(1));
    }
    times.retain(|&t| t <= end.saturating_add(1));
    times.sort_unstable();
    times.dedup();
    times
}

fn check_bounded_monotone(child: &LineageChild, times: &[u64]) -> Result<(), String> {
    let mut previous: Option<i128> = None;
    for &t in times {
        let got = streamed_amount_at_segments(&child.stream, t, &child.segments)
            .map_err(|e| format!("accrual failed at t={t}: {e:?}"))?;
        if got < 0 || got > child.stream.deposit {
            return Err(format!(
                "accrued {got} outside [0, {}] at t={t}",
                child.stream.deposit
            ));
        }
        if let Some(prev) = previous {
            if got < prev {
                return Err(format!("non-monotonic at t={t}: {prev} -> {got}"));
            }
        }
        previous = Some(got);
    }
    let at_end = accrued_at(child, child.stream.end_time);
    if at_end != child.stream.deposit {
        return Err(format!(
            "end accrual {at_end} != deposit {}",
            child.stream.deposit
        ));
    }
    Ok(())
}

/// A stream with one historical rate change: `[start, change_at)` prices the
/// old deposit over the old duration, `[change_at, end)` prices `new_rate`.
fn scheduled_stream(env: &Env, base: &Stream, change_at: u64, new_rate: i128) -> LineageChild {
    let remaining = base.end_time - change_at;
    let reserved = new_rate.checked_mul(remaining as i128).unwrap();
    let owed = streamed_at(
        base.deposit,
        base.duration(),
        change_at.saturating_sub(base.start_time),
    )
    .unwrap();
    let mut stream = base.clone();
    stream.deposit = owed.checked_add(reserved).unwrap();
    validate_capacity(stream.deposit, stream.duration()).unwrap();
    let mut segments = Vec::new(env);
    if change_at > base.start_time {
        segments.push_back(RateSegment {
            start_time: base.start_time,
            end_time: change_at,
            allocation: base.deposit,
            basis_seconds: base.duration(),
        });
    }
    segments.push_back(RateSegment {
        start_time: change_at,
        end_time: base.end_time,
        allocation: reserved,
        basis_seconds: remaining,
    });
    child(stream, segments)
}

fn test_split_exhaustive() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let deposits: &[i128] = &[1, 7, 10, 97, 1_000, 1_000_003];
    let durations: &[u64] = &[2, 5, 10, 13, 100];
    let mut checked = 0usize;

    for &deposit in deposits {
        for &duration in durations {
            let start = START;
            let end = start + duration;
            let base = base_stream(&env, deposit, start, end);

            let mut boundaries = std::vec![start, start + 1, start + duration / 2, end - 1];
            if full_bounds() {
                boundaries.push(start + duration / 3);
                boundaries.push(2 * duration / 3 + start);
            }
            boundaries.retain(|&b| b >= start && b < end);
            boundaries.sort_unstable();
            boundaries.dedup();

            for &boundary in &boundaries {
                let history =
                    streamed_at(deposit, duration, boundary.saturating_sub(start)).unwrap();
                for withdrawn_pct in [0i128, 33, 100] {
                    let withdrawn = history * withdrawn_pct / 100;
                    let remaining = deposit - history;
                    if remaining < 2 {
                        continue;
                    }
                    let mut parent_stream = base.clone();
                    parent_stream.withdrawn = withdrawn;
                    let parent = child(parent_stream, Vec::new(&env));
                    let before = breakdown_at(&parent.stream, &parent.segments, boundary).unwrap();
                    let escrow_parent = parent.stream.deposit;

                    for share in [1i128, 2, 3] {
                        let first_remaining = remaining * share / 4;
                        if first_remaining <= 0 || first_remaining >= remaining {
                            continue;
                        }
                        for (extra_a, extra_b) in [(0u64, 0u64), (0, 1), (2, 5)] {
                            let first_end = end + extra_a;
                            let second_end = end + extra_b;
                            let (first, second) = plan_split(
                                &env,
                                &parent,
                                boundary,
                                10,
                                first_remaining,
                                first_end,
                                11,
                                second_end,
                            )
                            .unwrap_or_else(|e| {
                                panic!(
                                    "split failed d={deposit} dur={duration} b={boundary} w={withdrawn} share={share} ext=({extra_a},{extra_b}): {e:?}"
                                )
                            });

                            // Exact split at the boundary: sums and every bucket.
                            let totals =
                                check_conservation(&[&parent], &[&first, &second], boundary)
                                    .unwrap_or_else(|e| panic!("conservation failed: {e:?}"));
                            assert_eq!(totals, before, "conservation totals changed");
                            assert_eq!(
                                first.stream.deposit + second.stream.deposit,
                                escrow_parent,
                                "children do not sum to parent deposit"
                            );
                            assert_eq!(first.stream.withdrawn, parent.stream.withdrawn);
                            assert_eq!(second.stream.withdrawn, 0);
                            let ba =
                                breakdown_at(&first.stream, &first.segments, boundary).unwrap();
                            let bb =
                                breakdown_at(&second.stream, &second.segments, boundary).unwrap();
                            assert_eq!(ba.claimable, before.claimable, "history not on child A");
                            assert_eq!(bb.claimable, 0, "child B accrued before boundary");
                            assert_eq!(ba.withdrawn + bb.withdrawn, before.withdrawn);
                            assert_eq!(ba.refundable + bb.refundable, before.refundable);
                            assert_eq!(ba.deposit + bb.deposit, escrow_parent);

                            // Both children stay bounded/monotonic and each reaches
                            // exactly its own deposit.
                            let times = sample_times(start, second_end.max(first_end), &[boundary]);
                            check_bounded_monotone(&first, &times)
                                .unwrap_or_else(|e| panic!("first child: {e}"));
                            check_bounded_monotone(&second, &times)
                                .unwrap_or_else(|e| panic!("second child: {e}"));

                            // The parent's past is preserved by the first child.
                            for &t in &[start, boundary] {
                                let parent_accrued =
                                    streamed_at(deposit, duration, t.saturating_sub(start))
                                        .unwrap();
                                assert_eq!(accrued_at(&first, t), parent_accrued);
                            }
                            checked += 1;
                        }
                    }
                }
            }
        }
    }
    assert!(
        checked > 500,
        "split proof grid unexpectedly small: {checked}"
    );
}

fn test_split_of_scheduled_stream() {
    let env = Env::default();
    let base = base_stream(&env, 1_000_003, START, START + 100);
    for change_at in [START + 1, START + 33, START + 99] {
        let parent = scheduled_stream(&env, &base, change_at, 2_000);
        for boundary in [change_at, change_at + 1, START + 50, START + 99] {
            if boundary < change_at || boundary >= parent.stream.end_time {
                continue;
            }
            let before = breakdown_at(&parent.stream, &parent.segments, boundary).unwrap();
            let remaining = parent.stream.deposit - before.claimable - parent.stream.withdrawn;
            let first_remaining = remaining / 2;
            if first_remaining <= 0 || first_remaining >= remaining {
                continue;
            }
            let (first, second) = plan_split(
                &env,
                &parent,
                boundary,
                20,
                first_remaining,
                parent.stream.end_time + 2,
                21,
                parent.stream.end_time + 5,
            )
            .unwrap();
            let totals = check_conservation(&[&parent], &[&first, &second], boundary).unwrap();
            assert_eq!(totals, before);
            let times = sample_times(
                parent.stream.start_time,
                parent.stream.end_time + 5,
                &[change_at, boundary],
            );
            check_bounded_monotone(&first, &times).unwrap();
            check_bounded_monotone(&second, &times).unwrap();
        }
    }
}

fn test_merge_exhaustive() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let durations_a: &[u64] = &[5, 10, 13];
    let durations_b: &[u64] = &[3, 7, 10];
    let deposits_a: &[i128] = &[7, 10, 1_000_003];
    let deposits_b: &[i128] = &[11, 97, 500_001];
    let mut checked = 0usize;

    for &dep_a in deposits_a {
        for &dep_b in deposits_b {
            for &dur_a in durations_a {
                for &dur_b in durations_b {
                    for offset_b in [0u64, 2] {
                        let start_a = START;
                        let start_b = START + offset_b;
                        let end_a = start_a + dur_a;
                        let end_b = start_b + dur_b;
                        let shared_end = end_a.min(end_b);
                        let shared_start = start_a.min(start_b);
                        let base_a = base_stream(&env, dep_a, start_a, end_a);
                        // Merge compatibility requires identical parties, token,
                        // status, cancelability and oracle flag; only the window
                        // and amounts differ.
                        let mut base_b = base_a.clone();
                        base_b.deposit = dep_b;
                        base_b.start_time = start_b;
                        base_b.end_time = end_b;
                        assert!(mergeable(&base_a, &base_b));

                        let later_start = start_a.max(start_b);
                        let mut boundaries = std::vec![
                            later_start,
                            later_start + (shared_end - later_start) / 2,
                            shared_end - 1,
                        ];
                        boundaries.retain(|&b| b >= later_start && b < shared_end);
                        boundaries.sort_unstable();
                        boundaries.dedup();

                        for &boundary in &boundaries {
                            let acc_a = streamed_at(
                                dep_a,
                                dur_a,
                                boundary.saturating_sub(start_a).min(dur_a),
                            )
                            .unwrap();
                            let acc_b = streamed_at(
                                dep_b,
                                dur_b,
                                boundary.saturating_sub(start_b).min(dur_b),
                            )
                            .unwrap();
                            for (pa, pb) in [(0i128, 0i128), (33, 50), (100, 100)] {
                                let mut sa = base_a.clone();
                                let mut sb = base_b.clone();
                                sa.withdrawn = acc_a * pa / 100;
                                sb.withdrawn = acc_b * pb / 100;
                                let first = child(sa, Vec::new(&env));
                                let second = child(sb, Vec::new(&env));
                                let before =
                                    breakdown_at(&first.stream, &first.segments, boundary).unwrap();
                                let expected = {
                                    let other =
                                        breakdown_at(&second.stream, &second.segments, boundary)
                                            .unwrap();
                                    (
                                        before.withdrawn + other.withdrawn,
                                        before.claimable + other.claimable,
                                        before.refundable + other.refundable,
                                        before.deposit + other.deposit,
                                    )
                                };
                                let merged = plan_merge(&env, &first, &second, boundary, 30)
                                    .unwrap_or_else(|e| {
                                        panic!(
                                            "merge failed da={dep_a} db={dep_b} dura={dur_a} durb={dur_b} off={offset_b} b={boundary}: {e:?}"
                                        )
                                    });
                                let totals =
                                    check_conservation(&[&first, &second], &[&merged], boundary)
                                        .unwrap();
                                assert_eq!(
                                    (
                                        totals.withdrawn,
                                        totals.claimable,
                                        totals.refundable,
                                        totals.deposit
                                    ),
                                    expected,
                                    "merge conservation mismatch"
                                );
                                assert_eq!(merged.stream.deposit, dep_a + dep_b);
                                assert_eq!(
                                    merged.stream.withdrawn,
                                    first.stream.withdrawn + second.stream.withdrawn
                                );
                                assert_eq!(merged.stream.start_time, shared_start);
                                assert_eq!(merged.stream.end_time, shared_end);

                                let times = sample_times(shared_start, shared_end, &[boundary]);
                                check_bounded_monotone(&merged, &times)
                                    .unwrap_or_else(|e| panic!("merged child: {e}"));

                                // History is additive: before the merge boundary the
                                // merged stream accrues exactly the sum of inputs.
                                for &t in &[shared_start, later_start, boundary] {
                                    let sum = accrued_at(&first, t)
                                        .checked_add(accrued_at(&second, t))
                                        .unwrap();
                                    assert_eq!(
                                        accrued_at(&merged, t),
                                        sum,
                                        "history changed at t={t}"
                                    );
                                }
                                checked += 1;
                            }
                        }
                    }
                }
            }
        }
    }
    assert!(
        checked > 100,
        "merge proof grid unexpectedly small: {checked}"
    );
}

fn test_merge_of_unequal_rate_schedules() {
    let env = Env::default();
    let base_a = base_stream(&env, 1_000_003, START, START + 100);
    let mut base_b = base_a.clone();
    base_b.deposit = 500_009;
    base_b.start_time = START + 5;
    base_b.end_time = START + 80;
    let first = scheduled_stream(&env, &base_a, START + 20, 7_000);
    let second = scheduled_stream(&env, &base_b, START + 30, 9_000);
    assert!(mergeable(&first.stream, &second.stream));

    for boundary in [START + 30, START + 31, START + 50, START + 79] {
        let expected = check_conservation(&[&first, &second], &[&first, &second], boundary)
            .map(|_| {
                let a = breakdown_at(&first.stream, &first.segments, boundary).unwrap();
                let b = breakdown_at(&second.stream, &second.segments, boundary).unwrap();
                (
                    a.withdrawn + b.withdrawn,
                    a.claimable + b.claimable,
                    a.refundable + b.refundable,
                    a.deposit + b.deposit,
                )
            })
            .unwrap();
        let merged = plan_merge(&env, &first, &second, boundary, 40).unwrap();
        let totals = check_conservation(&[&first, &second], &[&merged], boundary).unwrap();
        assert_eq!(
            (
                totals.withdrawn,
                totals.claimable,
                totals.refundable,
                totals.deposit
            ),
            expected
        );
        let times = sample_times(START, START + 100, &[START + 20, START + 30, boundary]);
        check_bounded_monotone(&merged, &times).unwrap();
        for &t in &[START, START + 20, START + 30, boundary] {
            let sum = accrued_at(&first, t)
                .checked_add(accrued_at(&second, t))
                .unwrap();
            assert_eq!(accrued_at(&merged, t), sum);
        }
    }
}

#[test]
fn lineage_proof_split_conserves_and_never_reorders_value() {
    test_split_exhaustive();
    test_split_of_scheduled_stream();
}

#[test]
fn lineage_proof_merge_conserves_unequal_rates() {
    test_merge_exhaustive();
    test_merge_of_unequal_rate_schedules();
}

#[test]
fn lineage_proof_window_elapsed_is_refused_without_creating_children() {
    let env = Env::default();
    let start = START;
    let end = START + 10;
    let parent = child(base_stream(&env, 100, start, end), Vec::new(&env));
    assert_eq!(
        plan_split(&env, &parent, end, 1, 10, end, 2, end),
        Err(StreamError::LineageWindowElapsed)
    );
    assert_eq!(
        plan_merge(&env, &parent, &parent, end, 2),
        Err(StreamError::LineageWindowElapsed)
    );
}
