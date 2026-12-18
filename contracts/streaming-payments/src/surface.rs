//! Error-surface instrumentation.
//!
//! Every expected failure in the contract funnels through [`reject`]: a
//! rejection site names a [`Branch`] — one `(entrypoint, condition)` validation
//! decision — instead of returning a bare [`StreamError`]. The branch registry
//! is the single source of truth for the mapping
//! `(entrypoint, condition) -> error code`, so that:
//!
//! * the generated test matrix (`error_surface_test.rs`) can prove that every
//!   *reachable* branch fires its declared code, and
//! * `docs/ERROR_SURFACE.md` is generated from the same table (see
//!   `examples/error_surface_doc.rs`) and diffed in CI.
//!
//! Because the table is data, a hand-maintained list of "which test covers
//! which code" never exists: the mapping is emitted from here.
//!
//! Instrumentation is test-only. In non-test builds [`reject`] compiles down to
//! the error it returns (the `#[cfg(test)]` trace is the only overhead, and it
//! disappears entirely in the Wasm build).

use streampay_types::StreamError;

/// Whether a rejection branch is expected to be reachable at runtime.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Reachability {
    /// A probe in `error_surface_test.rs` triggers this branch, and the test
    /// asserts the exact branch (not merely *an* error) fired.
    Reachable,
    /// A defensive guard whose precondition cannot occur for any stored stream,
    /// because the contract's invariants rule it out. Documented, and reported
    /// as unreachable by the coverage test rather than probed.
    Defensive,
}

/// One validation decision in the contract.
///
/// A branch is a single `(entrypoint, condition)` pair that maps to exactly one
/// [`StreamError`]. Branch-level (rather than code-level) granularity is what
/// makes the matrix meaningful: several branches may intentionally share a code
/// (e.g. every zero-amount rejection is [`StreamError::ZeroAmount`]).
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Branch {
    // --------------------------------------------------------- create_stream
    CreateDepositNonPositive,
    CreateStartTimeInPast,
    CreateInvalidTimeRange,
    CreateDurationTooLong,
    // -------------------------------------------------------------- withdraw
    WithdrawAmountNonPositive,
    WithdrawAmountExceedsAvailable,
    // ---------------------------------------------------------- withdraw_max
    WithdrawMaxNothingToWithdraw,
    // --------------------------------------------------------- cancel_stream
    CancelStreamNotCancellable,
    CancelStreamNotAuthorized,
    // --------------------------------------------------------------- top_up
    TopUpAmountNonPositive,
    TopUpDepositOverflow,
    // ------------------------------------------------------------- disputes
    CancelDuringDispute,
    TopUpDuringDispute,
    RaiseDisputeAlreadyActive,
    DisputeNotOpen,
    ExpireDisputeTooEarly,
    ResolveCallerNotSender,
    // ------------------------------------------------- shared storage/math
    /// `stream.rs::get_stream` finds no stored entry.
    StreamNotFound,
    /// A terminal (cancelled/depleted) stream is mutated.
    StreamNotActive,
    /// `validate_capacity`: `deposit * duration` would exceed `u128`.
    CapacityOverflow,
    /// `streamed_at`: `deposit * elapsed` would exceed `u128`.
    RateProductOverflow,
    /// `available_amount`: `streamed - withdrawn` would underflow.
    AvailableBalanceOverflow,
    /// `cancel_amounts`: the pro-rata split would underflow.
    CancelSplitOverflow,
    /// `pay_out`: `withdrawn + amount` would overflow `i128`.
    PayoutOverflow,
    // ----------------------------------------------------------- treasury
    /// `set_fee_bps`: the requested rate exceeds `MAX_FEE_BPS`.
    SetFeeRateTooHigh,
    /// `set_fee_bps` / `nominate_governor` / `withdraw_treasury`: the caller
    /// is not the treasury governor.
    GovernorNotAllowed,
    /// `accept_governor`: no nomination is pending.
    AcceptGovernorNoPending,
    /// `accept_governor`: the caller is not the nominated address.
    AcceptGovernorNotNominee,
    /// `withdraw_treasury`: amount is zero or negative.
    WithdrawTreasuryAmountNonPositive,
    /// `withdraw_treasury`: amount exceeds fees collected minus fees already
    /// withdrawn.
    WithdrawTreasuryExceedsBalance,
    // ------------------------------------------------------- sponsor registry
    /// `register_sponsor`: a budget cap (period or per-beneficiary) is <= 0.
    RegisterLimitNonPositive,
    // ---------------------------------------------------- sponsored_withdraw
    SponsoredWithdrawAmountNonPositive,
    SponsoredWithdrawAmountExceedsAvailable,
    /// No sponsor budget is registered under the caller-supplied address.
    SponsorNotFound,
    /// The sponsor's registered budget is paused.
    SponsorInactive,
    /// The beneficiary never enrolled an ed25519 consent key.
    BeneficiaryNotEnrolled,
    /// The relayed claim was submitted after its signed `deadline`.
    ClaimExpired,
    /// The claim's nonce was already spent for this (sponsor, beneficiary).
    ClaimNonceReplay,
    /// The claim would push the sponsor's current-period spend over its cap.
    SponsorBudgetPeriodExceeded,
    /// The claim would push this beneficiary's window spend over its cap.
    SponsorBudgetBeneficiaryExceeded,
    // --------------------------------------------------- scheduled intents
    /// No stored intent exists for the supplied id.
    IntentNotFound,
    /// An operation requiring a pending intent found a terminal intent.
    IntentNotPending,
    /// `execute_scheduled`: the next occurrence is not due yet.
    IntentNotYetExecutable,
    /// `execute_scheduled` / `cancel_scheduled`: the intent expired.
    IntentExpired,
    /// `cancel_scheduled`: the execution window has opened.
    IntentNotCancellable,
    /// A schedule parameter is inconsistent or outside its supported bounds.
    ScheduleInvalidParameters,
    /// A stored intent no longer matches its authorization commitment.
    IntentParamsMismatch,
    /// `reclaim_expired`: the intent has not expired yet.
    IntentNotExpired,
    // --------------------------------------------------- token interactions
    /// `create_stream`: the token refused the pull of `deposit_amount + fee`
    /// (missing balance/allowance, a non-transferable asset, a non-SEP-41
    /// callee). Nothing is persisted, so no stream id is consumed.
    CreateDepositTransferFailed,
    /// `top_up`: the token refused the pull of the added funds; `deposit` is
    /// left unchanged.
    TopUpTransferFailed,
    /// `withdraw` / `withdraw_max` / the recipient leg of `cancel_stream`: the
    /// token refused the payout to the stream recipient.
    RecipientPayoutFailed,
    /// `cancel_stream`: the token refused the refund of unaccrued funds to the
    /// sender; the whole cancellation rolls back.
    SenderRefundFailed,
    /// `withdraw_treasury`: the token refused the payout of collected fees.
    TreasuryPayoutFailed,
    // ------------------------------------------------------------ policy
    /// `create_stream`: asset is not on the policy allowlist.
    PolicyAssetNotAllowed,
    // ---------------------------------------------------- create_streams_batch
    /// `create_streams_batch`: entries is empty.
    CreateBatchEmpty,
    /// `create_streams_batch`: entries length exceeds MAX_BATCH.
    CreateBatchTooLarge,
    // ------------------------------------------------ upgrade & freeze
    /// The contract is currently frozen for maintenance or upgrade.
    ContractFrozen,
    /// Storage migration was invoked while the contract is not frozen.
    MigrationNotFrozen,
    /// `execute_upgrade`: no upgrade proposal is pending.
    ExecuteUpgradeNoPending,
    /// `cancel_upgrade`: no upgrade proposal is pending.
    CancelUpgradeNoPending,
    /// `execute_upgrade`: the timelock delay has not yet expired.
    TimelockNotExpired,
    /// `propose_upgrade`: the proposed delay is shorter than MIN_UPGRADE_DELAY_SECONDS.
    UpgradeDelayTooShort,
    /// `migrate_storage`: the schema has already been migrated to the target version.
    AlreadyMigrated,
    // ------------------------------------------- emergency state migration
    // Issue #569: governed break-glass migration to a new contract instance.
    /// `migration_begin_export` / `migration_begin_import`: a session is
    /// already active (or, for export, already finalized) on this instance.
    MigrationBeginSessionActive,
    /// A migration entrypoint that needs a session found none.
    MigrationNoSession,
    /// `migration_import_page`: a record's Merkle proof does not verify
    /// against the page root.
    MigrationImportProofInvalid,
    /// `migration_import_page`: the page root does not bind to the root
    /// committed at `migration_begin_import`, or disagrees with the root the
    /// source instance currently publishes for that page.
    MigrationImportRootMismatch,
    /// `migration_begin_import`: this root was already consumed by a
    /// completed import into this instance.
    MigrationImportRootConsumed,
    /// `migration_begin_import`: the target instance already holds state.
    MigrationImportTargetNotFresh,
    /// `migration_finalize_import`: pages or records are still missing.
    MigrationFinalizeImportIncomplete,
    /// `migration_finalize_import`: imported value differs from exported
    /// value. Defensive: proofs bind every imported record to the exported
    /// snapshot and the value of a record is a pure function of the record,
    /// so a complete import cannot diverge; the check is the conservation
    /// assertion itself, kept as a guard rather than an assumption.
    MigrationConservationTotalMismatch,
    /// `migration_import_page`: the page was already imported.
    MigrationImportPageReplay,
    /// `migration_import_page`: the page index is outside the export.
    MigrationImportPageOutOfRange,
    /// `migration_begin_import`: the source export is not finalized or the
    /// source is not frozen.
    MigrationSourceExportNotFinal,
    /// `migration_export_page`: a supplied record does not match storage.
    MigrationExportRecordMismatch,
    /// `migration_export_page`: records are not in strictly increasing
    /// record-key order (duplicate or out-of-order record).
    MigrationExportPageOutOfOrder,
    /// `migration_export_page` / `migration_import_page`: the page is empty
    /// or exceeds the maximum record count.
    MigrationPageTooLarge,
    // ------------------------------------------------ stream policy floors
    PolicyRateBelowFloor,
    PolicyRateAboveCeiling,
    PolicyDurationBelowFloor,
    PolicyDurationAboveCeiling,
    PolicyDepositBelowFloor,
    // ------------------------------------------------------------- oracle
    InvalidOracleThreshold,
    OraclePublishersNotConfigured,
    OracleReportTooOld,
    NotOraclePublisher,
    // ---------------------------------------------- ownership transfer
    /// `propose_ownership_transfer`: the caller is neither the sender nor the
    /// recipient.
    ProposeNotAuthorized,
    /// `propose_ownership_transfer`: the target already holds that role.
    ProposeInvalidTarget,
    /// `propose_ownership_transfer`: an unexpired proposal already exists.
    ProposeAlreadyPending,
    /// `accept_ownership_transfer`: the caller is not the named target.
    AcceptNotTarget,
    /// `accept_ownership_transfer`: the proposal's acceptance window elapsed.
    OwnershipProposalExpired,
    /// `accept_ownership_transfer` / `cancel_ownership_transfer`: no proposal
    /// is stored for the stream.
    NoPendingOwnership,
    /// `cancel_ownership_transfer`: the caller did not create the proposal.
    CancelProposalNotProposer,
    // ------------------------------------------------------------ governance
    // Issue #119: admin actions behind the two-key timelock. Named after the
    // rule that refuses the call, because the rule *is* the security property.
    /// `set_admin_contract` on a contract that already has an admin wired.
    GovernanceAlreadyInitialized,
    /// A migrated admin entry point called directly after the admin contract
    /// was wired.
    GovernanceTimelockRequired,
    /// `admin_apply`: the caller is not the wired admin contract.
    AdminApplyNotAdmin,
    // ---------------------------------------------- rate renegotiation
    /// `propose_rate_change`: the caller is neither the sender nor the
    /// recipient.
    RateProposeNotAuthorized,
    /// `propose_rate_change`: the proposed rate is zero or negative.
    RateProposalAmountNonPositive,
    /// `propose_rate_change`: the stream window has already elapsed, so there is
    /// no future rate to agree on.
    RateProposalWindowElapsed,
    /// `propose_rate_change`: an unexpired rate proposal already exists.
    RateProposalPending,
    /// `accept_rate_change`: the caller is not the proposal's named counterparty.
    RateAcceptNotTarget,
    /// `accept_rate_change`: a proposal participant no longer holds a stream
    /// role (an ownership transfer took the proposal out of scope).
    RateAcceptStaleParties,
    /// `accept_rate_change`: the proposal's acceptance window elapsed.
    RateProposalExpired,
    /// `accept_rate_change` / `cancel_rate_change`: no proposal is stored for
    /// the stream.
    NoPendingRateChange,
    /// `cancel_rate_change`: the caller did not create the proposal.
    RateCancelNotProposer,
    /// `accept_rate_change`: `rate * remaining_seconds` (or the resulting
    /// deposit) does not fit `i128`.
    RateReserveOverflow,
    /// `streamed_amount_at_segments`: the per-segment terms would overflow
    /// `i128` when summed.
    RateSegmentSumOverflow,
    /// `accept_rate_change`: `deposit - owed` would underflow (an
    /// invariant-violating stored stream).
    RateHeadroomUnderflow,
    /// `accept_rate_change`: the stream would exceed `MAX_RATE_SEGMENTS`.
    RateSegmentLimitReached,
    /// `accept_rate_change`: the new rate is below the governance policy floor.
    RatePolicyBelowFloor,
    /// `accept_rate_change`: the new rate exceeds the governance policy ceiling.
    RatePolicyAboveCeiling,
    /// `accept_rate_change`: the token refused the pull of the shortfall the
    /// rate increase requires.
    RateTopUpTransferFailed,
    /// `accept_rate_change`: the token refused the refund of the freed escrow.
    RateRefundFailed,
    // ------------------------------------------------ schema versioning
    /// `stream::get_stream_record`: the stored record is tagged with a layout
    /// version this build does not understand (or has a shape that matches
    /// neither the current versioned layout nor the legacy one).
    SchemaVersionUnsupported,
    // ------------------------------------------ sender-role transfer
    /// `accept_sender_transfer` / `expire_sender_transfer`: no proposal is
    /// stored for the stream.
    SenderTransferNotFound,
    /// `accept_sender_transfer`: the acceptance window elapsed.
    SenderTransferExpired,
    /// `expire_sender_transfer`: the proposal is still inside its window.
    SenderTransferNotExpired,
    /// `accept_sender_transfer`: the presented nonce is not the stored one.
    SenderTransferNonceMismatch,
    /// `propose_sender_transfer`: an unexpired proposal already exists.
    SenderTransferPending,
    /// `accept_sender_transfer`: the caller is not the stream's recipient.
    SenderTransferNotConsenter,
    // ------------------------------------------------ refund routing
    /// `set_refund_target`: the caller is not the stream's current sender, so
    /// they cannot re-route a deposit they did not fund.
    RefundTargetNotSender,
    /// `create_stream_with_refund` / `set_refund_target`: the address already
    /// holds the refund claim, so the routing changes nothing.
    RefundTargetUnchanged,
    // ------------------------------------------------ batch withdraw (#205)
    /// `withdraw_many`: the id vector is empty. Rejected with its own code
    /// rather than the creation-batch `BatchEmpty` so clients can tell which
    /// batch API they mis-called.
    WithdrawManyEmpty,
    /// `withdraw_many`: the id vector exceeds `MAX_WITHDRAW_BATCH`.
    WithdrawManyTooLarge,
    /// `withdraw_many`: the same stream id appears more than once, so the
    /// second entry would claim against state the first one already rewrote.
    WithdrawManyDuplicateIds,
    /// `withdraw_many`: an entry belongs to a recipient other than the caller.
    /// One holder can never claim another's stream through a batch.
    WithdrawManyNotStreamRecipient,
    /// `withdraw_many`: summing the per-entry amounts into the summary's
    /// `total` would overflow `i128`.
    WithdrawManyTotalOverflow,
    // ------------------------------------------------------- pause / resume
    /// `pause_stream` / `resume_stream`: the caller is not the stream sender.
    PauseNotAuthorized,
    /// `pause_stream`: the stream is already paused.
    PauseAlreadyPaused,
    /// `resume_stream`: the stream is not paused.
    ResumeNotPaused,
    // ----------------------------------------------------------- receivables
    AdvanceExceedsMaxLtv,
    AdvanceAmountNonPositive,
    AdvanceAlreadyActive,
    AdvanceNotFound,
    AdvanceRepaymentNonPositive,
    AdvanceRepaymentExceedsBalance,
    InvalidLtvBps,
    StreamNotEligibleForAdvance,
    // --------------------------------------------------- conditional streams
    ConditionNotMet,
    ConditionExpired,
    ConditionAlreadyRegistered,
    ConditionNotFound,
    ConditionAlreadySatisfied,
    InvalidConditionThreshold,
    NotConditionPublisher,
    ConditionAttestationStale,
    // ------------------------------------------------------ stream templates
    TemplateNotFound,
    TemplateAlreadyApproved,
    TemplateVersionMismatch,
    TemplateValidationFailed,
    TemplateRateInvalid,
    // ------------------------------------------------------ integrator hooks
    HookAlreadyRegistered,
    HookNotFound,
    HookReentrancyBlocked,
    HookExecutionFailed,
    InvalidHookSelector,
    // ------------------------------------------- dust economics (#78)
    /// creation: the deposit is below `MIN_STREAM_DEPOSIT`.
    CreateDepositBelowMinimum,
    /// `schedule_stream`: the per-occurrence deposit is below
    /// `MIN_STREAM_DEPOSIT`, so every stream it would create is dust.
    ScheduleDepositBelowMinimum,
    /// `withdraw`: the amount is below `MIN_CLAIM_AMOUNT` while the stream is
    /// still accruing.
    WithdrawBelowMinimum,
    /// `withdraw_max`: the whole accrued balance is below `MIN_CLAIM_AMOUNT`
    /// while the stream is still accruing.
    WithdrawMaxBelowMinimum,
    /// `sweep_stream`: the stream is still `Active`.
    SweepStreamActive,
    /// `sweep_stream`: the ledger clock is before `end_time + SWEEP_GRACE_SECONDS`.
    SweepGraceNotElapsed,
    /// `sweep_stream`: the stream is disputed, has a pending proposal, an
    /// outstanding advance, an unmet release condition, a registered hook or a
    /// held reentrancy lock.
    SweepStreamEncumbered,
    // ------------------------------------------- stream lineage (#197)
    /// `split_stream` / `merge_streams`: an input is paused, disputed,
    /// hook-bound, release-gated, carries an outstanding advance, or has a
    /// pending rate, ownership or sender-transfer proposal.
    LineageStreamEncumbered,
    /// `split_stream`: `first_remaining` is not strictly between zero and the
    /// unaccrued remainder.
    SplitAllocationOutOfRange,
    /// `split_stream`: a child would end before the parent.
    SplitEndBeforeParent,
    /// `split_stream`: a child window would exceed `MAX_DURATION_SECONDS`.
    SplitDurationTooLong,
    /// `split_stream` / `merge_streams`: the (earlier) window has elapsed, so
    /// nothing is left to re-allocate.
    LineageWindowElapsed,
    /// `merge_streams`: both ids name the same stream.
    MergeSameStream,
    /// `merge_streams`: the streams differ in sender, recipient, token, status,
    /// cancelability, clock or refund target.
    MergeIncompatible,
    /// `lineage::check_conservation`: the outputs do not carry exactly the
    /// inputs' withdrawn, claimable and refundable value.
    LineageConservationViolated,
    // ------------------------------------------------- atomic stream + NFT
    /// `create_stream_with_nft`: the linked NFT mint invocation failed
    /// (callee error, panic or trap); the transaction rolls back in full.
    CreateWithNftMintFailed,
    /// `create_stream_with_nft`: the NFT contract is bound to a stream id
    /// other than the one just created.
    CreateWithNftLinkMismatch,
    /// `create_stream_with_nft`: re-entered while an atomic mint linkage
    /// was already in flight.
    CreateWithNftReentrancyBlocked,
    // ------------------------------------------------------ stream swaps
    SwapNotFound,
    SwapAlreadyActive,
    SwapIncompatibleStreams,
    SwapNotProposed,
    SwapProposalExpired,
    SwapNotCounterparty,
    SwapAlreadyUnwound,
    SwapInvariantViolation,
}

impl Branch {
    /// Every branch, in declaration order. The matrix test walks this list and
    /// the coverage test requires each [`StreamError`] variant to be produced by
    /// one of these (or retired).
    pub const ALL: [Branch; 182] = [
        Branch::CreateDepositNonPositive,
        Branch::CreateStartTimeInPast,
        Branch::CreateInvalidTimeRange,
        Branch::CreateDurationTooLong,
        Branch::WithdrawAmountNonPositive,
        Branch::WithdrawAmountExceedsAvailable,
        Branch::WithdrawMaxNothingToWithdraw,
        Branch::CancelStreamNotCancellable,
        Branch::CancelStreamNotAuthorized,
        Branch::TopUpAmountNonPositive,
        Branch::TopUpDepositOverflow,
        Branch::CancelDuringDispute,
        Branch::TopUpDuringDispute,
        Branch::RaiseDisputeAlreadyActive,
        Branch::DisputeNotOpen,
        Branch::ExpireDisputeTooEarly,
        Branch::ResolveCallerNotSender,
        Branch::StreamNotFound,
        Branch::StreamNotActive,
        Branch::CapacityOverflow,
        Branch::RateProductOverflow,
        Branch::AvailableBalanceOverflow,
        Branch::CancelSplitOverflow,
        Branch::PayoutOverflow,
        Branch::SetFeeRateTooHigh,
        Branch::GovernorNotAllowed,
        Branch::AcceptGovernorNoPending,
        Branch::AcceptGovernorNotNominee,
        Branch::WithdrawTreasuryAmountNonPositive,
        Branch::WithdrawTreasuryExceedsBalance,
        Branch::RegisterLimitNonPositive,
        Branch::SponsoredWithdrawAmountNonPositive,
        Branch::SponsoredWithdrawAmountExceedsAvailable,
        Branch::SponsorNotFound,
        Branch::SponsorInactive,
        Branch::BeneficiaryNotEnrolled,
        Branch::ClaimExpired,
        Branch::ClaimNonceReplay,
        Branch::SponsorBudgetPeriodExceeded,
        Branch::SponsorBudgetBeneficiaryExceeded,
        Branch::IntentNotFound,
        Branch::IntentNotPending,
        Branch::IntentNotYetExecutable,
        Branch::IntentExpired,
        Branch::IntentNotCancellable,
        Branch::ScheduleInvalidParameters,
        Branch::IntentParamsMismatch,
        Branch::IntentNotExpired,
        Branch::CreateDepositTransferFailed,
        Branch::TopUpTransferFailed,
        Branch::RecipientPayoutFailed,
        Branch::SenderRefundFailed,
        Branch::TreasuryPayoutFailed,
        Branch::PolicyAssetNotAllowed,
        Branch::CreateBatchEmpty,
        Branch::CreateBatchTooLarge,
        Branch::ContractFrozen,
        Branch::MigrationNotFrozen,
        Branch::ExecuteUpgradeNoPending,
        Branch::CancelUpgradeNoPending,
        Branch::TimelockNotExpired,
        Branch::UpgradeDelayTooShort,
        Branch::AlreadyMigrated,
        Branch::MigrationBeginSessionActive,
        Branch::MigrationNoSession,
        Branch::MigrationImportProofInvalid,
        Branch::MigrationImportRootMismatch,
        Branch::MigrationImportRootConsumed,
        Branch::MigrationImportTargetNotFresh,
        Branch::MigrationFinalizeImportIncomplete,
        Branch::MigrationConservationTotalMismatch,
        Branch::MigrationImportPageReplay,
        Branch::MigrationImportPageOutOfRange,
        Branch::MigrationSourceExportNotFinal,
        Branch::MigrationExportRecordMismatch,
        Branch::MigrationExportPageOutOfOrder,
        Branch::MigrationPageTooLarge,
        Branch::PolicyRateBelowFloor,
        Branch::PolicyRateAboveCeiling,
        Branch::PolicyDurationBelowFloor,
        Branch::PolicyDurationAboveCeiling,
        Branch::PolicyDepositBelowFloor,
        Branch::InvalidOracleThreshold,
        Branch::OraclePublishersNotConfigured,
        Branch::OracleReportTooOld,
        Branch::NotOraclePublisher,
        Branch::ProposeNotAuthorized,
        Branch::ProposeInvalidTarget,
        Branch::ProposeAlreadyPending,
        Branch::AcceptNotTarget,
        Branch::OwnershipProposalExpired,
        Branch::NoPendingOwnership,
        Branch::CancelProposalNotProposer,
        Branch::GovernanceAlreadyInitialized,
        Branch::GovernanceTimelockRequired,
        Branch::AdminApplyNotAdmin,
        Branch::RateProposeNotAuthorized,
        Branch::RateProposalAmountNonPositive,
        Branch::RateProposalWindowElapsed,
        Branch::RateProposalPending,
        Branch::RateAcceptNotTarget,
        Branch::RateAcceptStaleParties,
        Branch::RateProposalExpired,
        Branch::NoPendingRateChange,
        Branch::RateCancelNotProposer,
        Branch::RateReserveOverflow,
        Branch::RateSegmentSumOverflow,
        Branch::RateHeadroomUnderflow,
        Branch::RateSegmentLimitReached,
        Branch::RatePolicyBelowFloor,
        Branch::RatePolicyAboveCeiling,
        Branch::RateTopUpTransferFailed,
        Branch::RateRefundFailed,
        Branch::SchemaVersionUnsupported,
        Branch::SenderTransferNotFound,
        Branch::SenderTransferExpired,
        Branch::SenderTransferNotExpired,
        Branch::SenderTransferNonceMismatch,
        Branch::SenderTransferPending,
        Branch::SenderTransferNotConsenter,
        Branch::RefundTargetNotSender,
        Branch::RefundTargetUnchanged,
        Branch::WithdrawManyEmpty,
        Branch::WithdrawManyTooLarge,
        Branch::WithdrawManyDuplicateIds,
        Branch::WithdrawManyNotStreamRecipient,
        Branch::WithdrawManyTotalOverflow,
        Branch::PauseNotAuthorized,
        Branch::PauseAlreadyPaused,
        Branch::ResumeNotPaused,
        Branch::AdvanceExceedsMaxLtv,
        Branch::AdvanceAmountNonPositive,
        Branch::AdvanceAlreadyActive,
        Branch::AdvanceNotFound,
        Branch::AdvanceRepaymentNonPositive,
        Branch::AdvanceRepaymentExceedsBalance,
        Branch::InvalidLtvBps,
        Branch::StreamNotEligibleForAdvance,
        Branch::ConditionNotMet,
        Branch::ConditionExpired,
        Branch::ConditionAlreadyRegistered,
        Branch::ConditionNotFound,
        Branch::ConditionAlreadySatisfied,
        Branch::InvalidConditionThreshold,
        Branch::NotConditionPublisher,
        Branch::ConditionAttestationStale,
        Branch::TemplateNotFound,
        Branch::TemplateAlreadyApproved,
        Branch::TemplateVersionMismatch,
        Branch::TemplateValidationFailed,
        Branch::TemplateRateInvalid,
        Branch::HookAlreadyRegistered,
        Branch::HookNotFound,
        Branch::HookReentrancyBlocked,
        Branch::HookExecutionFailed,
        Branch::InvalidHookSelector,
        Branch::CreateDepositBelowMinimum,
        Branch::ScheduleDepositBelowMinimum,
        Branch::WithdrawBelowMinimum,
        Branch::WithdrawMaxBelowMinimum,
        Branch::SweepStreamActive,
        Branch::SweepGraceNotElapsed,
        Branch::SweepStreamEncumbered,
        Branch::LineageStreamEncumbered,
        Branch::SplitAllocationOutOfRange,
        Branch::SplitEndBeforeParent,
        Branch::SplitDurationTooLong,
        Branch::LineageWindowElapsed,
        Branch::MergeSameStream,
        Branch::MergeIncompatible,
        Branch::LineageConservationViolated,
        Branch::CreateWithNftMintFailed,
        Branch::CreateWithNftLinkMismatch,
        Branch::CreateWithNftReentrancyBlocked,
        Branch::SwapNotFound,
        Branch::SwapAlreadyActive,
        Branch::SwapIncompatibleStreams,
        Branch::SwapNotProposed,
        Branch::SwapProposalExpired,
        Branch::SwapNotCounterparty,
        Branch::SwapAlreadyUnwound,
        Branch::SwapInvariantViolation,
    ];

    /// The entrypoint(s) through which this branch can fire. Shared helpers
    /// (storage lookups, accrual math) can be reached from several entrypoints;
    /// the matrix lists them all.
    pub const fn entrypoints(self) -> &'static [&'static str] {
        match self {
            Branch::CreateDepositNonPositive
            | Branch::CreateStartTimeInPast
            | Branch::CreateInvalidTimeRange
            | Branch::CreateDurationTooLong => &["create_stream", "create_streams"],
            Branch::CreateBatchEmpty | Branch::CreateBatchTooLarge => &["create_streams_batch"],
            Branch::WithdrawAmountNonPositive | Branch::WithdrawAmountExceedsAvailable => {
                &["withdraw"]
            }
            Branch::WithdrawMaxNothingToWithdraw => &["withdraw_max", "withdraw_many"],
            Branch::WithdrawManyEmpty
            | Branch::WithdrawManyTooLarge
            | Branch::WithdrawManyDuplicateIds => &["withdraw_many"],
            Branch::WithdrawManyNotStreamRecipient => &["withdraw_many"],
            Branch::WithdrawManyTotalOverflow => &["withdraw_many"],
            Branch::CancelStreamNotCancellable | Branch::CancelStreamNotAuthorized => {
                &["cancel_stream"]
            }
            Branch::TopUpAmountNonPositive | Branch::TopUpDepositOverflow => &["top_up"],
            Branch::CancelDuringDispute => &["cancel_stream"],
            Branch::TopUpDuringDispute => &["top_up"],
            Branch::RaiseDisputeAlreadyActive => &["raise_dispute"],
            Branch::DisputeNotOpen => &["get_dispute", "resolve_dispute", "expire_dispute"],
            Branch::ExpireDisputeTooEarly => &["expire_dispute"],
            Branch::ResolveCallerNotSender => &["resolve_dispute"],
            Branch::StreamNotFound => &[
                "get_stream",
                "available",
                "withdraw",
                "withdraw_max",
                "withdraw_many",
                "cancel_stream",
                "top_up",
                "raise_dispute",
                "expire_dispute",
                "resolve_dispute",
                "required_dispute_bond",
                "sponsored_withdraw",
                "propose_ownership_transfer",
                "accept_ownership_transfer",
                "propose_rate_change",
                "accept_rate_change",
                "propose_sender_transfer",
                "accept_sender_transfer",
                "set_refund_target",
                "stream_record_version",
                "migrate_stream_version",
                "refund_target",
                "sender_history",
                "pause_stream",
                "resume_stream",
                "sweep_stream",
                "split_stream",
                "merge_streams",
            ],
            Branch::StreamNotActive => &[
                "withdraw",
                "withdraw_max",
                "withdraw_many",
                "cancel_stream",
                "top_up",
                "raise_dispute",
                "sponsored_withdraw",
                "propose_ownership_transfer",
                "accept_ownership_transfer",
                "propose_rate_change",
                "accept_rate_change",
                "propose_sender_transfer",
                "accept_sender_transfer",
                "set_refund_target",
                "pause_stream",
                "resume_stream",
                "split_stream",
                "merge_streams",
            ],
            Branch::CapacityOverflow => &[
                "create_stream",
                "top_up",
                "accept_rate_change",
                "split_stream",
                "merge_streams",
            ],
            Branch::RateProductOverflow => &[
                "streamed_at",
                "available",
                "withdraw",
                "withdraw_max",
                "withdraw_many",
                "cancel_stream",
                "sponsored_withdraw",
                "accept_rate_change",
            ],
            Branch::AvailableBalanceOverflow => {
                &["available", "withdraw", "withdraw_max", "withdraw_many"]
            }
            Branch::CancelSplitOverflow => &["cancel_stream"],
            Branch::SetFeeRateTooHigh => &["set_fee_bps"],
            Branch::GovernorNotAllowed => &[
                "set_fee_bps",
                "nominate_governor",
                "withdraw_treasury",
                "set_frozen",
                "propose_upgrade",
                "cancel_upgrade",
                "execute_upgrade",
                "migrate_storage",
                "set_stream_policy",
                "governance_bootstrap",
            ],
            Branch::AcceptGovernorNoPending | Branch::AcceptGovernorNotNominee => {
                &["accept_governor"]
            }
            Branch::WithdrawTreasuryAmountNonPositive | Branch::WithdrawTreasuryExceedsBalance => {
                &["withdraw_treasury"]
            }
            Branch::PayoutOverflow => &[
                "withdraw",
                "withdraw_max",
                "withdraw_many",
                "sponsored_withdraw",
            ],
            // ----------------------------------------------------- sponsor module
            Branch::RegisterLimitNonPositive => &["register_sponsor"],
            Branch::SponsoredWithdrawAmountNonPositive
            | Branch::SponsoredWithdrawAmountExceedsAvailable
            | Branch::SponsorNotFound
            | Branch::SponsorInactive
            | Branch::BeneficiaryNotEnrolled
            | Branch::ClaimExpired
            | Branch::ClaimNonceReplay
            | Branch::SponsorBudgetPeriodExceeded
            | Branch::SponsorBudgetBeneficiaryExceeded => &["sponsored_withdraw"],
            Branch::IntentNotFound => &[
                "get_intent",
                "execute_scheduled",
                "cancel_scheduled",
                "reclaim_expired",
                "admin_consume_legacy_intent",
            ],
            Branch::IntentNotPending => &[
                "execute_scheduled",
                "cancel_scheduled",
                "reclaim_expired",
                "admin_consume_legacy_intent",
            ],
            Branch::IntentNotYetExecutable
            | Branch::IntentExpired
            | Branch::IntentParamsMismatch => &["execute_scheduled"],
            Branch::IntentNotCancellable => &["cancel_scheduled"],
            Branch::ScheduleInvalidParameters => &["schedule_stream"],
            Branch::IntentNotExpired => &["reclaim_expired"],
            Branch::CreateDepositTransferFailed => &["create_stream", "create_streams"],
            Branch::TopUpTransferFailed => &["top_up"],
            Branch::RecipientPayoutFailed => {
                &["withdraw", "withdraw_max", "withdraw_many", "cancel_stream"]
            }
            Branch::SenderRefundFailed => &["cancel_stream"],
            Branch::TreasuryPayoutFailed => &["withdraw_treasury"],
            Branch::PolicyAssetNotAllowed => &["create_stream", "create_streams"],
            Branch::ContractFrozen => &[
                "create_stream",
                "create_streams",
                "withdraw",
                "withdraw_max",
                "withdraw_many",
                "cancel_stream",
                "top_up",
                "propose_ownership_transfer",
                "accept_ownership_transfer",
                "cancel_ownership_transfer",
                "propose_rate_change",
                "accept_rate_change",
                "cancel_rate_change",
                "propose_sender_transfer",
                "accept_sender_transfer",
                "expire_sender_transfer",
                "set_refund_target",
                "create_stream_with_refund",
                "migrate_stream_version",
                "sweep_stream",
            ],
            Branch::MigrationNotFrozen | Branch::AlreadyMigrated => &["migrate_storage"],
            Branch::MigrationBeginSessionActive => {
                &["migration_begin_export", "migration_begin_import"]
            }
            Branch::MigrationNoSession => &[
                "migration_export_page",
                "migration_finalize_export",
                "migration_begin_import",
                "migration_import_page",
                "migration_finalize_import",
            ],
            Branch::MigrationImportProofInvalid => &["migration_import_page"],
            Branch::MigrationImportRootMismatch => &["migration_import_page"],
            Branch::MigrationImportRootConsumed => &["migration_begin_import"],
            Branch::MigrationImportTargetNotFresh => &["migration_begin_import"],
            Branch::MigrationFinalizeImportIncomplete => &["migration_finalize_import"],
            Branch::MigrationConservationTotalMismatch => &["migration_finalize_import"],
            Branch::MigrationImportPageReplay => &["migration_import_page"],
            Branch::MigrationImportPageOutOfRange => &["migration_import_page"],
            Branch::MigrationSourceExportNotFinal => &["migration_begin_import"],
            Branch::MigrationExportRecordMismatch => &["migration_export_page"],
            Branch::MigrationExportPageOutOfOrder => &["migration_export_page"],
            Branch::MigrationPageTooLarge => &["migration_export_page", "migration_import_page"],
            Branch::ExecuteUpgradeNoPending | Branch::TimelockNotExpired => &["execute_upgrade"],
            Branch::CancelUpgradeNoPending => &["cancel_upgrade"],
            Branch::UpgradeDelayTooShort => &["propose_upgrade"],
            Branch::PolicyDepositBelowFloor
            | Branch::PolicyRateBelowFloor
            | Branch::PolicyRateAboveCeiling => &["create_stream", "create_streams", "top_up"],
            Branch::PolicyDurationBelowFloor | Branch::PolicyDurationAboveCeiling => {
                &["create_stream", "create_streams"]
            }
            Branch::InvalidOracleThreshold => &["set_oracle_config"],
            Branch::OraclePublishersNotConfigured
            | Branch::OracleReportTooOld
            | Branch::NotOraclePublisher => &["submit_oracle_time"],
            Branch::ProposeNotAuthorized | Branch::ProposeInvalidTarget => {
                &["propose_ownership_transfer", "propose_sender_transfer"]
            }
            Branch::ProposeAlreadyPending => &["propose_ownership_transfer"],
            Branch::AcceptNotTarget | Branch::OwnershipProposalExpired => {
                &["accept_ownership_transfer"]
            }
            Branch::NoPendingOwnership => {
                &["accept_ownership_transfer", "cancel_ownership_transfer"]
            }
            Branch::CancelProposalNotProposer => &["cancel_ownership_transfer"],
            // ------------------------------------------------------------ governance
            Branch::GovernanceAlreadyInitialized => &["set_admin_contract"],
            Branch::AdminApplyNotAdmin => &["admin_apply", "admin_consume_legacy_intent"],
            Branch::GovernanceTimelockRequired => &[
                "set_stream_policy",
                "migrate_storage",
                "set_oracle_config",
                "migration_begin_export",
                "migration_begin_import",
            ],
            // ---------------------------------------------- rate renegotiation
            Branch::RateProposeNotAuthorized
            | Branch::RateProposalAmountNonPositive
            | Branch::RateProposalPending => &["propose_rate_change"],
            // A stream can reach `end_time` while an offer is open, so both
            // sides of the handshake can find the window already elapsed.
            Branch::RateProposalWindowElapsed => &["propose_rate_change", "accept_rate_change"],
            Branch::RateAcceptNotTarget
            | Branch::RateAcceptStaleParties
            | Branch::RateProposalExpired
            | Branch::RateReserveOverflow
            | Branch::RateHeadroomUnderflow
            | Branch::RateSegmentLimitReached
            | Branch::RatePolicyBelowFloor
            | Branch::RatePolicyAboveCeiling
            | Branch::RateTopUpTransferFailed
            | Branch::RateRefundFailed => &["accept_rate_change"],
            // ------------------------------------------------------- pause / resume
            Branch::PauseNotAuthorized => &["pause_stream", "resume_stream"],
            Branch::PauseAlreadyPaused => &["pause_stream"],
            Branch::ResumeNotPaused => &["resume_stream"],
            Branch::NoPendingRateChange => &["accept_rate_change", "cancel_rate_change"],
            Branch::RateCancelNotProposer => &["cancel_rate_change"],
            Branch::RateSegmentSumOverflow => &[
                "available",
                "withdraw",
                "withdraw_max",
                "cancel_stream",
                "sponsored_withdraw",
                "accept_rate_change",
                "top_up",
            ],
            Branch::SchemaVersionUnsupported => &[
                "get_stream",
                "available",
                "withdraw",
                "withdraw_max",
                "withdraw_many",
                "cancel_stream",
                "top_up",
                "sponsored_withdraw",
                "stream_record_version",
                "migrate_stream_version",
            ],
            Branch::SenderTransferNotFound => &["accept_sender_transfer", "expire_sender_transfer"],
            Branch::SenderTransferExpired | Branch::SenderTransferNonceMismatch => {
                &["accept_sender_transfer"]
            }
            Branch::SenderTransferNotExpired => &["expire_sender_transfer"],
            Branch::SenderTransferPending => &["propose_sender_transfer"],
            Branch::SenderTransferNotConsenter => &["accept_sender_transfer"],
            Branch::RefundTargetNotSender => &["set_refund_target"],
            Branch::RefundTargetUnchanged => &["create_stream_with_refund", "set_refund_target"],
            // ----------------------------------------------------------- receivables
            Branch::AdvanceExceedsMaxLtv
            | Branch::AdvanceAmountNonPositive
            | Branch::AdvanceAlreadyActive
            | Branch::StreamNotEligibleForAdvance => &["draw_advance"],
            Branch::AdvanceNotFound
            | Branch::AdvanceRepaymentNonPositive
            | Branch::AdvanceRepaymentExceedsBalance => &["repay_advance"],
            Branch::InvalidLtvBps => &["set_receivables_config", "draw_advance"],
            // --------------------------------------------------- conditional streams
            Branch::ConditionNotMet => &["withdraw", "withdraw_max"],
            Branch::ConditionExpired => &["register_condition", "attest_condition"],
            Branch::ConditionAlreadyRegistered => &["register_condition"],
            Branch::ConditionNotFound => &["attest_condition"],
            Branch::ConditionAlreadySatisfied => &["attest_condition"],
            Branch::InvalidConditionThreshold => &["register_condition"],
            Branch::NotConditionPublisher => &["attest_condition"],
            Branch::ConditionAttestationStale => &["attest_condition"],
            // ------------------------------------------------------ stream templates
            Branch::TemplateNotFound => &["instantiate_template"],
            Branch::TemplateAlreadyApproved
            | Branch::TemplateVersionMismatch
            | Branch::TemplateValidationFailed
            | Branch::TemplateRateInvalid => &["approve_template"],
            // ------------------------------------------------------ integrator hooks
            Branch::HookAlreadyRegistered | Branch::InvalidHookSelector => &["register_hook"],
            // ------------------------------------------- dust economics (#78)
            Branch::CreateDepositBelowMinimum => {
                &["create_stream", "create_streams", "create_streams_batch"]
            }
            Branch::ScheduleDepositBelowMinimum => &["schedule_stream"],
            Branch::WithdrawBelowMinimum => &["withdraw"],
            Branch::WithdrawMaxBelowMinimum => &["withdraw_max"],
            Branch::SweepStreamActive
            | Branch::SweepGraceNotElapsed
            | Branch::SweepStreamEncumbered => &["sweep_stream"],
            Branch::HookNotFound => &["unregister_hook"],
            Branch::HookReentrancyBlocked | Branch::HookExecutionFailed => &["dispatch_hook"],
            // ------------------------------------------- stream lineage (#197)
            Branch::LineageStreamEncumbered
            | Branch::LineageWindowElapsed
            | Branch::LineageConservationViolated => &["split_stream", "merge_streams"],
            Branch::SplitAllocationOutOfRange
            | Branch::SplitEndBeforeParent
            | Branch::SplitDurationTooLong => &["split_stream"],
            Branch::MergeSameStream | Branch::MergeIncompatible => &["merge_streams"],
            Branch::CreateWithNftMintFailed
            | Branch::CreateWithNftLinkMismatch
            | Branch::CreateWithNftReentrancyBlocked => &["create_stream_with_nft"],
            Branch::SwapNotFound => &[
                "accept_swap",
                "cancel_swap_proposal",
                "settle_swap",
                "unwind_swap",
            ],
            Branch::SwapAlreadyActive | Branch::SwapIncompatibleStreams => &["propose_swap"],
            Branch::SwapNotProposed | Branch::SwapProposalExpired | Branch::SwapNotCounterparty => {
                &["accept_swap"]
            }
            Branch::SwapAlreadyUnwound => &["unwind_swap"],
            Branch::SwapInvariantViolation => {
                &["propose_swap", "accept_swap", "settle_swap", "unwind_swap"]
            }
        }
    }

    /// The error code this branch returns. Exhaustive by construction: adding a
    /// branch without a code is a compile error, which is what makes "no branch
    /// without a code" a property of the type system rather than a convention.
    pub const fn error(self) -> StreamError {
        match self {
            Branch::CreateDepositNonPositive => StreamError::ZeroAmount,
            Branch::CreateStartTimeInPast => StreamError::StartTimeInPast,
            Branch::CreateInvalidTimeRange => StreamError::InvalidTimeRange,
            Branch::CreateDurationTooLong => StreamError::DurationTooLong,
            Branch::WithdrawAmountNonPositive => StreamError::ZeroAmount,
            Branch::WithdrawAmountExceedsAvailable => StreamError::AmountExceedsAvailable,
            Branch::WithdrawMaxNothingToWithdraw => StreamError::NothingToWithdraw,
            Branch::CancelStreamNotCancellable => StreamError::StreamNotCancellable,
            Branch::CancelStreamNotAuthorized => StreamError::NotAuthorized,
            Branch::TopUpAmountNonPositive => StreamError::ZeroAmount,
            Branch::TopUpDepositOverflow => StreamError::MathOverflow,
            Branch::CancelDuringDispute => StreamError::DisputeActive,
            Branch::TopUpDuringDispute => StreamError::DisputeActive,
            Branch::RaiseDisputeAlreadyActive => StreamError::DisputeActive,
            Branch::DisputeNotOpen => StreamError::DisputeNotFound,
            Branch::ExpireDisputeTooEarly => StreamError::DisputeNotExpired,
            Branch::ResolveCallerNotSender => StreamError::NotAuthorized,
            Branch::StreamNotFound => StreamError::StreamNotFound,
            Branch::StreamNotActive => StreamError::StreamNotActive,
            Branch::CapacityOverflow => StreamError::MathOverflow,
            Branch::RateProductOverflow => StreamError::MathOverflow,
            Branch::AvailableBalanceOverflow => StreamError::MathOverflow,
            Branch::CancelSplitOverflow => StreamError::MathOverflow,
            Branch::PayoutOverflow => StreamError::MathOverflow,
            Branch::SetFeeRateTooHigh => StreamError::FeeRateTooHigh,
            Branch::GovernorNotAllowed | Branch::AcceptGovernorNotNominee => {
                StreamError::NotGovernor
            }
            Branch::AcceptGovernorNoPending => StreamError::NoPendingGovernor,
            Branch::WithdrawTreasuryAmountNonPositive => StreamError::ZeroAmount,
            Branch::WithdrawTreasuryExceedsBalance => StreamError::InsufficientTreasuryBalance,
            Branch::RegisterLimitNonPositive => StreamError::ZeroAmount,
            Branch::SponsoredWithdrawAmountNonPositive => StreamError::ZeroAmount,
            Branch::SponsoredWithdrawAmountExceedsAvailable => StreamError::AmountExceedsAvailable,
            Branch::SponsorNotFound => StreamError::SponsorNotFound,
            Branch::SponsorInactive => StreamError::SponsorInactive,
            Branch::BeneficiaryNotEnrolled => StreamError::BeneficiaryNotEnrolled,
            Branch::ClaimExpired => StreamError::ClaimExpired,
            Branch::ClaimNonceReplay => StreamError::ClaimNonceReplay,
            Branch::SponsorBudgetPeriodExceeded => StreamError::SponsorBudgetExceeded,
            Branch::SponsorBudgetBeneficiaryExceeded => StreamError::BeneficiaryBudgetExceeded,
            Branch::IntentNotFound => StreamError::IntentNotFound,
            Branch::IntentNotPending => StreamError::IntentNotPending,
            Branch::IntentNotYetExecutable => StreamError::IntentNotYetExecutable,
            Branch::IntentExpired => StreamError::IntentExpired,
            Branch::IntentNotCancellable => StreamError::IntentNotCancellable,
            Branch::ScheduleInvalidParameters => StreamError::InvalidScheduleParameters,
            Branch::IntentParamsMismatch => StreamError::IntentParamsMismatch,
            Branch::IntentNotExpired => StreamError::IntentNotExpired,
            Branch::CreateDepositTransferFailed => StreamError::DepositTransferFailed,
            Branch::TopUpTransferFailed => StreamError::TopUpTransferFailed,
            Branch::RecipientPayoutFailed => StreamError::RecipientPayoutFailed,
            Branch::SenderRefundFailed => StreamError::SenderRefundFailed,
            Branch::TreasuryPayoutFailed => StreamError::TreasuryPayoutFailed,
            Branch::PolicyAssetNotAllowed => StreamError::PolicyAssetNotAllowed,
            Branch::CreateBatchEmpty => StreamError::BatchEmpty,
            Branch::CreateBatchTooLarge => StreamError::BatchTooLarge,
            Branch::ContractFrozen => StreamError::ContractFrozen,
            Branch::MigrationNotFrozen => StreamError::ContractNotFrozen,
            Branch::ExecuteUpgradeNoPending | Branch::CancelUpgradeNoPending => {
                StreamError::NoPendingUpgrade
            }
            Branch::TimelockNotExpired => StreamError::TimelockNotExpired,
            Branch::UpgradeDelayTooShort => StreamError::UpgradeDelayTooShort,
            Branch::AlreadyMigrated => StreamError::AlreadyMigrated,
            Branch::MigrationBeginSessionActive => StreamError::MigrationSessionActive,
            Branch::MigrationNoSession => StreamError::MigrationSessionNotFound,
            Branch::MigrationImportProofInvalid => StreamError::MigrationProofInvalid,
            Branch::MigrationImportRootMismatch => StreamError::MigrationRootMismatch,
            Branch::MigrationImportRootConsumed => StreamError::MigrationRootConsumed,
            Branch::MigrationImportTargetNotFresh => StreamError::MigrationTargetNotFresh,
            Branch::MigrationFinalizeImportIncomplete => StreamError::MigrationImportIncomplete,
            Branch::MigrationConservationTotalMismatch => {
                StreamError::MigrationConservationMismatch
            }
            Branch::MigrationImportPageReplay => StreamError::MigrationPageAlreadyImported,
            Branch::MigrationImportPageOutOfRange => StreamError::MigrationPageOutOfRange,
            Branch::MigrationSourceExportNotFinal => StreamError::MigrationSourceNotFinalized,
            Branch::MigrationExportRecordMismatch => StreamError::MigrationRecordMismatch,
            Branch::MigrationExportPageOutOfOrder => StreamError::MigrationExportOrderViolation,
            Branch::MigrationPageTooLarge => StreamError::MigrationPageTooLarge,
            Branch::PolicyRateBelowFloor => StreamError::PolicyRateBelowFloor,
            Branch::PolicyRateAboveCeiling => StreamError::PolicyRateAboveCeiling,
            Branch::PolicyDurationBelowFloor => StreamError::PolicyDurationBelowFloor,
            Branch::PolicyDurationAboveCeiling => StreamError::PolicyDurationAboveCeiling,
            Branch::PolicyDepositBelowFloor => StreamError::PolicyDepositBelowFloor,
            Branch::InvalidOracleThreshold => StreamError::InvalidOracleThreshold,
            Branch::OraclePublishersNotConfigured => StreamError::OraclePublishersNotConfigured,
            Branch::OracleReportTooOld => StreamError::OracleReportTooOld,
            Branch::NotOraclePublisher => StreamError::NotOraclePublisher,
            Branch::ProposeNotAuthorized
            | Branch::AcceptNotTarget
            | Branch::CancelProposalNotProposer => StreamError::NotAuthorized,
            Branch::ProposeInvalidTarget => StreamError::InvalidTransferTarget,
            Branch::ProposeAlreadyPending => StreamError::OwnershipProposalPending,
            Branch::OwnershipProposalExpired => StreamError::OwnershipProposalExpired,
            Branch::NoPendingOwnership => StreamError::NoPendingOwnership,
            // ---------------------------------------------- rate renegotiation
            Branch::RateProposeNotAuthorized
            | Branch::RateAcceptNotTarget
            | Branch::RateAcceptStaleParties
            | Branch::RateCancelNotProposer => StreamError::NotAuthorized,
            Branch::RateProposalAmountNonPositive => StreamError::ZeroAmount,
            Branch::RateProposalWindowElapsed => StreamError::InvalidTimeRange,
            Branch::RateProposalPending => StreamError::RateProposalPending,
            Branch::RateProposalExpired => StreamError::RateProposalExpired,
            Branch::NoPendingRateChange => StreamError::NoPendingRateChange,
            Branch::RateReserveOverflow
            | Branch::RateSegmentSumOverflow
            | Branch::RateHeadroomUnderflow => StreamError::MathOverflow,
            Branch::RateSegmentLimitReached => StreamError::TooManyRateSegments,
            Branch::RatePolicyBelowFloor => StreamError::PolicyRateBelowFloor,
            Branch::RatePolicyAboveCeiling => StreamError::PolicyRateAboveCeiling,
            Branch::RateTopUpTransferFailed => StreamError::TopUpTransferFailed,
            Branch::RateRefundFailed => StreamError::SenderRefundFailed,
            // ------------------------------------------------------- pause / resume
            Branch::PauseNotAuthorized => StreamError::NotAuthorized,
            Branch::PauseAlreadyPaused | Branch::ResumeNotPaused => {
                StreamError::InvalidPauseTransition
            }
            Branch::GovernanceAlreadyInitialized => StreamError::GovernanceAlreadyInitialized,
            Branch::GovernanceTimelockRequired => StreamError::GovernanceTimelockRequired,
            Branch::AdminApplyNotAdmin => StreamError::NotAuthorized,
            Branch::SchemaVersionUnsupported => StreamError::SchemaVersionUnsupported,
            Branch::SenderTransferNotFound => StreamError::SenderTransferNotFound,
            Branch::SenderTransferExpired => StreamError::SenderTransferExpired,
            Branch::SenderTransferNotExpired => StreamError::SenderTransferNotExpired,
            Branch::SenderTransferNonceMismatch => StreamError::SenderTransferNonceMismatch,
            Branch::SenderTransferPending => StreamError::SenderTransferPending,
            Branch::SenderTransferNotConsenter => StreamError::SenderTransferNotConsenter,
            Branch::RefundTargetNotSender => StreamError::RefundTargetNotSender,
            Branch::RefundTargetUnchanged => StreamError::RefundTargetUnchanged,
            Branch::WithdrawManyEmpty => StreamError::WithdrawBatchEmpty,
            Branch::WithdrawManyTooLarge => StreamError::WithdrawBatchTooLarge,
            Branch::WithdrawManyDuplicateIds => StreamError::WithdrawDuplicateStreamIds,
            Branch::WithdrawManyNotStreamRecipient => StreamError::NotAuthorized,
            Branch::WithdrawManyTotalOverflow => StreamError::MathOverflow,
            // ----------------------------------------------------------- receivables
            Branch::AdvanceExceedsMaxLtv => StreamError::AdvanceExceedsMaxLtv,
            Branch::AdvanceAmountNonPositive => StreamError::AdvanceAmountNonPositive,
            Branch::AdvanceAlreadyActive => StreamError::AdvanceAlreadyActive,
            Branch::AdvanceNotFound => StreamError::AdvanceNotFound,
            Branch::AdvanceRepaymentNonPositive => StreamError::AdvanceRepaymentNonPositive,
            Branch::AdvanceRepaymentExceedsBalance => StreamError::AdvanceRepaymentExceedsBalance,
            Branch::InvalidLtvBps => StreamError::InvalidLtvBps,
            Branch::StreamNotEligibleForAdvance => StreamError::StreamNotEligibleForAdvance,
            // --------------------------------------------------- conditional streams
            Branch::ConditionNotMet => StreamError::ConditionNotMet,
            Branch::ConditionExpired => StreamError::ConditionExpired,
            Branch::ConditionAlreadyRegistered => StreamError::ConditionAlreadyRegistered,
            Branch::ConditionNotFound => StreamError::ConditionNotFound,
            Branch::ConditionAlreadySatisfied => StreamError::ConditionAlreadySatisfied,
            Branch::InvalidConditionThreshold => StreamError::InvalidConditionThreshold,
            Branch::NotConditionPublisher => StreamError::NotConditionPublisher,
            Branch::ConditionAttestationStale => StreamError::ConditionAttestationStale,
            // ------------------------------------------------------ stream templates
            Branch::TemplateNotFound => StreamError::TemplateNotFound,
            Branch::TemplateAlreadyApproved => StreamError::TemplateAlreadyApproved,
            Branch::TemplateVersionMismatch => StreamError::TemplateVersionMismatch,
            Branch::TemplateValidationFailed => StreamError::TemplateValidationFailed,
            Branch::TemplateRateInvalid => StreamError::TemplateRateInvalid,
            // ------------------------------------------------------ integrator hooks
            Branch::HookAlreadyRegistered => StreamError::HookAlreadyRegistered,
            Branch::HookNotFound => StreamError::HookNotFound,
            Branch::HookReentrancyBlocked => StreamError::HookReentrancyBlocked,
            Branch::HookExecutionFailed => StreamError::HookExecutionFailed,
            Branch::InvalidHookSelector => StreamError::InvalidHookSelector,
            // ------------------------------------------- dust economics (#78)
            Branch::CreateDepositBelowMinimum | Branch::ScheduleDepositBelowMinimum => {
                StreamError::DepositBelowMinimum
            }
            Branch::WithdrawBelowMinimum | Branch::WithdrawMaxBelowMinimum => {
                StreamError::ClaimBelowMinimum
            }
            Branch::SweepStreamActive
            | Branch::SweepGraceNotElapsed
            | Branch::SweepStreamEncumbered => StreamError::StreamNotSweepable,
            // ------------------------------------------- stream lineage (#197)
            Branch::LineageStreamEncumbered => StreamError::StreamEncumbered,
            Branch::SplitAllocationOutOfRange => StreamError::InvalidSplitAllocation,
            Branch::SplitEndBeforeParent => StreamError::InvalidLineageEndTime,
            Branch::SplitDurationTooLong => StreamError::DurationTooLong,
            Branch::LineageWindowElapsed => StreamError::LineageWindowElapsed,
            Branch::MergeSameStream => StreamError::MergeSameStream,
            Branch::MergeIncompatible => StreamError::MergeIncompatibleStreams,
            Branch::LineageConservationViolated => StreamError::MathOverflow,
            Branch::CreateWithNftMintFailed => StreamError::NftMintFailed,
            Branch::CreateWithNftLinkMismatch => StreamError::NftLinkMismatch,
            Branch::CreateWithNftReentrancyBlocked => StreamError::AtomicMintReentrancyBlocked,
            Branch::SwapNotFound => StreamError::SwapNotFound,
            Branch::SwapAlreadyActive => StreamError::SwapAlreadyActive,
            Branch::SwapIncompatibleStreams => StreamError::SwapIncompatibleStreams,
            Branch::SwapNotProposed => StreamError::SwapNotProposed,
            Branch::SwapProposalExpired => StreamError::SwapProposalExpired,
            Branch::SwapNotCounterparty => StreamError::SwapNotCounterparty,
            Branch::SwapAlreadyUnwound => StreamError::SwapAlreadyUnwound,
            Branch::SwapInvariantViolation => StreamError::SwapInvariantViolation,
        }
    }

    /// Human-readable condition, used to generate `docs/ERROR_SURFACE.md`.
    pub const fn condition(self) -> &'static str {
        match self {
            Branch::CreateDepositNonPositive => "deposit_amount is zero or negative",
            Branch::CreateStartTimeInPast => "start_time is before the current ledger timestamp",
            Branch::CreateInvalidTimeRange => {
                "end_time is not strictly after start_time (zero or negative duration)"
            }
            Branch::CreateDurationTooLong => "duration exceeds MAX_DURATION_SECONDS (100 years)",
            Branch::WithdrawAmountNonPositive => "withdraw amount is zero or negative",
            Branch::WithdrawAmountExceedsAvailable => {
                "amount exceeds the accrued-but-unwithdrawn balance"
            }
            Branch::WithdrawMaxNothingToWithdraw => {
                "nothing has accrued yet, or everything accrued was already withdrawn"
            }
            Branch::CancelStreamNotCancellable => {
                "the recipient calls cancel_stream on a stream created non-cancelable"
            }
            Branch::CancelStreamNotAuthorized => {
                "the caller is neither the sender nor the recipient"
            }
            Branch::TopUpAmountNonPositive => "top-up amount is zero or negative",
            Branch::TopUpDepositOverflow => "deposit + amount would overflow i128",
            Branch::CancelDuringDispute => "an open dispute freezes cancel_stream",
            Branch::TopUpDuringDispute => "an open dispute freezes top_up",
            Branch::RaiseDisputeAlreadyActive => "raise_dispute called while a dispute is open",
            Branch::DisputeNotOpen => "no open dispute exists on the stream",
            Branch::ExpireDisputeTooEarly => {
                "expire_dispute called before the dispute timelock elapsed"
            }
            Branch::ResolveCallerNotSender => "resolve_dispute called by a non-sender",
            Branch::StreamNotFound => "no stream is stored under the id",
            Branch::StreamNotActive => "the stream status is Cancelled or Depleted",
            Branch::CapacityOverflow => "deposit * duration would overflow u128",
            Branch::RateProductOverflow => "deposit * elapsed would overflow u128",
            Branch::AvailableBalanceOverflow => {
                "withdrawn exceeds streamed (an invariant-violating stored stream)"
            }
            Branch::CancelSplitOverflow => "the cancel pro-rata split would underflow",
            Branch::PayoutOverflow => "withdrawn + amount would overflow i128",
            Branch::SetFeeRateTooHigh => "new_fee_bps exceeds MAX_FEE_BPS (the protocol cap)",
            Branch::GovernorNotAllowed => "the caller is not the treasury governor",
            Branch::AcceptGovernorNoPending => "accept_governor with no nomination pending",
            Branch::AcceptGovernorNotNominee => "the caller is not the nominated governor",
            Branch::WithdrawTreasuryAmountNonPositive => {
                "treasury withdrawal amount is zero or negative"
            }
            Branch::WithdrawTreasuryExceedsBalance => {
                "amount exceeds fees collected minus fees already withdrawn"
            }
            Branch::RegisterLimitNonPositive => {
                "a sponsor budget cap (per-period or per-beneficiary) is zero or negative"
            }
            Branch::SponsoredWithdrawAmountNonPositive => {
                "a sponsored claim requests a zero or negative payout"
            }
            Branch::SponsoredWithdrawAmountExceedsAvailable => {
                "a sponsored claim exceeds the stream's accrued-but-unwithdrawn balance"
            }
            Branch::SponsorNotFound => "no sponsor budget is registered for the address",
            Branch::SponsorInactive => "the sponsor's budget is paused (inactive)",
            Branch::BeneficiaryNotEnrolled => {
                "the beneficiary has not enrolled an ed25519 consent key"
            }
            Branch::ClaimExpired => "the relayed claim was submitted after its deadline",
            Branch::ClaimNonceReplay => "the claim's nonce was already spent for this pair",
            Branch::SponsorBudgetPeriodExceeded => {
                "the claim would exceed the sponsor's per-period budget cap"
            }
            Branch::SponsorBudgetBeneficiaryExceeded => {
                "the claim would exceed the per-beneficiary budget cap"
            }
            Branch::IntentNotFound => "no scheduled intent is stored under the id",
            Branch::IntentNotPending => "the intent is already executed, cancelled, or expired",
            Branch::IntentNotYetExecutable => "the next occurrence has not reached execute_after",
            Branch::IntentExpired => "the intent has reached expires_at",
            Branch::IntentNotCancellable => "the execution window opened before cancellation",
            Branch::ScheduleInvalidParameters => {
                "schedule parameters are inconsistent or out of bounds"
            }
            Branch::IntentParamsMismatch => {
                "stored parameters do not match the authorization commitment"
            }
            Branch::IntentNotExpired => "the intent has not reached expires_at",
            Branch::CreateDepositTransferFailed => {
                "the token refuses the deposit (+fee) pull (allowance, balance, or a non-compliant token)"
            }
            Branch::TopUpTransferFailed => {
                "the token refuses the pull of the added funds"
            }
            Branch::RecipientPayoutFailed => {
                "the token refuses a payout to the recipient"
            }
            Branch::SenderRefundFailed => "the token refuses the refund to the sender",
            Branch::TreasuryPayoutFailed => {
                "the token refuses the payout of collected protocol fees"
            }
            Branch::PolicyAssetNotAllowed => {
                "the asset is not permitted by the policy module allowlist"
            }
            Branch::CreateBatchEmpty => "entries is empty",
            Branch::CreateBatchTooLarge => "entries length exceeds MAX_BATCH",
            Branch::ContractFrozen => "the contract is frozen for maintenance or upgrade",
            Branch::MigrationNotFrozen => "storage migration requires the contract to be frozen",
            Branch::ExecuteUpgradeNoPending => "execute_upgrade called with no upgrade pending",
            Branch::CancelUpgradeNoPending => "cancel_upgrade called with no upgrade pending",
            Branch::TimelockNotExpired => "upgrade timelock delay has not yet expired",
            Branch::UpgradeDelayTooShort => {
                "proposed upgrade delay is shorter than MIN_UPGRADE_DELAY_SECONDS"
            }
            Branch::AlreadyMigrated => {
                "storage has already been migrated to the target schema version"
            }
            Branch::MigrationBeginSessionActive => {
                "a migration session is already active or finalized on this instance"
            }
            Branch::MigrationNoSession => "no migration session exists on this instance",
            Branch::MigrationImportProofInvalid => {
                "a record's Merkle proof does not verify against its page root"
            }
            Branch::MigrationImportRootMismatch => {
                "the page root does not bind to the committed migration root or disagrees with the source instance"
            }
            Branch::MigrationImportRootConsumed => {
                "this migration root has already been consumed by an import into this instance"
            }
            Branch::MigrationImportTargetNotFresh => {
                "the migration import target already holds streams or intents"
            }
            Branch::MigrationFinalizeImportIncomplete => {
                "migration import cannot finalize: pages or records are still missing"
            }
            Branch::MigrationConservationTotalMismatch => {
                "imported total value does not equal the exported total value"
            }
            Branch::MigrationImportPageReplay => {
                "this migration page has already been imported"
            }
            Branch::MigrationImportPageOutOfRange => {
                "migration page index is outside the exported page range"
            }
            Branch::MigrationSourceExportNotFinal => {
                "the source instance's export is not finalized or the source is not frozen"
            }
            Branch::MigrationExportRecordMismatch => {
                "an export record does not match the record stored on this instance"
            }
            Branch::MigrationExportPageOutOfOrder => {
                "export page records are not in strictly increasing record-key order"
            }
            Branch::MigrationPageTooLarge => {
                "a migration page is empty or exceeds the maximum record count"
            }
            Branch::PolicyRateBelowFloor => "stream rate is below the governance policy floor",
            Branch::PolicyRateAboveCeiling => "stream rate exceeds the governance policy ceiling",
            Branch::PolicyDurationBelowFloor => {
                "stream duration is below the governance policy floor"
            }
            Branch::PolicyDurationAboveCeiling => {
                "stream duration exceeds the governance policy ceiling"
            }
            Branch::PolicyDepositBelowFloor => {
                "stream deposit is below the governance policy floor"
            }
            Branch::InvalidOracleThreshold => {
                "oracle threshold is invalid (e.g. zero or exceeds publisher count)"
            }
            Branch::OraclePublishersNotConfigured => "oracle publishers are not configured",
            Branch::OracleReportTooOld => "oracle report timestamp is too far in the past or future",
            Branch::NotOraclePublisher => "the caller is not an authorized oracle publisher",
            Branch::ProposeNotAuthorized => {
                "the caller is neither the current sender nor the current recipient"
            }
            Branch::ProposeInvalidTarget => "the proposed target already holds that role",
            Branch::ProposeAlreadyPending => {
                "an unexpired ownership proposal already exists for the stream"
            }
            Branch::AcceptNotTarget => "the caller is not the proposal's named new owner",
            Branch::OwnershipProposalExpired => {
                "the proposal's acceptance window has elapsed"
            }
            Branch::NoPendingOwnership => "no ownership proposal is stored for the stream",
            Branch::CancelProposalNotProposer => {
                "the caller did not create the pending ownership proposal"
            }
            // ---------------------------------------------- rate renegotiation
            Branch::RateProposeNotAuthorized => {
                "the caller is neither the current sender nor the current recipient"
            }
            Branch::RateProposalAmountNonPositive => {
                "the proposed amount_per_second is zero or negative"
            }
            Branch::RateProposalWindowElapsed => {
                "the stream's end_time is at or before the current time, so no window is left to re-rate"
            }
            Branch::RateProposalPending => {
                "an unexpired rate-change proposal already exists for the stream"
            }
            Branch::RateAcceptNotTarget => {
                "the caller is not the proposal's named counterparty"
            }
            Branch::RateAcceptStaleParties => {
                "the proposal's proposer or counterparty no longer holds a role on the stream"
            }
            Branch::RateProposalExpired => {
                "the rate proposal's acceptance window has elapsed"
            }
            Branch::NoPendingRateChange => "no rate-change proposal is stored for the stream",
            Branch::RateCancelNotProposer => {
                "the caller did not create the pending rate-change proposal"
            }
            Branch::RateReserveOverflow => {
                "amount_per_second * remaining_seconds (or owed + that reserve) would overflow i128"
            }
            Branch::RateSegmentSumOverflow => {
                "adding a per-segment term would overflow i128 (accrual sum, or a top-up onto a segment's allocation)"
            }
            Branch::RateHeadroomUnderflow => {
                "deposit - owed would underflow (an invariant-violating stored stream)"
            }
            Branch::RateSegmentLimitReached => {
                "the stream already carries MAX_RATE_SEGMENTS rate-change segments"
            }
            Branch::RatePolicyBelowFloor => {
                "the new rate is below the governance policy rate floor"
            }
            Branch::RatePolicyAboveCeiling => {
                "the new rate exceeds the governance policy rate ceiling"
            }
            Branch::RateTopUpTransferFailed => {
                "the token refuses the pull of the shortfall a rate increase requires"
            }
            Branch::RateRefundFailed => {
                "the token refuses the refund of the escrow a rate decrease frees"
            }
            // ------------------------------------------------------- pause / resume
            Branch::PauseNotAuthorized => "the caller is not the stream's sender",
            Branch::PauseAlreadyPaused => "the stream is already paused",
            Branch::ResumeNotPaused => "the stream is not paused",
            // ------------------------------------------------------------ governance
            Branch::GovernanceAlreadyInitialized => {
                "set_admin_contract was called but an admin contract is already wired"
            }
            Branch::GovernanceTimelockRequired => {
                "the action requires an executed governance proposal now that the admin contract is wired"
            }
            Branch::AdminApplyNotAdmin => "the caller is not the wired admin contract",
            Branch::SchemaVersionUnsupported => {
                "the stored record carries a layout version this build does not understand"
            }
            Branch::SenderTransferNotFound => {
                "no sender-transfer proposal is stored for the stream"
            }
            Branch::SenderTransferExpired => {
                "the sender transfer's acceptance window has elapsed"
            }
            Branch::SenderTransferNotExpired => {
                "the sender transfer is still inside its acceptance window"
            }
            Branch::SenderTransferNonceMismatch => {
                "the presented nonce does not match the stored proposal's nonce"
            }
            Branch::SenderTransferPending => {
                "an unexpired sender-transfer proposal already exists for the stream"
            }
            Branch::SenderTransferNotConsenter => {
                "the caller is not the stream's recipient"
            }
            Branch::RefundTargetNotSender => {
                "the caller is not the stream's current sender, so they do not own the deposit being routed"
            }
            Branch::RefundTargetUnchanged => {
                "the address already holds the refund claim, so routing to it changes nothing"
            }
            Branch::WithdrawManyEmpty => "the batch withdraw was requested with zero stream ids",
            Branch::WithdrawManyTooLarge => {
                "the batch withdraw exceeds MAX_WITHDRAW_BATCH stream ids"
            }
            Branch::WithdrawManyDuplicateIds => {
                "the same stream id appears more than once in the batch"
            }
            Branch::WithdrawManyNotStreamRecipient => {
                "a stream in the batch belongs to a different recipient than the caller"
            }
            Branch::WithdrawManyTotalOverflow => {
                "summing the batch's per-stream payouts into the summary total would overflow"
            }
            // ----------------------------------------------------------- receivables
            Branch::AdvanceExceedsMaxLtv => {
                "draw_advance requested amount exceeds maximum loan-to-value threshold"
            }
            Branch::AdvanceAmountNonPositive => "draw_advance amount is zero or negative",
            Branch::AdvanceAlreadyActive => "an advance is already active on the stream",
            Branch::AdvanceNotFound => "no active advance found for the stream",
            Branch::AdvanceRepaymentNonPositive => "repay_advance amount is zero or negative",
            Branch::AdvanceRepaymentExceedsBalance => {
                "repayment amount exceeds remaining advance balance"
            }
            Branch::InvalidLtvBps => {
                "receivables configuration or repayment basis points exceed bounds"
            }
            Branch::StreamNotEligibleForAdvance => {
                "stream is paused, cancelled, or not active for advance draw"
            }
            // --------------------------------------------------- conditional streams
            Branch::ConditionNotMet => {
                "release condition has not been attested as met by oracle quorum"
            }
            Branch::ConditionExpired => {
                "release condition has passed its timeout without satisfaction"
            }
            Branch::ConditionAlreadyRegistered => {
                "a release condition is already registered for this stream"
            }
            Branch::ConditionNotFound => "no release condition found for the stream",
            Branch::ConditionAlreadySatisfied => "release condition is already satisfied",
            Branch::InvalidConditionThreshold => {
                "condition quorum threshold is zero or exceeds publisher count"
            }
            Branch::NotConditionPublisher => "caller is not an authorized condition publisher",
            Branch::ConditionAttestationStale => "condition attestation timestamp is too old",
            // ------------------------------------------------------ stream templates
            Branch::TemplateNotFound => "template id and version not found",
            Branch::TemplateAlreadyApproved => "template version has already been approved",
            Branch::TemplateVersionMismatch => "template version must be exactly next in sequence",
            Branch::TemplateValidationFailed => "template parameters fail validation against policy",
            Branch::TemplateRateInvalid => "template stream rate evaluates to zero or overflow",
            // ------------------------------------------------------ integrator hooks
            Branch::HookAlreadyRegistered => {
                "a callback hook is already registered for this event class"
            }
            Branch::HookNotFound => "no callback hook found to unregister",
            Branch::HookReentrancyBlocked => {
                "nested contract entry into stream blocked by reentrancy lock"
            }
            Branch::HookExecutionFailed => {
                "callback contract invocation failed or reverted under Revert failure policy"
            }
            Branch::InvalidHookSelector => "callback selector is invalid",
            // ------------------------------------------- dust economics (#78)
            Branch::CreateDepositBelowMinimum => {
                "deposit_amount is below MIN_STREAM_DEPOSIT (the dust floor)"
            }
            Branch::ScheduleDepositBelowMinimum => {
                "the per-occurrence deposit_amount is below MIN_STREAM_DEPOSIT (the dust floor)"
            }
            Branch::WithdrawBelowMinimum => {
                "amount is below MIN_CLAIM_AMOUNT while the stream is still accruing"
            }
            Branch::WithdrawMaxBelowMinimum => {
                "the accrued balance is below MIN_CLAIM_AMOUNT while the stream is still accruing"
            }
            Branch::SweepStreamActive => "the stream is still Active",
            Branch::SweepGraceNotElapsed => {
                "the ledger time is before end_time + SWEEP_GRACE_SECONDS"
            }
            Branch::SweepStreamEncumbered => {
                "the stream is disputed, has a pending proposal, an outstanding advance, an unmet condition, a hook or a held lock"
            }
            // ------------------------------------------- stream lineage (#197)
            Branch::LineageStreamEncumbered => {
                "an input stream is paused, disputed, hook-bound, release-gated, has an outstanding advance or a pending proposal"
            }
            Branch::SplitAllocationOutOfRange => {
                "first_remaining is not strictly between zero and the unaccrued remainder"
            }
            Branch::SplitEndBeforeParent => "a child end_time is before the parent end_time",
            Branch::SplitDurationTooLong => {
                "a child window exceeds MAX_DURATION_SECONDS (100 years)"
            }
            Branch::LineageWindowElapsed => {
                "the (earlier) stream window has elapsed; nothing is left to re-allocate"
            }
            Branch::MergeSameStream => "both ids name the same stream",
            Branch::MergeIncompatible => {
                "the streams differ in sender, recipient, token, status, cancelability, clock or refund target"
            }
            Branch::LineageConservationViolated => {
                "split/merge outputs do not carry exactly the inputs' withdrawn, claimable and refundable value"
            }
            Branch::CreateWithNftMintFailed => {
                "the linked stream-NFT mint invocation failed; the atomic transaction rolls back"
            }
            Branch::CreateWithNftLinkMismatch => {
                "the NFT contract is bound to a different stream id than the one just created"
            }
            Branch::CreateWithNftReentrancyBlocked => {
                "atomic create+mint re-entered while a mint linkage was in flight"

            }
            Branch::SwapNotFound => "swap rejected: SwapNotFound",
            Branch::SwapAlreadyActive => "swap rejected: SwapAlreadyActive",
            Branch::SwapIncompatibleStreams => "swap rejected: SwapIncompatibleStreams",
            Branch::SwapNotProposed => "swap rejected: SwapNotProposed",
            Branch::SwapProposalExpired => "swap rejected: SwapProposalExpired",
            Branch::SwapNotCounterparty => "swap rejected: SwapNotCounterparty",
            Branch::SwapAlreadyUnwound => "swap rejected: SwapAlreadyUnwound",
            Branch::SwapInvariantViolation => "swap rejected: SwapInvariantViolation",
        }
    }

    /// Reachability classification; drives whether the matrix test probes it.
    pub const fn reachability(self) -> Reachability {
        match self {
            // Invariant-protected guards. For every stored stream
            // `0 <= withdrawn <= streamed <= deposit <= i128::MAX`, so none of
            // these checked operations can cross an i128 boundary:
            //   * `pay_out`: `withdrawn + amount <= streamed <= i128::MAX`.
            //   * `available_amount`: `streamed - withdrawn` may go negative for
            //     a corrupt entry but never below `i128::MIN` (it equals
            //     `-withdrawn`, and `withdrawn <= i128::MAX`).
            //   * `cancel_amounts`: same bound on both subtractions.
            //   * `streamed_amount_at_segments`: segment accrual is monotonic in
            //     `now` and each window is elapsed at most once, so every partial
            //     sum is bounded by the schedule at `end_time` — which is
            //     `owed + reserved`, the deposit `accept_rate_change` just checked
            //     against `i128::MAX`.
            //   * `segments_after_topup`: `allocation + amount <= new_deposit`,
            //     which the caller already checked against `i128::MAX`.
            //   * `accept_rate_change`'s `deposit - owed`: `owed` is the accrued
            //     amount at the boundary, so the difference is the unaccrued
            //     remainder and cannot go negative.
            //   * `withdraw_many`: every entry pays out through `pay_out`, so
            //     the batch total is the recipient's balance increase and is
            //     likewise bounded by `i128::MAX`.
            Branch::PayoutOverflow
            | Branch::AvailableBalanceOverflow
            | Branch::CancelSplitOverflow
            | Branch::RateSegmentSumOverflow
            | Branch::RateHeadroomUnderflow
            | Branch::WithdrawManyTotalOverflow
            // `MigrationConservationTotalMismatch` is Reachable (the
            // default below) even though an honest import cannot produce
            // it: Merkle proofs bind every imported record to the exported
            // snapshot and a record's value is a pure function of the
            // record, so a page-complete, count-complete import carries
            // exactly the exported total by construction. The finalize-time
            // comparison is the conservation assertion itself, and the
            // matrix probe reaches it the way reality would — through a
            // stored session whose total no longer matches the imported
            // pages (a corrupted write, or a record-value change between
            // export and import).
            // `lineage::check_conservation` re-derives, from the planned
            // records, an identity the construction already guarantees: clipped
            // segments accrue exactly the input history, and each tail carries
            // exactly its share of `deposit - accrued`.
            | Branch::LineageConservationViolated => Reachability::Defensive,

            _ => Reachability::Reachable,
        }
    }
}

/// Error codes that are intentionally unreachable.
///
/// Retired under the append-only policy: the numeric slot is reserved forever
/// (never reused) but no entrypoint can produce the variant. The coverage test
/// treats exactly these as exempt; any *other* code with zero branches fails CI.
///
/// * `NotStreamSender` (2) / `NotStreamRecipient` (3) — reserved role checks
///   from the original draft. The contract uses `NotAuthorized` (12) and
///   branches on sender/recipient identity directly, so these were never wired
///   in. Kept for wire compatibility.
/// * `AgentNotAuthorized` (126) … `CapExceededStream` (129) — retired with the
///   delegated-session-key withdrawal surface. The slots stay reserved so the
///   numbers are never reused.
pub const RETIRED_CODES: &[StreamError] = &[
    StreamError::NotStreamSender,
    StreamError::NotStreamRecipient,
    StreamError::AgentNotAuthorized,
    StreamError::AgentExpired,
    StreamError::CapExceededPeriod,
    StreamError::CapExceededStream,
];

/// Records a rejection branch and returns the error it maps to.
///
/// Used at every validation site instead of returning [`StreamError`] literals,
/// so the branch (and therefore the documented mapping) is exercised by the
/// code path itself.
#[inline]
pub fn reject(branch: Branch) -> StreamError {
    #[cfg(test)]
    trace::record(branch);
    branch.error()
}

/// Test-only branch trace.
///
/// The trace is thread-local: `cargo test` runs each test on its own thread and
/// the contract executes synchronously on the caller's thread, so the matrix
/// test observes exactly the branches it triggers — never a concurrent test's.
#[cfg(test)]
pub mod trace {
    use super::Branch;
    use std::cell::RefCell;
    use std::thread_local;
    use std::vec::Vec;

    thread_local! {
        static HITS: RefCell<Vec<Branch>> = const { RefCell::new(Vec::new()) };
    }

    /// Note that `branch` fired on this thread.
    pub fn record(branch: Branch) {
        HITS.with(|hits| hits.borrow_mut().push(branch));
    }

    /// Take the branches recorded since the last drain, leaving the trace empty.
    pub fn drain() -> Vec<Branch> {
        HITS.with(|hits| core::mem::take(&mut *hits.borrow_mut()))
    }

    /// Forget every recorded branch.
    pub fn clear() {
        HITS.with(|hits| hits.borrow_mut().clear());
    }
}
