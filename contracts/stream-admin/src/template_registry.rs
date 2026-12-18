//! Versioned template registry with deprecation, supersession, and paginated discovery (#788).
//!
//! Stores lifecycle metadata (`active`, `deprecated`, `superseded`, `superseded_by`,
//! `deprecated_at`, `reason_hash`) in `contracts/stream-admin` to keep the core
//! `contracts/streaming-payments` contract within its Wasm size budget.
//! Deprecation/supersession updates core's minimal `TemplateDeprecated` flag so
//! new instantiations are blocked while existing streams and their lineage
//! remain completely untouched (anti-brick invariant).

use soroban_sdk::{contracttype, Address, BytesN, Env, Vec};

use crate::events::{TemplateDeprecated, TemplateRegistered, TemplateSuperseded};
use crate::surface::{self, Branch};
use streampay_types::StreamError;

const TTL_THRESHOLD_LEDGERS: u32 = 200_000;
const TTL_EXTEND_LEDGERS: u32 = 500_000;

/// Maximum entries returned by a single `list_templates` call.
pub const MAX_TEMPLATE_PAGE_LIMIT: u32 = 50;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TemplateStatus {
    Active = 0,
    Deprecated = 1,
    Superseded = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateRegistryEntry {
    pub template_id: u32,
    pub version: u32,
    pub status: TemplateStatus,
    pub superseded_by: Option<u32>,
    pub deprecated_at: Option<u64>,
    pub reason_hash: Option<BytesN<32>>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplatePage {
    pub entries: Vec<TemplateRegistryEntry>,
    pub next_cursor: Option<u32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TemplateRegistryKey {
    Entry(u32, u32),
    Count,
    At(u32),
}

fn extend_persistent(env: &Env, key: &TemplateRegistryKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

fn ensure_registered_index(env: &Env, template_id: u32, version: u32) {
    let key = TemplateRegistryKey::Entry(template_id, version);
    if env.storage().persistent().has(&key) {
        return;
    }
    let count: u32 = env
        .storage()
        .instance()
        .get(&TemplateRegistryKey::Count)
        .unwrap_or(0);
    let at_key = TemplateRegistryKey::At(count);
    env.storage()
        .persistent()
        .set(&at_key, &(template_id, version));
    extend_persistent(env, &at_key);
    env.storage()
        .instance()
        .set(&TemplateRegistryKey::Count, &(count + 1));
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_LEDGERS);
}

pub fn get_template_status(
    env: &Env,
    template_id: u32,
    version: u32,
) -> Option<TemplateRegistryEntry> {
    env.storage()
        .persistent()
        .get(&TemplateRegistryKey::Entry(template_id, version))
}

pub fn register_template(
    env: &Env,
    template_id: u32,
    version: u32,
) -> Result<TemplateRegistryEntry, StreamError> {
    let key = TemplateRegistryKey::Entry(template_id, version);
    if env.storage().persistent().has(&key) {
        return Err(surface::reject(Branch::TemplateRegistryInvalid));
    }

    ensure_registered_index(env, template_id, version);
    let entry = TemplateRegistryEntry {
        template_id,
        version,
        status: TemplateStatus::Active,
        superseded_by: None,
        deprecated_at: None,
        reason_hash: None,
    };
    env.storage().persistent().set(&key, &entry);
    extend_persistent(env, &key);

    TemplateRegistered {
        template_id,
        version,
    }
    .publish(env);

    Ok(entry)
}

fn mark_core_deprecated(
    env: &Env,
    core: &Address,
    template_id: u32,
    version: u32,
    deprecated: bool,
) -> Result<(), StreamError> {
    let admin_address = env.current_contract_address();
    match crate::CoreClient::new(env, core).try_admin_set_template_deprecated(
        &admin_address,
        &template_id,
        &version,
        &deprecated,
    ) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => panic!("core admin_set_template_deprecated return conversion failed"),
        Err(Ok(e)) => Err(e),
        Err(Err(_)) => panic!("core admin_set_template_deprecated invocation failed"),
    }
}

pub fn deprecate_template(
    env: &Env,
    core: &Address,
    template_id: u32,
    version: u32,
    reason_hash: Option<BytesN<32>>,
) -> Result<TemplateRegistryEntry, StreamError> {
    let key = TemplateRegistryKey::Entry(template_id, version);
    let mut entry = get_template_status(env, template_id, version).unwrap_or_else(|| {
        ensure_registered_index(env, template_id, version);
        TemplateRegistryEntry {
            template_id,
            version,
            status: TemplateStatus::Active,
            superseded_by: None,
            deprecated_at: None,
            reason_hash: None,
        }
    });

    if entry.status != TemplateStatus::Active {
        return Err(surface::reject(Branch::TemplateRegistryInvalid));
    }

    mark_core_deprecated(env, core, template_id, version, true)?;

    let now = env.ledger().timestamp();
    entry.status = TemplateStatus::Deprecated;
    entry.deprecated_at = Some(now);
    entry.reason_hash = reason_hash.clone();

    env.storage().persistent().set(&key, &entry);
    extend_persistent(env, &key);

    TemplateDeprecated {
        template_id,
        version,
        deprecated_at: now,
        reason_hash,
    }
    .publish(env);

    Ok(entry)
}

pub fn supersede_template(
    env: &Env,
    core: &Address,
    template_id: u32,
    version: u32,
    superseded_by: u32,
    reason_hash: Option<BytesN<32>>,
) -> Result<TemplateRegistryEntry, StreamError> {
    if superseded_by == 0 || superseded_by == version {
        return Err(surface::reject(Branch::TemplateRegistryInvalid));
    }

    let key = TemplateRegistryKey::Entry(template_id, version);
    let mut entry = get_template_status(env, template_id, version).unwrap_or_else(|| {
        ensure_registered_index(env, template_id, version);
        TemplateRegistryEntry {
            template_id,
            version,
            status: TemplateStatus::Active,
            superseded_by: None,
            deprecated_at: None,
            reason_hash: None,
        }
    });

    if entry.status == TemplateStatus::Superseded {
        return Err(surface::reject(Branch::TemplateRegistryInvalid));
    }

    // Ensure the superseding version is registered as Active if not yet tracked.
    let target_key = TemplateRegistryKey::Entry(template_id, superseded_by);
    if !env.storage().persistent().has(&target_key) {
        ensure_registered_index(env, template_id, superseded_by);
        let target_entry = TemplateRegistryEntry {
            template_id,
            version: superseded_by,
            status: TemplateStatus::Active,
            superseded_by: None,
            deprecated_at: None,
            reason_hash: None,
        };
        env.storage().persistent().set(&target_key, &target_entry);
        extend_persistent(env, &target_key);
    }

    mark_core_deprecated(env, core, template_id, version, true)?;

    let now = env.ledger().timestamp();
    entry.status = TemplateStatus::Superseded;
    entry.superseded_by = Some(superseded_by);
    entry.deprecated_at = Some(now);
    entry.reason_hash = reason_hash.clone();

    env.storage().persistent().set(&key, &entry);
    extend_persistent(env, &key);

    TemplateSuperseded {
        template_id,
        version,
        superseded_by,
        deprecated_at: now,
        reason_hash,
    }
    .publish(env);

    Ok(entry)
}

pub fn list_templates(env: &Env, cursor: u32, limit: u32) -> TemplatePage {
    let total: u32 = env
        .storage()
        .instance()
        .get(&TemplateRegistryKey::Count)
        .unwrap_or(0);
    let bounded_limit = limit.clamp(1, MAX_TEMPLATE_PAGE_LIMIT);
    let mut entries = Vec::new(env);

    if cursor >= total {
        return TemplatePage {
            entries,
            next_cursor: None,
        };
    }

    let end = cursor.saturating_add(bounded_limit).min(total);
    for idx in cursor..end {
        if let Some((template_id, version)) = env
            .storage()
            .persistent()
            .get::<_, (u32, u32)>(&TemplateRegistryKey::At(idx))
        {
            if let Some(entry) = get_template_status(env, template_id, version) {
                entries.push_back(entry);
            }
        }
    }

    let next_cursor = if end < total { Some(end) } else { None };
    TemplatePage {
        entries,
        next_cursor,
    }
}
