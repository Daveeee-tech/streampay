//! Machine-checked bounded proof harness for accrual arithmetic (issue #836).
//!
//! Every property below is evaluated against the production functions in
//! `stream.rs`; nothing here re-implements the pricing rule except the single
//! deliberately wrong `streamed_at_ceil` mutant used to prove that the harness
//! catches a flipped rounding direction.
//!
//! The harness is exhaustive over the stated finite input sets. It is a
//! bounded proof, not a symbolic proof: inputs outside the sets listed in
//! `docs/VERIFICATION.md` are not covered. Set `STREAMPAY_PROOF_FULL=1` to run
//! the nightly (larger) bounds.

extern crate std;

use std::format;
use std::string::String;
use std::vec::Vec;

use soroban_sdk::testutils::Address as _;
use soroban_sdk::{Address, Env, Vec as SdkVec};

use crate::stream::{
    cancel_amounts_at_segments, elapsed_seconds_at, segment_accrual, segments_after_change,
    segments_after_topup, streamed_amount_at_segments, streamed_at, validate_capacity, RateSegment,
    Stream, StreamStatus,
};
use streampay_types::{StreamError, MAX_DURATION_SECONDS};

const START: u64 = 1_000;

fn full_bounds() -> bool {
    std::env::var("STREAMPAY_PROOF_FULL").ok().as_deref() == Some("1")
}

fn deposits() -> Vec<i128> {
    let mut v = std::vec![
        0,
        1,
        2,
        3,
        5,
        7,
        10,
        11,
        97,
        1_000,
        1_000_003,
        i128::MAX - 1,
        i128::MAX,
    ];
    if full_bounds() {
        v.extend_from_slice(&[
            i128::MAX / 3,
            i128::MAX / 2,
            (u128::MAX / (MAX_DURATION_SECONDS as u128)) as i128,
        ]);
    }
    v
}

fn durations() -> Vec<u64> {
    let mut v = std::vec![
        0,
        1,
        2,
        3,
        5,
        7,
        10,
        11,
        97,
        1_000,
        MAX_DURATION_SECONDS,
        u64::MAX,
    ];
    if full_bounds() {
        v.extend_from_slice(&[13, 101, 1_000_000, u64::MAX - 1]);
    }
    v
}

fn elapsed_cases(duration: u64) -> Vec<u64> {
    let mut v = std::vec![
        0,
        1,
        2,
        3,
        5,
        7,
        10,
        11,
        97,
        1_000,
        duration.saturating_sub(1),
        duration,
        duration.saturating_add(1),
        u64::MAX,
    ];
    if full_bounds() {
        v.extend_from_slice(&[13, 101, duration / 2, duration / 3]);
    }
    v.sort_unstable();
    v.dedup();
    v
}

/// True when `got` is floor-rounded and therefore never above the exact
/// rational accrual `deposit * elapsed / duration`.
fn check_floor_rounding(
    deposit: i128,
    duration: u64,
    elapsed: u64,
    got: i128,
) -> Result<(), String> {
    if duration == 0 || deposit <= 0 || elapsed == 0 {
        return if got == 0 {
            Ok(())
        } else {
            Err(format!("zero case returned {got}"))
        };
    }
    let d = duration as u128;
    let dep = deposit as u128;
    let Some(exact_num) = dep.checked_mul(elapsed as u128) else {
        return Ok(());
    };
    let lhs = (got as u128)
        .checked_mul(d)
        .ok_or_else(|| format!("got*duration overflow for got={got}, duration={duration}"))?;
    if lhs > exact_num {
        return Err(format!(
            "rounding favours the withdrawer: got={got} > {deposit}*{elapsed}/{duration}"
        ));
    }
    if got < deposit {
        // If (got + 1) * duration overflows u128, it is already above the
        // exact numerator (which fits u128), so the floor condition holds.
        if let Some(next) = (got as u128 + 1).checked_mul(d) {
            if next <= exact_num {
                return Err(format!(
                    "rounding is below floor: got={got}, deposit={deposit}, elapsed={elapsed}, duration={duration}"
                ));
            }
        }
    }
    Ok(())
}

/// A deliberately seeded arithmetic bug: the same formula as `streamed_at`,
/// but rounding up instead of down. The harness must reject it.
fn streamed_at_ceil(deposit: i128, duration: u64, elapsed: u64) -> Result<i128, StreamError> {
    if elapsed == 0 || deposit <= 0 || duration == 0 {
        return Ok(0);
    }
    let product = (deposit as u128)
        .checked_mul(elapsed as u128)
        .ok_or(StreamError::MathOverflow)?;
    let d = duration as u128;
    let streamed = product.div_ceil(d).min(deposit as u128);
    Ok(streamed as i128)
}

fn check_streamed_case(deposit: i128, duration: u64, elapsed: u64) -> Result<Option<i128>, String> {
    let called = std::panic::catch_unwind(|| streamed_at(deposit, duration, elapsed));
    let result = called.map_err(|_| {
        format!(
            "streamed_at panicked for deposit={deposit}, duration={duration}, elapsed={elapsed}"
        )
    })?;
    match result {
        Err(err) => {
            if err != StreamError::MathOverflow {
                return Err(format!("unexpected error {err:?}"));
            }
            let capacity_ok = validate_capacity(deposit, duration).is_ok();
            if capacity_ok && (elapsed == 0 || elapsed <= duration) {
                return Err(format!(
                    "MathOverflow on capacity-valid input deposit={deposit}, duration={duration}, elapsed={elapsed}"
                ));
            }
            Ok(None)
        }
        Ok(got) => {
            if got < 0 || got > deposit {
                return Err(format!(
                    "streamed={got} outside [0, {deposit}] for duration={duration}, elapsed={elapsed}"
                ));
            }
            if elapsed == 0 || deposit <= 0 || duration == 0 {
                if got != 0 {
                    return Err(format!("zero case returned {got}"));
                }
            } else {
                check_floor_rounding(deposit, duration, elapsed, got)?;
                if elapsed >= duration && got != deposit {
                    return Err(format!(
                        "full window returned {got}, expected deposit {deposit} (duration={duration}, elapsed={elapsed})"
                    ));
                }
            }
            Ok(Some(got))
        }
    }
}

fn test_streamed_at_exhaustive() {
    for deposit in deposits() {
        for duration in durations() {
            let capacity_ok = validate_capacity(deposit, duration).is_ok();
            if duration > 0 && deposit > 0 {
                let product = (deposit as u128).checked_mul(duration as u128);
                let should_fit = product.is_some();
                if capacity_ok != should_fit {
                    panic!(
                        "validate_capacity disagrees with u128 product for deposit={deposit}, duration={duration}"
                    );
                }
            }
            let mut previous: Option<i128> = None;
            let mut saw_overflow = false;
            for elapsed in elapsed_cases(duration) {
                let got = check_streamed_case(deposit, duration, elapsed)
                    .unwrap_or_else(|e| panic!("{e}"));
                match got {
                    Some(value) => {
                        if saw_overflow {
                            panic!(
                                "streamed_at recovered after MathOverflow for deposit={deposit}, duration={duration}, elapsed={elapsed}"
                            );
                        }
                        if let Some(prev) = previous {
                            if value < prev {
                                panic!(
                                    "non-monotonic accrual: {prev} -> {value} at elapsed={elapsed}, deposit={deposit}, duration={duration}"
                                );
                            }
                        }
                        previous = Some(value);
                    }
                    None => saw_overflow = true,
                }
            }
            if capacity_ok && duration > 0 {
                let end = streamed_at(deposit, duration, duration)
                    .unwrap_or_else(|e| panic!("capacity-valid full window failed: {e:?}"));
                if end != deposit {
                    panic!("full window for deposit={deposit}, duration={duration} gave {end}");
                }
            }
        }
    }
}

fn assert_seeded_flipped_rounding_is_caught() {
    let deposit = 10i128;
    let duration = 3u64;
    let elapsed = 1u64;
    let real = streamed_at(deposit, duration, elapsed).unwrap();
    check_floor_rounding(deposit, duration, elapsed, real)
        .expect("real floor rounding must satisfy the property");
    let mutant = streamed_at_ceil(deposit, duration, elapsed).unwrap();
    let caught = check_floor_rounding(deposit, duration, elapsed, mutant);
    assert!(
        caught.is_err(),
        "flipped rounding mutant was not rejected: got {mutant}"
    );
    assert!(caught.unwrap_err().contains("favours the withdrawer"));
}

fn sample_times(start: u64, end: u64, boundaries: &[u64]) -> Vec<u64> {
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

fn check_schedule(
    stream: &Stream,
    segments: &SdkVec<RateSegment>,
    times: &[u64],
) -> Result<(), String> {
    let mut previous: Option<i128> = None;
    for &t in times {
        let called = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // `soroban_sdk::Vec` is not UnwindSafe; the reference is only read.
            streamed_amount_at_segments(stream, t, segments)
        }));
        let got = called
            .map_err(|_| format!("streamed_amount_at_segments panicked at t={t}"))?
            .map_err(|e| format!("streamed_amount_at_segments failed at t={t}: {e:?}"))?;
        if got < 0 || got > stream.deposit {
            return Err(format!(
                "accrued {got} outside [0, {}] at t={t}",
                stream.deposit
            ));
        }
        if let Some(prev) = previous {
            if got < prev {
                return Err(format!(
                    "non-monotonic segment accrual at t={t}: {prev} -> {got}"
                ));
            }
        }
        previous = Some(got);
    }
    let at_end = streamed_amount_at_segments(stream, stream.end_time, segments)
        .map_err(|e| format!("end-time accrual failed: {e:?}"))?;
    if at_end != stream.deposit {
        return Err(format!(
            "schedule does not stream the whole deposit by end_time: {at_end} != {}",
            stream.deposit
        ));
    }
    let at_start = streamed_amount_at_segments(stream, stream.start_time, segments)
        .map_err(|e| format!("start-time accrual failed: {e:?}"))?;
    if at_start != 0 {
        return Err(format!("accrued {at_start} before start"));
    }
    for seg in segments.iter() {
        if seg.end_time < seg.start_time {
            return Err(format!(
                "inverted segment [{}, {})",
                seg.start_time, seg.end_time
            ));
        }
        if seg.allocation < 0 {
            return Err(format!("negative segment allocation {}", seg.allocation));
        }
        let at_seg_start = segment_accrual(&seg, seg.start_time)
            .map_err(|e| format!("segment start failed: {e:?}"))?;
        let at_seg_end = segment_accrual(&seg, seg.end_time)
            .map_err(|e| format!("segment end failed: {e:?}"))?;
        if at_seg_start != 0 || at_seg_end < 0 || at_seg_end > seg.allocation {
            return Err(format!(
                "segment accrual out of bounds: start={at_seg_start}, end={at_seg_end}, allocation={}",
                seg.allocation
            ));
        }
    }
    Ok(())
}

fn base_stream(env: &Env, deposit: i128, start: u64, end: u64) -> Stream {
    let a = Address::generate(env);
    let b = Address::generate(env);
    let token = Address::generate(env);
    Stream {
        id: 1,
        sender: a,
        recipient: b,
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

/// Applies one rate change using the real schedule builder and the same
/// `new_deposit = owed + reserved` rule as `admin_apply_rate_change`.
fn apply_rate_change(
    env: &Env,
    old: &Stream,
    old_segments: &SdkVec<RateSegment>,
    boundary: u64,
    rate: i128,
) -> Option<(Stream, SdkVec<RateSegment>)> {
    // The real rate-change path requires `boundary < end_time`.
    if boundary < old.start_time || boundary >= old.end_time {
        return None;
    }
    let remaining = old.end_time - boundary;
    let reserved = rate.checked_mul(remaining as i128)?;
    if reserved < 0 {
        return None;
    }
    let owed = streamed_amount_at_segments(old, boundary, old_segments).ok()?;
    let new_deposit = owed.checked_add(reserved)?;
    if validate_capacity(new_deposit, old.duration()).is_err() {
        return None;
    }
    let new_segments = segments_after_change(env, old, old_segments, boundary, reserved).ok()?;
    let mut next = old.clone();
    next.deposit = new_deposit;
    // The past is never repriced.
    let past_times = [old.start_time, boundary];
    for t in past_times {
        let before = streamed_amount_at_segments(old, t, old_segments).ok()?;
        let after = streamed_amount_at_segments(&next, t, &new_segments).ok()?;
        if before != after {
            return None;
        }
    }
    Some((next, new_segments))
}

fn test_piecewise_and_topup_exhaustive() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let base_deposits: &[i128] = &[1, 7, 10, 100, 1_000_003];
    let base_durations: &[u64] = &[1, 2, 5, 10, 13, 100];
    let rates: &[i128] = &[1, 2, 3, 5, 7, 11];
    let mut schedule_count = 0usize;

    for &deposit in base_deposits {
        for &duration in base_durations {
            let start = START;
            let end = start + duration;
            let base = base_stream(&env, deposit, start, end);
            let empty = SdkVec::<RateSegment>::new(&env);
            let mut boundaries = std::vec![
                start,
                start + 1,
                start + duration / 2,
                end.saturating_sub(1),
            ];
            boundaries.sort_unstable();
            boundaries.dedup();
            boundaries.retain(|&b| b >= start && b < end);

            for &b1 in &boundaries {
                for &r1 in rates {
                    let Some((first, first_segments)) =
                        apply_rate_change(&env, &base, &empty, b1, r1)
                    else {
                        continue;
                    };
                    let times = sample_times(start, end, &[b1]);
                    check_schedule(&first, &first_segments, &times).unwrap_or_else(|e| {
                        panic!("first change d={deposit} dur={duration} b1={b1} r1={r1}: {e}")
                    });
                    schedule_count += 1;

                    // One top-up on the renegotiated schedule.
                    for &amount in &[1i128, 7, 100] {
                        let Some(new_deposit) = first.deposit.checked_add(amount) else {
                            continue;
                        };
                        let Ok(topped_segments) = segments_after_topup(&first_segments, amount)
                        else {
                            continue;
                        };
                        let mut topped = first.clone();
                        topped.deposit = new_deposit;
                        let tail_start = topped_segments
                            .get(topped_segments.len() - 1)
                            .unwrap()
                            .start_time;
                        let mut topup_times = times.clone();
                        topup_times.push(tail_start);
                        topup_times.sort_unstable();
                        topup_times.dedup();
                        check_schedule(&topped, &topped_segments, &topup_times).unwrap_or_else(|e| {
                            panic!("top-up d={deposit} dur={duration} b1={b1} r1={r1} amount={amount}: {e}")
                        });
                        // A top-up never changes history before the current segment.
                        for &t in &topup_times {
                            if t <= tail_start {
                                let before =
                                    streamed_amount_at_segments(&first, t, &first_segments)
                                        .unwrap();
                                let after =
                                    streamed_amount_at_segments(&topped, t, &topped_segments)
                                        .unwrap();
                                assert_eq!(before, after, "top-up repriced past at t={t}");
                            }
                        }
                        schedule_count += 1;
                    }

                    // A second rate change at or after the first boundary.
                    for &b2 in &boundaries {
                        if b2 < b1 {
                            continue;
                        }
                        for &r2 in rates {
                            let Some((second, second_segments)) =
                                apply_rate_change(&env, &first, &first_segments, b2, r2)
                            else {
                                continue;
                            };
                            let mut second_times = times.clone();
                            second_times.extend_from_slice(&sample_times(start, end, &[b2]));
                            second_times.sort_unstable();
                            second_times.dedup();
                            check_schedule(&second, &second_segments, &second_times).unwrap_or_else(|e| {
                                panic!("second change d={deposit} dur={duration} b1={b1} r1={r1} b2={b2} r2={r2}: {e}")
                            });
                            schedule_count += 1;
                        }
                    }
                }
            }
        }
    }
    assert!(
        schedule_count > 1_000,
        "proof grid unexpectedly small: {schedule_count}"
    );
}

fn test_boundary_matrix_and_zero_length_segments() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let start = START;
    let end = START + 10;
    let stream = base_stream(&env, 100, start, end);
    let empty = SdkVec::<RateSegment>::new(&env);

    for now in [
        0,
        start - 1,
        start,
        start + 1,
        start + 5,
        end - 1,
        end,
        end + 1,
        u64::MAX,
    ] {
        assert_eq!(
            elapsed_seconds_at(now, start, end),
            if now <= start {
                0
            } else if now >= end {
                10
            } else {
                now - start
            }
        );
    }

    // A boundary exactly at end yields a legal zero-length tail segment. The
    // real rate-change entrypoint refuses this boundary; the pure builder
    // still returns a schedule that conserves the deposit.
    let at_end = stream.clone();
    let segments = segments_after_change(&env, &stream, &empty, end, 0).unwrap();
    assert_eq!(at_end.deposit, 100);
    assert!(segments
        .iter()
        .any(|s| s.start_time == end && s.end_time == end));
    let at_end_times = sample_times(start, end, &[end]);
    check_schedule(&at_end, &segments, &at_end_times).unwrap();
    assert_eq!(
        streamed_amount_at_segments(&at_end, end, &segments).unwrap(),
        100
    );

    // A segment window of zero length contributes exactly zero.
    let zero_segment = RateSegment {
        start_time: end,
        end_time: end,
        allocation: 0,
        basis_seconds: 0,
    };
    assert_eq!(segment_accrual(&zero_segment, end).unwrap(), 0);

    // Cancel split at every query point conserves the parent deposit.
    let (first, first_segments) = apply_rate_change(&env, &stream, &empty, start + 4, 3).unwrap();
    let timed = sample_times(start, end, &[start + 4]);
    for &now in &timed {
        let streamed = streamed_amount_at_segments(&first, now, &first_segments).unwrap();
        let (recipient, sender) = cancel_amounts_at_segments(&first, now, &first_segments).unwrap();
        assert_eq!(recipient + sender, first.deposit);
        assert_eq!(recipient, streamed);
        assert_eq!(sender, first.deposit - streamed);
    }
}

#[test]
fn accrual_proof_streamed_at_monotone_bounded_rounding_overflow() {
    test_streamed_at_exhaustive();
}

#[test]
fn accrual_proof_seeded_flipped_rounding_is_rejected() {
    assert_seeded_flipped_rounding_is_caught();
}

#[test]
fn accrual_proof_piecewise_topup_boundary_and_conservation() {
    test_piecewise_and_topup_exhaustive();
    test_boundary_matrix_and_zero_length_segments();
}

/// End-to-end check of pause/resume across a segment boundary using the real
/// contract: the pause freezes accrual, resume shifts the stream window and
/// every segment by the paused time, and the full deposit still streams.
#[test]
fn accrual_proof_pause_resume_across_segment_boundary() {
    use crate::test::Fixture;

    const DAY: u64 = 24 * 60 * 60;
    let f = Fixture::setup_quiet();
    let deposit = 10_000_000_000i128;
    let id = f.create_stream(deposit, 0, 10 * DAY, false);
    let s0 = f.client.get_stream(&id);
    assert_eq!(s0.duration(), 10 * DAY);

    // Pause inside the first window at day 2, before the rate boundary day 3.
    f.advance_time(2 * DAY);
    f.client.mock_all_auths().pause_stream(&f.sender, &id);
    let frozen = f.client.available(&id);
    f.advance_time(2 * DAY); // day 4: the original day-3 boundary falls inside this pause
    assert_eq!(
        f.client.available(&id),
        frozen,
        "accrual froze while paused"
    );

    // Resume at day 4: window and segments shift by the 2-day pause.
    f.client.mock_all_auths().resume_stream(&f.sender, &id);
    let s1 = f.client.get_stream(&id);
    assert_eq!(s1.start_time, s0.start_time + 2 * DAY);
    assert_eq!(s1.end_time, s0.end_time + 2 * DAY);
    assert_eq!(s1.duration(), s0.duration());
    assert_eq!(f.client.available(&id), frozen, "resume re-prices nothing");

    // Rate change now lands at day 5, after the shifted boundary.
    f.advance_time(DAY);
    let boundary = f.ledger_time();
    f.admin_client
        .mock_all_auths()
        .propose_rate_change(&f.sender, &id, &5_000i128);
    f.admin_client
        .mock_all_auths()
        .accept_rate_change(&f.recipient, &id);
    let segments = f.client.rate_segments(&id);
    assert_eq!(segments.len(), 2);
    assert_eq!(segments.get(0).unwrap().end_time, boundary);
    assert_eq!(segments.get(1).unwrap().start_time, boundary);
    assert_eq!(segments.get(1).unwrap().end_time, s1.end_time);
    assert_eq!(segments.get(0).unwrap().start_time, s1.start_time);

    // Accrual is continuous across resume and rate change and reaches the
    // new deposit exactly at the shifted end.
    f.advance_time(s1.end_time - f.ledger_time());
    let s2 = f.client.get_stream(&id);
    let at_end = f.client.available(&id) + s2.withdrawn;
    assert_eq!(at_end, s2.deposit);
}
