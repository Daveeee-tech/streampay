//! Stream lineage planning: `split_stream` and `merge_streams` (issue #197,
//! moved from the core contract in issue #441).
//!
//! A split turns one active stream into two children; a merge turns two
//! compatible streams into one. Neither moves tokens: the escrow the core
//! contract already holds is re-assigned between stream records, so there is
//! no settlement, no refund/re-deposit and no transfer path at all. This
//! module *plans* the operation (validates, constructs the output children
//! with their schedules); the core contract's `admin_apply_lineage_split` /
//! `admin_apply_lineage_merge` setters apply the plan, and this contract
//! publishes the `SplitStream` / `MergeStream` events.
//!
//! # How value is carried
//!
//! Every operation is evaluated at one *boundary* timestamp `b`:
//!
//! * the **history** of each input — what it accrued before `b` — is carried
//!   into exactly one output as the input's rate schedule clipped at `b`
//!   ([`clip_schedule`]). A clipped segment keeps its `allocation` and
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
//! [`check_conservation`] evaluates that identity for every input and every
//! output, and requires the inputs' and outputs' sums of `withdrawn`,
//! `claimable` and `refundable` to be equal. It runs in-crate on every split and
//! merge, before anything is written; a violation aborts the call. It is a
//! defensive guard — the construction above makes it hold by design.
//!
//! The accrual math below (`elapsed_seconds_at`, `streamed_at`,
//! `segment_accrual`, `streamed_amount_at_segments`, `validate_capacity`) is
//! copied verbatim from the core contract's `stream` module: it is pure
//! arithmetic over the stream record and its schedule, and the core contract
//! keeps its own copies for the hot path.

use soroban_sdk::{Env, Vec};
use streampay_types::{
    LineageChild, RateSegment, Stream, StreamError, MAX_DURATION_SECONDS, MAX_RATE_SEGMENTS,
};

use crate::surface::{self, Branch};

/// One stream's value at the boundary, split into the three buckets of the
/// conservation identity.
#[derive(Copy, Clone, Debug, Default, Eq, PartialEq)]
pub struct ValueBreakdown {
    pub deposit: i128,
    pub withdrawn: i128,
    pub claimable: i128,
    pub refundable: i128,
}

impl ValueBreakdown {
    fn add(self, other: ValueBreakdown) -> Result<ValueBreakdown, StreamError> {
        let sum = |a: i128, b: i128| {
            a.checked_add(b)
                .ok_or_else(|| surface::reject(Branch::LineageConservationViolated))
        };
        Ok(ValueBreakdown {
            deposit: sum(self.deposit, other.deposit)?,
            withdrawn: sum(self.withdrawn, other.withdrawn)?,
            claimable: sum(self.claimable, other.claimable)?,
            refundable: sum(self.refundable, other.refundable)?,
        })
    }
}

// ------------------------------------------------------------ pure accrual math
// (copied verbatim from the core contract's `stream` module)

/// Seconds elapsed of the stream window at the given timestamp `now`.
pub fn elapsed_seconds_at(now: u64, start_time: u64, end_time: u64) -> u64 {
    if now <= start_time {
        0
    } else if now >= end_time {
        end_time - start_time
    } else {
        now - start_time
    }
}

/// Validates that `deposit * duration` — the worst-case rate multiplication —
/// fits in `u128`, so [`streamed_at`] can never overflow for this stream.
///
/// `duration` must be `>= 1` (enforced by `create_stream`).
pub fn validate_capacity(deposit: i128, duration: u64) -> Result<(), StreamError> {
    let cap = u128::MAX / (duration.max(1) as u128);
    if (deposit as u128) > cap {
        return Err(surface::reject(Branch::CapacityOverflow));
    }
    Ok(())
}

/// Pure rate computation: amount streamed after `elapsed` seconds of a
/// `duration`-second window funded with `deposit`.
///
/// Linear rate: `deposit * elapsed / duration`, floored to whole token units,
/// capped at `deposit`. Checked math throughout; returns
/// [`StreamError::MathOverflow`] rather than overflowing or panicking.
pub fn streamed_at(deposit: i128, duration: u64, elapsed: u64) -> Result<i128, StreamError> {
    if elapsed == 0 || deposit <= 0 || duration == 0 {
        return Ok(0);
    }
    let product = (deposit as u128)
        .checked_mul(elapsed as u128)
        .ok_or_else(|| surface::reject(Branch::RateProductOverflow))?;
    let streamed = (product / (duration.max(1) as u128)).min(deposit as u128);
    // `streamed <= deposit <= i128::MAX`, so the narrowing cast cannot wrap.
    Ok(streamed as i128)
}

/// Amount streamed (accrued) at reference timestamp `now`.
fn streamed_amount_at(stream: &Stream, now: u64) -> Result<i128, StreamError> {
    let elapsed = elapsed_seconds_at(now, stream.start_time, stream.end_time);
    streamed_at(stream.deposit, stream.duration(), elapsed)
}

/// Amount accrued by one rate segment at reference timestamp `now`.
///
/// The segment's own window is clamped exactly like a stream window
/// ([`elapsed_seconds_at`]), then [`streamed_at`] prices the elapsed part of it.
pub fn segment_accrual(segment: &RateSegment, now: u64) -> Result<i128, StreamError> {
    streamed_at(
        segment.allocation,
        segment.basis_seconds.max(1),
        elapsed_seconds_at(now, segment.start_time, segment.end_time),
    )
}

/// Amount streamed (accrued) at `now` under a piecewise rate schedule.
///
/// `segments` empty means "never renegotiated" and takes the single-window path
/// unchanged: same function, same rounding, no storage read. Otherwise the
/// accrual is the sum of [`segment_accrual`] over the schedule, whose windows
/// partition `[start_time, end_time)` — so the total is bounded by `deposit` and
/// is monotonic in `now`.
pub fn streamed_amount_at_segments(
    stream: &Stream,
    now: u64,
    segments: &Vec<RateSegment>,
) -> Result<i128, StreamError> {
    if segments.is_empty() {
        return streamed_amount_at(stream, now);
    }
    let mut total: i128 = 0;
    let mut index = 0;
    while index < segments.len() {
        // `index < segments.len()`, so this is a defensive bound check only.
        let segment = segments.get(index).ok_or(StreamError::MathOverflow)?;
        total = total
            .checked_add(segment_accrual(&segment, now)?)
            .ok_or_else(|| surface::reject(Branch::RateSegmentSumOverflow))?;
        index += 1;
    }
    Ok(total)
}

// ------------------------------------------------------------ lineage planning

/// Accrued amount of `stream` under `segments` at `at`.
fn accrued(stream: &Stream, segments: &Vec<RateSegment>, at: u64) -> Result<i128, StreamError> {
    streamed_amount_at_segments(stream, at, segments)
}

/// [`ValueBreakdown`] of an *active* stream at `at`.
pub fn breakdown_at(
    stream: &Stream,
    segments: &Vec<RateSegment>,
    at: u64,
) -> Result<ValueBreakdown, StreamError> {
    let streamed = accrued(stream, segments, at)?;
    let violated = || surface::reject(Branch::LineageConservationViolated);
    let claimable = streamed
        .checked_sub(stream.withdrawn)
        .ok_or_else(violated)?;
    let refundable = stream.deposit.checked_sub(streamed).ok_or_else(violated)?;
    if claimable < 0 || refundable < 0 {
        return Err(violated());
    }
    Ok(ValueBreakdown {
        deposit: stream.deposit,
        withdrawn: stream.withdrawn,
        claimable,
        refundable,
    })
}

/// Checks the conservation identity per stream and across the operation.
///
/// Returns the (equal) totals so callers and tests can report them.
pub fn check_conservation(
    inputs: &[&LineageChild],
    outputs: &[&LineageChild],
    at: u64,
) -> Result<ValueBreakdown, StreamError> {
    let total = |set: &[&LineageChild]| -> Result<ValueBreakdown, StreamError> {
        let mut sum = ValueBreakdown::default();
        for p in set {
            let b = breakdown_at(&p.stream, &p.segments, at)?;
            // Per-stream identity: deposit == withdrawn + claimable + refundable.
            let parts = b
                .withdrawn
                .checked_add(b.claimable)
                .and_then(|x| x.checked_add(b.refundable));
            if parts != Some(b.deposit) {
                return Err(surface::reject(Branch::LineageConservationViolated));
            }
            sum = sum.add(b)?;
        }
        Ok(sum)
    };
    let before = total(inputs)?;
    let after = total(outputs)?;
    if before != after {
        return Err(surface::reject(Branch::LineageConservationViolated));
    }
    Ok(after)
}

/// The stream's schedule with its single-window formula made explicit, so
/// every stream can be treated as a list of segments.
fn explicit_schedule(env: &Env, s: &Stream, segments: &Vec<RateSegment>) -> Vec<RateSegment> {
    if !segments.is_empty() {
        return segments.clone();
    }
    let mut head = Vec::new(env);
    head.push_back(RateSegment {
        start_time: s.start_time,
        end_time: s.end_time,
        allocation: s.deposit,
        basis_seconds: s.duration(),
    });
    head
}

/// The part of a schedule that lies before `boundary`. Each kept segment keeps
/// its `allocation` and `basis_seconds`, so it accrues exactly what it did
/// before, at every timestamp up to `boundary`.
fn clip_schedule(
    env: &Env,
    s: &Stream,
    segments: &Vec<RateSegment>,
    boundary: u64,
) -> Vec<RateSegment> {
    let mut kept = Vec::new(env);
    for seg in explicit_schedule(env, s, segments).iter() {
        if seg.start_time >= boundary {
            continue;
        }
        let end_time = seg.end_time.min(boundary);
        if end_time <= seg.start_time {
            continue;
        }
        kept.push_back(RateSegment {
            start_time: seg.start_time,
            end_time,
            allocation: seg.allocation,
            basis_seconds: seg.basis_seconds,
        });
    }
    kept
}

/// Builds an output stream: `history` (clipped segments) plus one tail window
/// `[boundary, end_time)` carrying `tail` tokens.
#[allow(clippy::too_many_arguments)]
fn build_output(
    template: &Stream,
    id: u64,
    start_time: u64,
    end_time: u64,
    history: Vec<RateSegment>,
    history_accrued: i128,
    withdrawn: i128,
    boundary: u64,
    tail: i128,
) -> Result<LineageChild, StreamError> {
    let tail_seconds = end_time - boundary;
    validate_capacity(tail, tail_seconds)?;
    let deposit = history_accrued
        .checked_add(tail)
        .ok_or_else(|| surface::reject(Branch::LineageConservationViolated))?;
    validate_capacity(deposit, end_time - start_time)?;

    let mut stream = template.clone();
    stream.id = id;
    stream.deposit = deposit;
    stream.withdrawn = withdrawn;
    stream.start_time = start_time;
    stream.end_time = end_time;

    let mut segments = history;
    let tail_segment = RateSegment {
        start_time: boundary,
        end_time,
        allocation: tail,
        basis_seconds: tail_seconds,
    };
    if segments.is_empty() && boundary == start_time {
        // A fresh window that starts at the stream's own start: the plain
        // single-window formula prices it identically, so store no schedule.
    } else {
        if segments.len() >= MAX_RATE_SEGMENTS {
            return Err(surface::reject(Branch::RateSegmentLimitReached));
        }
        segments.push_back(tail_segment);
    }
    Ok(LineageChild { stream, segments })
}

/// Plans a split of `parent` at `boundary` into two children.
///
/// The first child carries the parent's history (its accrued amount and its
/// cumulative `withdrawn`) plus `first_remaining` of the unaccrued remainder
/// over `[boundary, first_end)`; the second child carries the rest of the
/// remainder over `[boundary, second_end)`. Both keep the parent's
/// `start_time`, parties, token, cancelability and oracle flag.
#[allow(clippy::too_many_arguments)]
pub fn plan_split(
    env: &Env,
    parent: &LineageChild,
    boundary: u64,
    first_id: u64,
    first_remaining: i128,
    first_end: u64,
    second_id: u64,
    second_end: u64,
) -> Result<(LineageChild, LineageChild), StreamError> {
    let p = &parent.stream;
    if boundary >= p.end_time {
        return Err(surface::reject(Branch::LineageWindowElapsed));
    }
    if first_end < p.end_time || second_end < p.end_time {
        return Err(surface::reject(Branch::SplitEndBeforeParent));
    }
    if first_end - p.start_time > MAX_DURATION_SECONDS
        || second_end - p.start_time > MAX_DURATION_SECONDS
    {
        return Err(surface::reject(Branch::SplitDurationTooLong));
    }
    let history_accrued = accrued(p, &parent.segments, boundary)?;
    let remaining = p
        .deposit
        .checked_sub(history_accrued)
        .ok_or_else(|| surface::reject(Branch::LineageConservationViolated))?;
    if first_remaining <= 0 || first_remaining >= remaining {
        return Err(surface::reject(Branch::SplitAllocationOutOfRange));
    }
    let second_remaining = remaining - first_remaining;

    let first = build_output(
        p,
        first_id,
        p.start_time,
        first_end,
        clip_schedule(env, p, &parent.segments, boundary),
        history_accrued,
        p.withdrawn,
        boundary,
        first_remaining,
    )?;
    let second = build_output(
        p,
        second_id,
        p.start_time,
        second_end,
        Vec::new(env),
        0,
        0,
        boundary,
        second_remaining,
    )?;
    check_conservation(&[parent], &[&first, &second], boundary)?;
    Ok((first, second))
}

/// Whether two streams may be merged (everything but their windows and
/// amounts must match).
pub fn mergeable(a: &Stream, b: &Stream) -> bool {
    a.sender == b.sender
        && a.recipient == b.recipient
        && a.token == b.token
        && a.status == b.status
        && a.cancelable == b.cancelable
        && a.uses_oracle() == b.uses_oracle()
}

/// Plans the merge of `first` and `second` at `boundary` into one stream.
///
/// The merged stream starts at the earlier start, carries both histories and
/// the sum of both `withdrawn`, and streams the sum of both remainders over
/// `[boundary, min(end_a, end_b))`: the summed rate, plus the longer stream's
/// surplus re-allocated into the shared window rather than truncated.
pub fn plan_merge(
    env: &Env,
    first: &LineageChild,
    second: &LineageChild,
    boundary: u64,
    merged_id: u64,
) -> Result<LineageChild, StreamError> {
    let a = &first.stream;
    let b = &second.stream;
    let end_time = a.end_time.min(b.end_time);
    if boundary >= end_time {
        return Err(surface::reject(Branch::LineageWindowElapsed));
    }
    let start_time = a.start_time.min(b.start_time);

    let accrued_a = accrued(a, &first.segments, boundary)?;
    let accrued_b = accrued(b, &second.segments, boundary)?;
    let overflow = || surface::reject(Branch::LineageConservationViolated);
    let history_accrued = accrued_a.checked_add(accrued_b).ok_or_else(overflow)?;
    let remaining = a
        .deposit
        .checked_sub(accrued_a)
        .and_then(|x| b.deposit.checked_sub(accrued_b)?.checked_add(x))
        .ok_or_else(overflow)?;
    let withdrawn = a.withdrawn.checked_add(b.withdrawn).ok_or_else(overflow)?;

    let mut history = clip_schedule(env, a, &first.segments, boundary);
    for seg in clip_schedule(env, b, &second.segments, boundary).iter() {
        history.push_back(seg);
    }

    let merged = build_output(
        a,
        merged_id,
        start_time,
        end_time,
        history,
        history_accrued,
        withdrawn,
        boundary,
        remaining,
    )?;
    check_conservation(&[first, second], &[&merged], boundary)?;
    Ok(merged)
}
