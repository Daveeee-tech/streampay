//! Vesting schedule templates (issue #790).
//!
//! Stores and validates `VestingTemplate` presets (cliff-then-linear, graded,
//! and stepped-tranche) in `stream-admin` to preserve core Wasm headroom, and
//! instantiates them into core's existing `RateSegment` machinery so all
//! accrual, withdrawal, and cancellation math uses a single execution path.

use soroban_sdk::{contracttype, Env, Vec};
use streampay_types::{
    RateSegment, StreamError, VestingKind, VestingScheduleDescriptor, VestingTemplate,
    MAX_DURATION_SECONDS, MAX_RATE_SEGMENTS, VESTING_BPS_DENOMINATOR,
};

const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum VestingDataKey {
    LatestVestingTemplateVersion(u32),
    VestingTemplate(u32, u32),
}

pub fn get_latest_vesting_template_version(env: &Env, template_id: u32) -> u32 {
    env.storage()
        .instance()
        .get(&VestingDataKey::LatestVestingTemplateVersion(template_id))
        .unwrap_or(0)
}

pub fn get_vesting_template(env: &Env, template_id: u32, version: u32) -> Option<VestingTemplate> {
    let key = VestingDataKey::VestingTemplate(template_id, version);
    let val = env
        .storage()
        .persistent()
        .get::<VestingDataKey, VestingTemplate>(&key);
    if val.is_some() {
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    }
    val
}

pub fn validate_descriptor(
    duration: u64,
    desc: &VestingScheduleDescriptor,
) -> Result<(), StreamError> {
    if duration == 0 || duration > MAX_DURATION_SECONDS {
        return Err(StreamError::TemplateValidationFailed);
    }
    match desc.kind {
        VestingKind::CliffLinear => {
            if desc.cliff_seconds == 0
                || desc.cliff_seconds >= duration
                || desc.cliff_weight_bps > VESTING_BPS_DENOMINATOR
            {
                return Err(StreamError::TemplateValidationFailed);
            }
        }
        VestingKind::Graded => {
            if desc.step_count < 2
                || desc.step_count > MAX_RATE_SEGMENTS
                || desc.interval_seconds == 0
            {
                return Err(StreamError::TemplateValidationFailed);
            }
            let steps_span = (desc.step_count as u64)
                .checked_mul(desc.interval_seconds)
                .ok_or(StreamError::MathOverflow)?;
            let total_span = desc
                .cliff_seconds
                .checked_add(steps_span)
                .ok_or(StreamError::MathOverflow)?;
            if total_span != duration {
                return Err(StreamError::TemplateValidationFailed);
            }
        }
        VestingKind::SteppedTranche => {
            let n = desc.tranche_weights.len();
            if n == 0 || n > MAX_RATE_SEGMENTS || desc.cliff_seconds >= duration {
                return Err(StreamError::TemplateValidationFailed);
            }
            let span = duration
                .checked_sub(desc.cliff_seconds)
                .ok_or(StreamError::TemplateValidationFailed)?;
            if desc.interval_seconds > 0 {
                let steps_span = (n as u64)
                    .checked_mul(desc.interval_seconds)
                    .ok_or(StreamError::MathOverflow)?;
                if steps_span != span {
                    return Err(StreamError::TemplateValidationFailed);
                }
            } else if span < n as u64 {
                return Err(StreamError::TemplateValidationFailed);
            }
            let mut sum_bps: u32 = 0;
            let mut i: u32 = 0;
            while i < n {
                let w = desc
                    .tranche_weights
                    .get(i)
                    .ok_or(StreamError::TemplateValidationFailed)?;
                if w == 0 {
                    return Err(StreamError::TemplateValidationFailed);
                }
                sum_bps = sum_bps
                    .checked_add(w)
                    .ok_or(StreamError::TemplateValidationFailed)?;
                i += 1;
            }
            if sum_bps != VESTING_BPS_DENOMINATOR {
                return Err(StreamError::TemplateValidationFailed);
            }
        }
    }
    Ok(())
}

pub fn build_segments(
    env: &Env,
    deposit: i128,
    start_time: u64,
    duration: u64,
    desc: &VestingScheduleDescriptor,
) -> Result<Vec<RateSegment>, StreamError> {
    if deposit <= 0 {
        return Err(StreamError::ZeroAmount);
    }
    validate_descriptor(duration, desc)?;

    let mut segments = Vec::new(env);
    let end_time = start_time
        .checked_add(duration)
        .ok_or(StreamError::MathOverflow)?;

    match desc.kind {
        VestingKind::CliffLinear => {
            let cliff_at = start_time
                .checked_add(desc.cliff_seconds)
                .ok_or(StreamError::MathOverflow)?;
            let cliff_alloc = deposit
                .checked_mul(desc.cliff_weight_bps as i128)
                .ok_or(StreamError::MathOverflow)?
                / (VESTING_BPS_DENOMINATOR as i128);
            let tail_alloc = deposit
                .checked_sub(cliff_alloc)
                .ok_or(StreamError::MathOverflow)?;

            if cliff_alloc > 0 {
                segments.push_back(RateSegment {
                    start_time: cliff_at.saturating_sub(1),
                    end_time: cliff_at,
                    allocation: cliff_alloc,
                    basis_seconds: 1,
                });
            }
            if tail_alloc > 0 {
                segments.push_back(RateSegment {
                    start_time: cliff_at,
                    end_time,
                    allocation: tail_alloc,
                    basis_seconds: duration - desc.cliff_seconds,
                });
            }
        }
        VestingKind::Graded => {
            let n = desc.step_count;
            let per_step = deposit / (n as i128);
            let mut allocated: i128 = 0;
            let mut i: u32 = 0;
            while i < n {
                let alloc = if i + 1 == n {
                    deposit
                        .checked_sub(allocated)
                        .ok_or(StreamError::MathOverflow)?
                } else {
                    per_step
                };
                allocated = allocated
                    .checked_add(alloc)
                    .ok_or(StreamError::MathOverflow)?;
                let t_end = start_time
                    .checked_add(desc.cliff_seconds)
                    .and_then(|t| t.checked_add(((i + 1) as u64) * desc.interval_seconds))
                    .ok_or(StreamError::MathOverflow)?;
                segments.push_back(RateSegment {
                    start_time: t_end.saturating_sub(1),
                    end_time: t_end,
                    allocation: alloc,
                    basis_seconds: 1,
                });
                i += 1;
            }
        }
        VestingKind::SteppedTranche => {
            let n = desc.tranche_weights.len();
            let span = duration - desc.cliff_seconds;
            let step_dur = if desc.interval_seconds > 0 {
                desc.interval_seconds
            } else {
                span / (n as u64)
            };
            let mut allocated: i128 = 0;
            let mut i: u32 = 0;
            while i < n {
                let w = desc
                    .tranche_weights
                    .get(i)
                    .ok_or(StreamError::TemplateValidationFailed)?;
                let alloc = if i + 1 == n {
                    deposit
                        .checked_sub(allocated)
                        .ok_or(StreamError::MathOverflow)?
                } else {
                    deposit
                        .checked_mul(w as i128)
                        .ok_or(StreamError::MathOverflow)?
                        / (VESTING_BPS_DENOMINATOR as i128)
                };
                allocated = allocated
                    .checked_add(alloc)
                    .ok_or(StreamError::MathOverflow)?;
                let t_end = if i + 1 == n {
                    end_time
                } else {
                    start_time
                        .checked_add(desc.cliff_seconds)
                        .and_then(|t| t.checked_add(((i + 1) as u64) * step_dur))
                        .ok_or(StreamError::MathOverflow)?
                };
                segments.push_back(RateSegment {
                    start_time: t_end.saturating_sub(1),
                    end_time: t_end,
                    allocation: alloc,
                    basis_seconds: 1,
                });
                i += 1;
            }
        }
    }

    Ok(segments)
}

pub fn approve_vesting_template(
    env: &Env,
    template_id: u32,
    version: u32,
    mut template: VestingTemplate,
) -> Result<(), StreamError> {
    let latest = get_latest_vesting_template_version(env, template_id);
    if version <= latest {
        return Err(StreamError::TemplateAlreadyApproved);
    }
    if version != latest + 1 {
        return Err(StreamError::TemplateVersionMismatch);
    }
    if template.min_deposit <= 0 || template.max_deposit < template.min_deposit {
        return Err(StreamError::TemplateValidationFailed);
    }
    validate_descriptor(template.duration, &template.schedule)?;

    template.id = template_id;
    template.version = version;
    template.created_at = env.ledger().timestamp();

    let key = VestingDataKey::VestingTemplate(template_id, version);
    env.storage().persistent().set(&key, &template);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    env.storage().instance().set(
        &VestingDataKey::LatestVestingTemplateVersion(template_id),
        &version,
    );
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    Ok(())
}

pub fn validate_instantiation(
    env: &Env,
    template_id: u32,
    version: u32,
    deposit: i128,
    start_time: u64,
) -> Result<(VestingTemplate, Vec<RateSegment>), StreamError> {
    let template =
        get_vesting_template(env, template_id, version).ok_or(StreamError::TemplateNotFound)?;
    if deposit < template.min_deposit || deposit > template.max_deposit {
        return Err(StreamError::TemplateValidationFailed);
    }
    let segments = build_segments(
        env,
        deposit,
        start_time,
        template.duration,
        &template.schedule,
    )?;
    Ok((template, segments))
}
