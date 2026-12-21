//! Test-only client for the stream-admin contract.
//!
//! `#[contractimpl]` generates an exported client only when the impl lives
//! outside the defining crate, so for in-crate unit tests we declare the
//! contract's interface as a trait and generate a client from it with
//! `#[contractclient]`. The client still targets the real contract address
//! (`Client::new(&env, &admin_contract_address)`), so it drives the actual
//! implementation without building Wasm. Only the entrypoints the admin
//! test suite exercises are declared here; add methods as new test files
//! move in. Signatures must match `lib.rs` exactly.
#![cfg(any(test, feature = "testutils"))]

use soroban_sdk::{contractclient, Address, BytesN, Env, Symbol, Vec};
use streampay_types::{
    BatchEntry, ConditionPredicate, Dispute, HookEventClass, HookFailurePolicy, PendingOwnership,
    PendingRateChange, PendingSenderTransfer, PeriodSpend, QueuedAssetChange, ScheduledIntent,
    SponsorConfig, StreamCondition, StreamError, StreamHook, StreamInput, StreamPolicy,
    StreamTemplate, TemplateLineage, VestingTemplate, WithdrawEntry,
};

use crate::governance::{GovernanceAction, Proposal};
use crate::template_registry::{TemplatePage, TemplateRegistryEntry};
use crate::templates::{TemplateMigrationEntry, TemplateMigrationSummary};

/// Interface of the StreamPay admin contract.
#[contractclient(name = "StreamAdminClient")]
#[allow(dead_code)] // generated client methods are used selectively per test
pub trait StreamAdminApi {
    fn core_contract(env: Env) -> Address;
    fn governor(env: Env) -> Address;

    // ------------------------------------------------------------ governance
    fn governance_bootstrap(
        env: Env,
        caller: Address,
        signers: Vec<Address>,
        veto_window: u64,
    ) -> Result<(), StreamError>;
    fn governance_propose(
        env: Env,
        caller: Address,
        action: GovernanceAction,
    ) -> Result<u64, StreamError>;
    fn governance_sign(env: Env, caller: Address, proposal_id: u64) -> Result<u32, StreamError>;
    fn governance_veto(env: Env, caller: Address, proposal_id: u64) -> Result<(), StreamError>;
    fn governance_execute(env: Env, executor: Address, proposal_id: u64)
        -> Result<(), StreamError>;
    fn governance_is_initialized(env: Env) -> bool;
    fn governance_signers(env: Env) -> Vec<Address>;
    fn governance_veto_window(env: Env) -> u64;
    fn governance_proposal(env: Env, proposal_id: u64) -> Option<Proposal>;
    fn governance_proposal_count(env: Env) -> u64;

    // ------------------------------------------- direct admin entry points
    fn set_fee_bps(env: Env, caller: Address, new_fee_bps: u32) -> Result<(), StreamError>;
    fn nominate_governor(
        env: Env,
        caller: Address,
        new_governor: Address,
    ) -> Result<(), StreamError>;
    fn accept_governor(env: Env, caller: Address) -> Result<(), StreamError>;
    fn withdraw_treasury(
        env: Env,
        caller: Address,
        token: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<(), StreamError>;
    fn set_frozen(env: Env, caller: Address, frozen: bool) -> Result<(), StreamError>;
    fn propose_upgrade(
        env: Env,
        caller: Address,
        new_wasm_hash: BytesN<32>,
        delay_seconds: u64,
    ) -> Result<(), StreamError>;
    fn cancel_upgrade(env: Env, caller: Address) -> Result<(), StreamError>;
    fn execute_upgrade(env: Env, caller: Address) -> Result<(), StreamError>;

    // ------------------------------------------------------- scheduled intents
    #[allow(clippy::too_many_arguments)]
    fn schedule_stream(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        interval: u64,
        occurrences: u32,
        fee_budget: i128,
        execute_after: u64,
        expires_at: u64,
    ) -> Result<u64, StreamError>;
    fn execute_scheduled(env: Env, intent_id: u64, keeper: Address) -> Result<u64, StreamError>;
    fn cancel_scheduled(env: Env, sender: Address, intent_id: u64) -> Result<(), StreamError>;
    fn reclaim_expired(env: Env, intent_id: u64) -> Result<(), StreamError>;
    fn get_intent(env: Env, intent_id: u64) -> Result<ScheduledIntent, StreamError>;
    fn sender_intents(env: Env, sender: Address, offset: u32, limit: u32) -> Vec<u64>;
    fn import_legacy_intent(env: Env, caller: Address, intent_id: u64) -> Result<(), StreamError>;

    // ---------------------------------------------------------------- sponsor
    fn register_sponsor(
        env: Env,
        sponsor: Address,
        token: Address,
        per_period_limit: i128,
        per_beneficiary_limit: i128,
        window_seconds: u64,
        operator_key: BytesN<32>,
    ) -> Result<(), StreamError>;
    fn set_sponsor_active(env: Env, sponsor: Address, active: bool) -> Result<(), StreamError>;
    fn rotate_operator_key(
        env: Env,
        sponsor: Address,
        new_operator_key: BytesN<32>,
    ) -> Result<(), StreamError>;
    fn enroll_beneficiary(
        env: Env,
        beneficiary: Address,
        public_key: BytesN<32>,
    ) -> Result<(), StreamError>;
    #[allow(clippy::too_many_arguments)]
    fn sponsored_withdraw(
        env: Env,
        sponsor: Address,
        beneficiary: Address,
        stream_id: u64,
        amount: i128,
        nonce: u64,
        deadline: u64,
        operator_sig: BytesN<64>,
        beneficiary_sig: BytesN<64>,
    ) -> Result<(), StreamError>;
    fn get_sponsor(env: Env, sponsor: Address) -> Option<SponsorConfig>;
    fn get_beneficiary_public_key(env: Env, beneficiary: Address) -> Option<BytesN<32>>;
    fn sponsor_period_spend(env: Env, sponsor: Address) -> PeriodSpend;
    fn beneficiary_spend(env: Env, sponsor: Address, beneficiary: Address) -> PeriodSpend;

    // ---------------------------------------------------------------- policy
    fn policy_init(env: Env, caller: Address, admin: Address) -> Result<(), StreamError>;
    fn policy_propose_asset(env: Env, asset: Address, allowed: bool) -> Result<(), StreamError>;
    fn policy_execute_asset(env: Env, asset: Address) -> Result<(), StreamError>;
    fn policy_propose_handoff(env: Env, new_admin: Address) -> Result<(), StreamError>;
    fn policy_accept_handoff(env: Env) -> Result<(), StreamError>;
    fn policy_cancel_handoff(env: Env) -> Result<(), StreamError>;
    fn policy_admin(env: Env) -> Option<Address>;
    fn policy_pending_admin(env: Env) -> Option<Address>;
    fn policy_timelock_delay(env: Env) -> u64;
    fn policy_set_timelock_delay(env: Env, delay: u64) -> Result<(), StreamError>;
    fn policy_get_queued_asset(env: Env, asset: Address) -> Option<QueuedAssetChange>;
    fn set_stream_policy(
        env: Env,
        caller: Address,
        token: Option<Address>,
        new_policy: StreamPolicy,
    ) -> Result<(), StreamError>;

    // --------------------------------------------------------------- dispute
    fn raise_dispute(env: Env, stream_id: u64) -> Result<Dispute, StreamError>;
    fn resolve_dispute(
        env: Env,
        caller: Address,
        stream_id: u64,
        accept: bool,
    ) -> Result<(), StreamError>;
    fn expire_dispute(env: Env, stream_id: u64) -> Result<(), StreamError>;
    fn get_dispute(env: Env, stream_id: u64) -> Result<Dispute, StreamError>;
    fn required_dispute_bond(env: Env, stream_id: u64) -> Result<i128, StreamError>;

    // ------------------------------------------------------------- ownership
    fn propose_ownership_transfer(
        env: Env,
        caller: Address,
        stream_id: u64,
        new_owner: Address,
    ) -> Result<(), StreamError>;
    fn accept_ownership_transfer(
        env: Env,
        caller: Address,
        stream_id: u64,
    ) -> Result<(), StreamError>;
    fn cancel_ownership_transfer(
        env: Env,
        caller: Address,
        stream_id: u64,
    ) -> Result<(), StreamError>;
    fn pending_ownership_transfer(env: Env, stream_id: u64) -> Option<PendingOwnership>;
    fn propose_sender_transfer(
        env: Env,
        caller: Address,
        stream_id: u64,
        new_sender: Address,
        nonce: u64,
        transfer_refund_rights: bool,
    ) -> Result<(), StreamError>;
    fn accept_sender_transfer(
        env: Env,
        caller: Address,
        stream_id: u64,
        nonce: u64,
    ) -> Result<(), StreamError>;
    fn expire_sender_transfer(env: Env, stream_id: u64) -> Result<u64, StreamError>;
    fn pending_sender_transfer(env: Env, stream_id: u64) -> Option<PendingSenderTransfer>;

    // ------------------------------------------------------ rate renegotiation
    fn propose_rate_change(
        env: Env,
        caller: Address,
        stream_id: u64,
        amount_per_second: i128,
    ) -> Result<(), StreamError>;
    fn accept_rate_change(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError>;
    fn cancel_rate_change(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError>;
    fn pending_rate_change(env: Env, stream_id: u64) -> Option<PendingRateChange>;

    // ----------------------------------------------------- oracle administration
    fn set_oracle_config(
        env: Env,
        caller: Address,
        publishers: Vec<Address>,
        threshold: u32,
        max_stale_seconds: u64,
    ) -> Result<(), StreamError>;
    fn submit_oracle_time(env: Env, publisher: Address, timestamp: u64) -> Result<(), StreamError>;

    // ------------------------------------------------------------ stream lineage
    fn split_stream(
        env: Env,
        stream_id: u64,
        first_remaining: i128,
        first_end_time: u64,
        second_end_time: u64,
    ) -> Result<Vec<u64>, StreamError>;
    fn merge_streams(env: Env, first_id: u64, second_id: u64) -> Result<u64, StreamError>;

    // ---------------------------------------------------------- conditional streams
    fn register_condition(
        env: Env,
        caller: Address,
        stream_id: u64,
        predicate: ConditionPredicate,
        publishers: Vec<Address>,
        threshold: u32,
        timeout: u64,
    ) -> Result<u64, StreamError>;
    fn attest_condition(
        env: Env,
        publisher: Address,
        stream_id: u64,
        attestation: ConditionPredicate,
    ) -> Result<(), StreamError>;
    fn get_condition(env: Env, stream_id: u64) -> Option<StreamCondition>;
    fn is_release_gated(env: Env, stream_id: u64) -> bool;

    // ------------------------------------------------------ template registry
    fn register_template(
        env: Env,
        caller: Address,
        template_id: u32,
        version: u32,
    ) -> Result<TemplateRegistryEntry, StreamError>;
    fn deprecate_template(
        env: Env,
        caller: Address,
        template_id: u32,
        version: u32,
        reason_hash: Option<BytesN<32>>,
    ) -> Result<TemplateRegistryEntry, StreamError>;
    fn supersede_template(
        env: Env,
        caller: Address,
        template_id: u32,
        version: u32,
        superseded_by: u32,
        reason_hash: Option<BytesN<32>>,
    ) -> Result<TemplateRegistryEntry, StreamError>;
    fn get_template_status(
        env: Env,
        template_id: u32,
        version: u32,
    ) -> Option<TemplateRegistryEntry>;
    fn list_templates(env: Env, cursor: u32, limit: u32) -> TemplatePage;

    // ------------------------------------------------------- batch withdrawal
    fn withdraw_many(
        env: Env,
        recipient: Address,
        stream_ids: Vec<u64>,
        strict: bool,
    ) -> Result<Vec<WithdrawEntry>, StreamError>;

    // ------------------------------------------------- vesting templates
    fn approve_vesting_template(
        env: Env,
        caller: Address,
        template_id: u32,
        version: u32,
        template: VestingTemplate,
    ) -> Result<(), StreamError>;
    fn instantiate_vesting_template(
        env: Env,
        template_id: u32,
        version: u32,
        sender: Address,
        recipient: Address,
        deposit: i128,
        start_time: u64,
    ) -> Result<u64, StreamError>;
    fn get_vesting_template(env: Env, template_id: u32, version: u32) -> Option<VestingTemplate>;
    fn get_latest_vesting_tpl_ver(env: Env, template_id: u32) -> u32;

    // ------------------------------------------------------ batch creation
    fn create_streams(
        env: Env,
        sender: Address,
        inputs: Vec<StreamInput>,
    ) -> Result<Vec<u64>, StreamError>;
    fn create_streams_batch(
        env: Env,
        entries: Vec<BatchEntry>,
    ) -> Result<Vec<Result<u64, StreamError>>, StreamError>;

    // ------------------------------------------------------ stream templates
    fn approve_template(
        env: Env,
        caller: Address,
        template_id: u32,
        version: u32,
        template: StreamTemplate,
    ) -> Result<(), StreamError>;
    fn instantiate_template(
        env: Env,
        template_id: u32,
        version: u32,
        sender: Address,
        recipient: Address,
        deposit: i128,
        start_time: u64,
    ) -> Result<u64, StreamError>;
    fn get_template(env: Env, template_id: u32, version: u32) -> Option<StreamTemplate>;
    fn get_stream_lineage(env: Env, stream_id: u64) -> Option<TemplateLineage>;
    fn is_template_deprecated(env: Env, template_id: u32, version: u32) -> bool;
    fn migrate_templates(
        env: Env,
        caller: Address,
        entries: Vec<TemplateMigrationEntry>,
        stream_ids: Vec<u64>,
    ) -> Result<TemplateMigrationSummary, StreamError>;
    fn resolve_template_mapping(env: Env, old_id: u32, old_version: u32) -> Option<(u32, u32)>;
    fn verify_template_lineage(env: Env, stream_ids: Vec<u64>) -> bool;

    // ------------------------------------------------------ integrator hooks
    #[allow(clippy::too_many_arguments)]
    fn register_hook(
        env: Env,
        caller: Address,
        stream_id: u64,
        event_class: HookEventClass,
        callback_contract: Address,
        selector: Symbol,
        failure_policy: HookFailurePolicy,
    ) -> Result<(), StreamError>;
    fn unregister_hook(
        env: Env,
        caller: Address,
        stream_id: u64,
        event_class: HookEventClass,
    ) -> Result<(), StreamError>;
    fn get_hook(env: Env, stream_id: u64, event_class: HookEventClass) -> Option<StreamHook>;
}
