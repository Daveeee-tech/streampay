//! Test-only client for the streaming payments contract.
//!
//! `#[contractimpl]` generates an exported client only when the impl lives
//! outside the defining crate, so for in-crate unit tests we declare the
//! contract's interface as a trait and generate a client from it with
//! `#[contractclient]`. The client still targets the real contract address
//! (`Client::new(&env, &streaming_contract_address)`), so it drives the actual
//! implementation without building Wasm.
#![cfg(any(test, feature = "testutils"))]

use soroban_sdk::{contractclient, Address, BytesN, Env, Symbol, Vec};

use crate::{
    Advance, BatchEntry, ConditionPredicate, Dispute, FeeScan, HookEventClass, HookFailurePolicy,
    MigrationStatus, PageBounds, PendingOwnership, PendingRateChange, PendingSenderTransfer,
    PendingUpgrade, RateSegment, ReceivablesConfig, ReputationView, ScheduledIntent, SenderHistory,
    Stream, StreamCondition, StreamError, StreamHook, StreamInput, StreamLineage, StreamPolicy,
    StreamTemplate, TemplateLineage, TreasuryStatus, WithdrawAllResult, WithdrawEntry,
};
use streampay_types::{AdminAction, PeriodSpend, QueuedAssetChange, SponsorConfig};

/// Interface of the StreamPay streaming-payments contract.
#[contractclient(name = "StreamingPaymentsClient")]
#[allow(dead_code)] // generated client methods are used selectively per test
pub trait StreamingPaymentsApi {
    #[allow(clippy::too_many_arguments)] // mirrors the contract's 8-arg create_stream
    fn create_stream(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
    ) -> Result<u64, StreamError>;
    #[allow(clippy::too_many_arguments)]
    fn create_stream_with_oracle(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        use_oracle: bool,
    ) -> Result<u64, StreamError>;
    #[allow(clippy::too_many_arguments)]
    fn create_stream_with_refund(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        refund_to: Address,
    ) -> Result<u64, StreamError>;
    #[allow(clippy::too_many_arguments)]
    fn create_stream_with_nft(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        nft_contract: Address,
    ) -> Result<u64, StreamError>;
    fn stream_nft_link(env: Env, stream_id: u64) -> Option<Address>;
    fn set_refund_target(
        env: Env,
        caller: Address,
        stream_id: u64,
        refund_to: Address,
    ) -> Result<(), StreamError>;
    fn withdraw(env: Env, stream_id: u64, amount: i128) -> Result<(), StreamError>;
    fn withdraw_max(env: Env, stream_id: u64) -> Result<i128, StreamError>;
    fn withdraw_many(
        env: Env,
        recipient: Address,
        stream_ids: Vec<u64>,
        strict: bool,
    ) -> Result<Vec<WithdrawEntry>, StreamError>;

    fn withdraw_all(
        env: Env,
        recipient: Address,
        page_bounds: Option<PageBounds>,
    ) -> Result<WithdrawAllResult, StreamError>;
    fn cancel_stream(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError>;
    fn pause_stream(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError>;
    fn resume_stream(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError>;
    fn top_up(env: Env, stream_id: u64, amount: i128) -> Result<(), StreamError>;
    fn rate_segments(env: Env, stream_id: u64) -> Vec<RateSegment>;
    fn get_stream(env: Env, stream_id: u64) -> Result<Stream, StreamError>;
    fn get_reputation(env: Env, subject: Address) -> ReputationView;
    fn reputation_score(env: Env, subject: Address) -> u32;
    fn get_dispute(env: Env, stream_id: u64) -> Result<Dispute, StreamError>;
    fn available(env: Env, stream_id: u64) -> Result<i128, StreamError>;
    fn recipient_streams(env: Env, recipient: Address, offset: u32, limit: u32) -> Vec<u64>;
    fn sender_streams(env: Env, sender: Address, offset: u32, limit: u32) -> Vec<u64>;
    // ---------------------------------------------------------- treasury surface

    // --- scheduled intents ---
    #[allow(clippy::too_many_arguments)] // mirrors the contract's scheduling surface
    fn treasury_status(env: Env, token: Address) -> TreasuryStatus;
    fn stream_fee(env: Env, stream_id: u64) -> Result<i128, StreamError>;
    fn verify_treasury(env: Env, token: Address, start_id: u64, count: u32) -> FeeScan;
    fn total_streams(env: Env) -> u64;

    // ------------------------------------------------------- sponsorship surface
    #[allow(clippy::too_many_arguments)] // mirrors the contract's 6-arg register_sponsor
    #[allow(clippy::too_many_arguments)] // mirrors the contract's 8-arg sponsored_withdraw
    fn policy_is_asset_allowed(env: Env, asset: Address) -> bool;
    fn set_stream_policy(
        env: Env,
        caller: Address,
        token: Option<Address>,
        policy: StreamPolicy,
    ) -> Result<(), StreamError>;
    fn get_stream_policy(env: Env, token: Option<Address>) -> Option<StreamPolicy>;
    fn schema_version(env: Env) -> u32;
    fn is_frozen(env: Env) -> bool;
    fn pending_upgrade(env: Env) -> Option<PendingUpgrade>;
    fn migrate_storage(
        env: Env,
        caller: Address,
        start_id: u64,
        count: u32,
    ) -> Result<MigrationStatus, StreamError>;
    fn migration_progress(env: Env) -> MigrationStatus;
    fn stream_record_version(env: Env, stream_id: u64) -> Result<u32, StreamError>;
    fn migrate_stream_version(
        env: Env,
        stream_id: u64,
    ) -> Result<crate::StreamVersionReport, StreamError>;
    #[allow(clippy::too_many_arguments)]
    fn sender_history(env: Env, stream_id: u64) -> Result<SenderHistory, StreamError>;
    fn refund_target(env: Env, stream_id: u64) -> Result<Address, StreamError>;
    fn resolve_time(env: Env, stream_id: u64, use_oracle: bool) -> crate::ResolvedTime;
    fn oracle_config(env: Env) -> Option<crate::OracleConfig>;
    fn oracle_report(env: Env, publisher: Address) -> Option<crate::OracleReport>;
    fn governance_proposal_count(env: Env) -> u64;

    // ------------------------------------------- emergency state migration
    fn migration_begin_export(env: Env, caller: Address) -> Result<u64, StreamError>;
    fn migration_export_page(
        env: Env,
        records: Vec<crate::MigrationRecord>,
    ) -> Result<u32, StreamError>;
    fn migration_finalize_export(env: Env) -> Result<BytesN<32>, StreamError>;
    fn migration_export(env: Env) -> Option<crate::ExportSession>;
    fn migration_page_root(env: Env, page: u32) -> Option<BytesN<32>>;
    fn migration_globals(env: Env) -> crate::MigrationGlobals;
    fn migration_begin_import(
        env: Env,
        caller: Address,
        source: Address,
    ) -> Result<BytesN<32>, StreamError>;
    fn migration_import_page(
        env: Env,
        page: u32,
        page_siblings: Vec<BytesN<32>>,
        records: Vec<crate::MigrationRecord>,
        proofs: Vec<crate::MigrationProof>,
    ) -> Result<(), StreamError>;
    fn migration_finalize_import(env: Env) -> Result<(), StreamError>;
    fn migration_import(env: Env) -> Option<crate::ImportSession>;

    // ----------------------------------------------------------- receivables
    fn set_receivables_config(
        env: Env,
        caller: Address,
        max_ltv_bps: u32,
        fee_bps: u32,
    ) -> Result<(), StreamError>;
    fn get_receivables_config(env: Env) -> ReceivablesConfig;
    fn get_advance(env: Env, stream_id: u64) -> Option<Advance>;
    fn draw_advance(
        env: Env,
        stream_id: u64,
        lender: Address,
        amount: i128,
        repayment_bps: u32,
    ) -> Result<(), StreamError>;
    fn repay_advance(
        env: Env,
        caller: Address,
        stream_id: u64,
        amount: i128,
    ) -> Result<(), StreamError>;

    // --------------------------------------------------- conditional streams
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

    // ------------------------------------------------------ integrator hooks
    // Registration lives in the admin contract; these are the admin-gated
    // setters it forwards to.
    #[allow(clippy::too_many_arguments)]
    fn admin_set_hook(
        env: Env,
        admin: Address,
        caller: Address,
        stream_id: u64,
        event_class: HookEventClass,
        callback_contract: Address,
        selector: Symbol,
        failure_policy: HookFailurePolicy,
    ) -> Result<(), StreamError>;
    fn admin_unset_hook(
        env: Env,
        admin: Address,
        caller: Address,
        stream_id: u64,
        event_class: HookEventClass,
    ) -> Result<(), StreamError>;
    fn admin_get_hook(
        env: Env,
        admin: Address,
        stream_id: u64,
        event_class: HookEventClass,
    ) -> Result<Option<StreamHook>, StreamError>;

    // ------------------------------------------------- dust economics (#78)
    fn sweep_stream(env: Env, stream_id: u64) -> Result<u32, StreamError>;
    fn is_sweepable(env: Env, stream_id: u64) -> bool;
    // ------------------------------------------------- stream lineage (#197)
    fn split_stream(
        env: Env,
        stream_id: u64,
        first_remaining: i128,
        first_end_time: u64,
        second_end_time: u64,
    ) -> Result<Vec<u64>, StreamError>;
    fn merge_streams(env: Env, first_id: u64, second_id: u64) -> Result<u64, StreamError>;
    fn split_merge_lineage(env: Env, stream_id: u64) -> Option<StreamLineage>;
    // Upgrade entrypoints (removed from the split core; kept here so the
    // storage-golden replay test can drive the BASELINE wasm's own upgrade
    // path to the dev build).
    fn propose_upgrade(
        env: Env,
        caller: Address,
        hash: BytesN<32>,
        delay: u64,
    ) -> Result<(), StreamError>;
    fn execute_upgrade(env: Env, caller: Address) -> Result<(), StreamError>;
    // Admin-contract wiring (issue #441 split): the stream-admin contract
    // calls these on core; tests drive them directly via mock auth.
    fn admin_apply(
        env: Env,
        admin: Address,
        actor: Address,
        action: AdminAction,
    ) -> Result<(), StreamError>;
    fn set_admin_contract(env: Env, caller: Address, admin: Address) -> Result<(), StreamError>;
    fn admin_consume_legacy_intent(
        env: Env,
        admin: Address,
        intent_id: u64,
    ) -> Result<ScheduledIntent, StreamError>;
    // ---- Baseline-only entrypoints (issue #441 split) ----
    // These entrypoints were moved to the stream-admin contract and no longer
    // exist on the split core. They are kept in this test client ONLY so the
    // storage-golden suite can record its scenario against the BASELINE wasm
    // (which still has them). Do NOT call them against the dev build: the
    // entrypoint does not exist there and the call will trap.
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

    // ------------------------------------------------------ integrator hooks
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
    fn cancel_upgrade(env: Env, caller: Address) -> Result<(), StreamError>;
    fn set_oracle_config(
        env: Env,
        caller: Address,
        publishers: Vec<Address>,
        threshold: u32,
        max_stale_seconds: u64,
    ) -> Result<(), StreamError>;
    fn submit_oracle_time(env: Env, publisher: Address, timestamp: u64) -> Result<(), StreamError>;
    fn policy_init(env: Env, admin: Address);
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
    fn raise_dispute(env: Env, stream_id: u64) -> Result<Dispute, StreamError>;
    fn resolve_dispute(
        env: Env,
        caller: Address,
        stream_id: u64,
        accept: bool,
    ) -> Result<(), StreamError>;
    fn expire_dispute(env: Env, stream_id: u64) -> Result<(), StreamError>;
    fn required_dispute_bond(env: Env, stream_id: u64) -> Result<i128, StreamError>;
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
    fn propose_rate_change(
        env: Env,
        caller: Address,
        stream_id: u64,
        amount_per_second: i128,
    ) -> Result<(), StreamError>;
    fn accept_rate_change(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError>;
    fn cancel_rate_change(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError>;
    fn pending_rate_change(env: Env, stream_id: u64) -> Option<PendingRateChange>;
}
