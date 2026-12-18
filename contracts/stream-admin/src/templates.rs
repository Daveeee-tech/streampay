//! Reusable, versioned stream templates approved by governance.
//!
//! Moved from the core contract (core Wasm-size budget): template storage,
//! approval validation, deprecation flags, and instantiation lineage live
//! here; instantiation creates the stream in the core contract through
//! `create_stream_with_oracle` and records the lineage here. Integrators
//! instantiate approved templates (rate/duration/policy presets) without
//! repeated parameter validation, creating auditable stream shapes while
//! preserving lineage and value conservation.

use soroban_sdk::{contracttype, Env};

use crate::events::TemplateApproved;
use crate::surface::{self, Branch};
use streampay_types::{
    StreamError, StreamPolicy, StreamTemplate, TemplateLineage, MAX_DURATION_SECONDS,
};

const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

/// Storage keys for the template surface (admin contract).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TemplateDataKey {
    /// Versioned stream template (persistent storage).
    Template(u32, u32),
    /// Highest approved version for template id (instance storage).
    LatestTemplateVersion(u32),
    /// Lineage linking stream id to template id and version (persistent).
    StreamTemplateLineage(u64),
    /// Whether a template version has been deprecated/superseded (persistent).
    TemplateDeprecated(u32, u32),
}

/// Returns the highest approved version for `template_id`, or 0 if none.
pub fn get_latest_template_version(env: &Env, template_id: u32) -> u32 {
    env.storage()
        .instance()
        .get(&TemplateDataKey::LatestTemplateVersion(template_id))
        .unwrap_or(0)
}

/// Returns the template for (`template_id`, `version`), if approved.
pub fn get_template(env: &Env, template_id: u32, version: u32) -> Option<StreamTemplate> {
    env.storage()
        .persistent()
        .get(&TemplateDataKey::Template(template_id, version))
}

/// Pure validation of stream creation arguments against policy floors and
/// ceilings, mirroring the core contract's `policy::validate_stream_args`
/// (the policy itself is read from the core contract, where it is stored).
fn validate_stream_args(
    policy: Option<&StreamPolicy>,
    deposit: i128,
    duration: u64,
) -> Result<(), StreamError> {
    if let Some(p) = policy {
        if p.min_deposit > 0 && deposit < p.min_deposit {
            return Err(surface::reject(Branch::PolicyDepositBelowFloor));
        }
        if p.min_duration > 0 && duration < p.min_duration {
            return Err(surface::reject(Branch::PolicyDurationBelowFloor));
        }
        if p.max_duration > 0 && duration > p.max_duration {
            return Err(surface::reject(Branch::PolicyDurationAboveCeiling));
        }
        let rate = deposit / (duration.max(1) as i128);
        if p.min_rate > 0 && rate < p.min_rate {
            return Err(surface::reject(Branch::PolicyRateBelowFloor));
        }
        if p.max_rate > 0 && rate > p.max_rate {
            return Err(surface::reject(Branch::PolicyRateAboveCeiling));
        }
    }
    Ok(())
}

/// Approves a new template or template version. The caller has already been
/// authorized as governor by the entrypoint; `policy` is the core
/// contract's effective stream policy for the template's token.
pub fn approve_template(
    env: &Env,
    template_id: u32,
    version: u32,
    mut template: StreamTemplate,
    policy: Option<StreamPolicy>,
) -> Result<(), StreamError> {
    let latest = get_latest_template_version(env, template_id);
    if version <= latest {
        return Err(surface::reject(Branch::TemplateAlreadyApproved));
    }
    if version != latest + 1 {
        return Err(surface::reject(Branch::TemplateVersionMismatch));
    }

    if template.duration == 0 || template.duration > MAX_DURATION_SECONDS {
        return Err(surface::reject(Branch::TemplateValidationFailed));
    }
    if template.min_deposit <= 0 || template.max_deposit < template.min_deposit {
        return Err(surface::reject(Branch::TemplateValidationFailed));
    }

    // Check policy floors/ceilings
    let rate = template.min_deposit / template.duration as i128;
    if rate <= 0 {
        return Err(surface::reject(Branch::TemplateRateInvalid));
    }
    validate_stream_args(policy.as_ref(), template.min_deposit, template.duration)?;

    template.id = template_id;
    template.version = version;
    template.created_at = env.ledger().timestamp();

    let key = TemplateDataKey::Template(template_id, version);
    env.storage().persistent().set(&key, &template);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    env.storage().instance().set(
        &TemplateDataKey::LatestTemplateVersion(template_id),
        &version,
    );
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);

    TemplateApproved {
        template_id,
        version,
        token: template.token,
        duration: template.duration,
    }
    .publish(env);

    Ok(())
}

/// Records the template lineage for an instantiated stream.
pub fn record_lineage(env: &Env, stream_id: u64, template_id: u32, version: u32) {
    let lineage = TemplateLineage {
        template_id,
        version,
    };
    let key = TemplateDataKey::StreamTemplateLineage(stream_id);
    env.storage().persistent().set(&key, &lineage);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

/// Returns the template lineage for a stream, if instantiated from a template.
pub fn get_stream_lineage(env: &Env, stream_id: u64) -> Option<TemplateLineage> {
    env.storage()
        .persistent()
        .get(&TemplateDataKey::StreamTemplateLineage(stream_id))
}

/// Returns true when (`template_id`, `version`) has been marked deprecated/superseded.
pub fn is_template_deprecated(env: &Env, template_id: u32, version: u32) -> bool {
    env.storage()
        .persistent()
        .get(&TemplateDataKey::TemplateDeprecated(template_id, version))
        .unwrap_or(false)
}

/// Marks (`template_id`, `version`) as deprecated/active.
/// Existing streams' lineage and withdrawal/refund paths are untouched.
pub fn set_template_deprecated(env: &Env, template_id: u32, version: u32, deprecated: bool) {
    let key = TemplateDataKey::TemplateDeprecated(template_id, version);
    if deprecated {
        env.storage().persistent().set(&key, &true);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
    } else {
        env.storage().persistent().remove(&key);
    }
}
