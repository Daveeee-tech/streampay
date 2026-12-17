//! Actions the admin contract can ask the core contract to apply.
//!
//! The core contract exposes a single privileged entrypoint
//! `admin_apply(admin, action)` that dispatches on this enum. The variants
//! are the governance effects that used to be applied by the direct admin
//! entrypoints and by `governance_execute` (see `GovernanceAction` in the
//! admin crate): the same `apply_*` helpers serve both paths, so a
//! timelocked proposal and a direct call cannot drift apart.
//!
//! This enum is part of the cross-contract interface: variants are
//! append-only, never renumbered or removed. The two admin-internal
//! governance actions (`SetSigners`, `SetVetoWindow`) are deliberately NOT
//! here — they mutate governance state that lives in the admin contract
//! itself, so they never cross the boundary.

use crate::types::StreamPolicy;
use soroban_sdk::{contracttype, Address, BytesN, Vec};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AdminAction {
    /// `set_fee_bps`.
    SetFeeBps(u32),
    /// `set_stream_policy`.
    SetStreamPolicy(Option<Address>, StreamPolicy),
    /// `set_frozen` — unfreezing goes through the timelock; freezing does not.
    SetFrozen(bool),
    /// `withdraw_treasury(token, recipient, amount)`.
    WithdrawTreasury(Address, Address, i128),
    /// `nominate_governor` — step one of the two-step rotation.
    NominateGovernor(Address),
    /// `propose_upgrade(new_wasm_hash, delay_seconds)`.
    ProposeUpgrade(BytesN<32>, u64),
    /// `execute_upgrade`.
    ExecuteUpgrade,
    /// `migrate_storage(start_id, count)`.
    MigrateStorage(u64, u32),
    /// `set_oracle_config(publishers, threshold, max_stale_seconds)`.
    SetOracleConfig(Vec<Address>, u32, u64),
    /// Begin an emergency state-migration export (issue #569).
    BeginMigrationExport,
    /// Begin an emergency state-migration import from the given source
    /// instance into this (fresh) one.
    BeginMigrationImport(Address),
    /// `accept_governor` — step two of the two-step rotation; the actor is
    /// the nominee, who must match the pending governor.
    AcceptGovernor,
    /// `cancel_upgrade` — cancel a pending wasm upgrade proposal.
    CancelUpgrade,
}
