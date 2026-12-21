//! Reusable, versioned stream templates approved by governance.
//!
//! Moved from the core contract (core Wasm-size budget): template storage,
//! approval validation, deprecation flags, and instantiation lineage live
//! here; instantiation creates the stream in the core contract through
//! `create_stream_with_oracle` and records the lineage here. Integrators
//! instantiate approved templates (rate/duration/policy presets) without
//! repeated parameter validation, creating auditable stream shapes while
//! preserving lineage and value conservation.

use soroban_sdk::{contracttype, Env, Vec};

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
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "Explicit pre-upgrade `(old_id, old_version)` -> `(new_id, new_version)` mapping (persistent)."
    )]
    TemplateVersionMapping(u32, u32),
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = "Explicit lineage-preserving mapping from a pre-upgrade `(old_id, old_version)` to `(new_id, new_version)`."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateVersionMap {
    pub old_id: u32,
    pub old_version: u32,
    pub new_id: u32,
    pub new_version: u32,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = "Single template migration record combining its explicit version map, payload, and deprecation flag."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateMigrationEntry {
    pub map: TemplateVersionMap,
    pub template: StreamTemplate,
    pub deprecated: bool,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = "Summary returned by an idempotent template migration batch."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateMigrationSummary {
    pub templates_migrated: u32,
    pub templates_skipped: u32,
    pub lineage_migrated: u32,
    pub lineage_skipped: u32,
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

/// Returns the mapped `(new_id, new_version)` for a pre-upgrade `(old_id, old_version)`, if any.
pub fn resolve_template_mapping(env: &Env, old_id: u32, old_version: u32) -> Option<(u32, u32)> {
    env.storage()
        .persistent()
        .get(&TemplateDataKey::TemplateVersionMapping(
            old_id,
            old_version,
        ))
}

/// Idempotent, resumable batch migration of versioned templates and stream->template
/// lineage pointers across a contract upgrade (#794).
///
/// - Never silently renumbers: every `(old_id, old_version)` must map explicitly to
///   `(new_id, new_version)` and conflicting remaps fail with `TemplateVersionMismatch`.
/// - Never overwrites an already-approved template at `(new_id, new_version)` (handles
///   both resumed partial migrations and templates approved during the migration window).
/// - Preserves version gaps by advancing `LatestTemplateVersion(new_id)` to the maximum
///   seen version without requiring contiguous source versions.
pub fn migrate_templates_batch(
    env: &Env,
    entries: Vec<TemplateMigrationEntry>,
    stream_ids: Vec<u64>,
) -> Result<TemplateMigrationSummary, StreamError> {
    if entries.len() > 64 || stream_ids.len() > 256 {
        return Err(surface::reject(Branch::TemplateValidationFailed));
    }
    // Pre-validate whole batch + reject chained/cyclic mappings so re-runs converge.
    for entry in entries.iter() {
        let m = entry.map;
        if m.old_version == 0 || m.new_version == 0 {
            return Err(surface::reject(Branch::TemplateVersionMismatch));
        }
        if !((entry.template.id == m.old_id && entry.template.version == m.old_version)
            || (entry.template.id == m.new_id && entry.template.version == m.new_version))
        {
            return Err(surface::reject(Branch::TemplateVersionMismatch));
        }
        if entry.template.duration == 0
            || entry.template.min_deposit / entry.template.duration as i128 <= 0
        {
            return Err(surface::reject(Branch::TemplateRateInvalid));
        }
        if resolve_template_mapping(env, m.new_id, m.new_version).is_some()
            && (m.old_id, m.old_version) != (m.new_id, m.new_version)
        {
            return Err(surface::reject(Branch::TemplateVersionMismatch));
        }
        for other in entries.iter() {
            if (other.map.old_id, other.map.old_version) == (m.new_id, m.new_version)
                && (m.old_id, m.old_version) != (m.new_id, m.new_version)
            {
                return Err(surface::reject(Branch::TemplateVersionMismatch));
            }
        }
    }
    let mut templates_migrated: u32 = 0;
    let mut templates_skipped: u32 = 0;
    let mut lineage_migrated: u32 = 0;
    let mut lineage_skipped: u32 = 0;

    for entry in entries.iter() {
        let m = entry.map;
        if m.new_version == 0 {
            return Err(surface::reject(Branch::TemplateVersionMismatch));
        }
        let mut tpl = entry.template;
        if tpl.duration == 0
            || tpl.duration > MAX_DURATION_SECONDS
            || tpl.min_deposit <= 0
            || tpl.max_deposit < tpl.min_deposit
        {
            return Err(surface::reject(Branch::TemplateValidationFailed));
        }

        let map_key = TemplateDataKey::TemplateVersionMapping(m.old_id, m.old_version);
        let target = (m.new_id, m.new_version);
        if let Some(existing) = env.storage().persistent().get::<_, (u32, u32)>(&map_key) {
            if existing != target {
                return Err(surface::reject(Branch::TemplateVersionMismatch));
            }
        } else {
            env.storage().persistent().set(&map_key, &target);
            env.storage().persistent().extend_ttl(
                &map_key,
                TTL_THRESHOLD_LEDGERS,
                TTL_EXTEND_LEDGERS,
            );
        }

        let tpl_key = TemplateDataKey::Template(m.new_id, m.new_version);
        if let Some(existing_tpl) = get_template(env, m.new_id, m.new_version) {
            let mut expected = tpl.clone();
            expected.id = m.new_id;
            expected.version = m.new_version;
            expected.created_at = existing_tpl.created_at;
            if existing_tpl != expected
                || is_template_deprecated(env, m.new_id, m.new_version) != entry.deprecated
            {
                return Err(surface::reject(Branch::TemplateVersionMismatch));
            }
            let latest = get_latest_template_version(env, m.new_id);
            if m.new_version > latest {
                env.storage().instance().set(
                    &TemplateDataKey::LatestTemplateVersion(m.new_id),
                    &m.new_version,
                );
            }
            templates_skipped = templates_skipped.saturating_add(1);
        } else {
            tpl.id = m.new_id;
            tpl.version = m.new_version;
            env.storage().persistent().set(&tpl_key, &tpl);
            env.storage().persistent().extend_ttl(
                &tpl_key,
                TTL_THRESHOLD_LEDGERS,
                TTL_EXTEND_LEDGERS,
            );

            if entry.deprecated {
                set_template_deprecated(env, m.new_id, m.new_version, true);
            }

            let latest = get_latest_template_version(env, m.new_id);
            if m.new_version > latest {
                env.storage().instance().set(
                    &TemplateDataKey::LatestTemplateVersion(m.new_id),
                    &m.new_version,
                );
                env.storage()
                    .instance()
                    .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
            }
            templates_migrated = templates_migrated.saturating_add(1);
        }
    }

    for stream_id in stream_ids.iter() {
        let Some(lineage) = get_stream_lineage(env, stream_id) else {
            lineage_skipped = lineage_skipped.saturating_add(1);
            continue;
        };
        let Some((new_id, new_version)) =
            resolve_template_mapping(env, lineage.template_id, lineage.version)
        else {
            lineage_skipped = lineage_skipped.saturating_add(1);
            continue;
        };
        if lineage.template_id == new_id && lineage.version == new_version {
            lineage_skipped = lineage_skipped.saturating_add(1);
            continue;
        }
        if get_template(env, new_id, new_version).is_none() {
            return Err(surface::reject(Branch::TemplateNotFound));
        }
        record_lineage(env, stream_id, new_id, new_version);
        lineage_migrated = lineage_migrated.saturating_add(1);
    }

    Ok(TemplateMigrationSummary {
        templates_migrated,
        templates_skipped,
        lineage_migrated,
        lineage_skipped,
    })
}

/// Verifies that every provided `stream_id` has a recorded lineage pointer
/// whose `(template_id, version)` resolves to an existing template in storage.
pub fn verify_template_lineage(env: &Env, stream_ids: Vec<u64>) -> bool {
    if stream_ids.is_empty() {
        return false;
    }
    for stream_id in stream_ids.iter() {
        let Some(lineage) = get_stream_lineage(env, stream_id) else {
            return false;
        };
        if get_template(env, lineage.template_id, lineage.version).is_none() {
            return false;
        }
        if let Some(target) = resolve_template_mapping(env, lineage.template_id, lineage.version) {
            if target != (lineage.template_id, lineage.version) {
                return false;
            }
        }
    }
    true
}
