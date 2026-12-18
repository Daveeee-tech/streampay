//! Error-surface instrumentation for the admin contract.
//!
//! Mirrors the core contract's `surface.rs` for the branches the moved
//! governance code uses: every expected failure names a [`Branch`] — one
//! `(entrypoint, condition)` validation decision — instead of returning a
//! bare [`StreamError`]. In non-test builds [`reject`] compiles down to the
//! error it returns.
//!
//! The branches live here (not only in the core's registry) because the
//! admin entrypoints produce them: either the validation runs in this
//! crate, or it runs in a core setter that only this contract calls (the
//! setter's `admin.require_auth()` gate makes the admin entrypoint the only
//! caller). The core registry keeps the same branch names because its
//! setters reject with them; the error-surface doc merges both registries
//! and attributes each branch to the contract whose entrypoints reach it.

use streampay_types::StreamError;

/// One validation decision in the admin contract.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Branch {
    GovernanceNotInitialized,
    GovernanceAlreadyInitialized,
    NotGovernanceSigner,
    GovernanceDuplicateSigner,
    GovernanceSignerSetEmpty,
    GovernanceTooManySigners,
    GovernanceSignersNotDistinct,
    GovernanceProposalNotFound,
    GovernanceVetoWindowOpen,
    GovernanceVetoWindowClosed,
    GovernanceVetoWindowTooShort,
    GovernanceAlreadyVetoed,
    GovernanceAlreadyExecuted,
    GovernanceDuplicateSignature,
    GovernanceSignaturesInsufficient,
    /// A direct admin entry point called after the timelock was bootstrapped.
    GovernanceTimelockRequired,
    // ------------------------------------------------------------- schedule
    /// A scheduling request whose deposit is below the minimum.
    ScheduleDepositBelowMinimum,
    /// A scheduling request whose parameters fail validation.
    ScheduleInvalidParameters,
    /// No scheduled intent is stored under the id.
    IntentNotFound,
    /// The deposit would overflow the per-second rate math.
    CapacityOverflow,
    /// The intent is already executed, cancelled, or expired.
    IntentNotPending,
    /// The intent has not yet reached `expires_at`.
    IntentNotExpired,
    // -------------------------------------------------------------- sponsor
    /// No sponsor configuration is stored for the address.
    SponsorNotFound,
    /// A registration limit is not positive, or the window is too short.
    RegisterLimitNonPositive,
    /// The sponsored withdrawal amount is not positive.
    SponsoredWithdrawAmountNonPositive,
    /// The sponsor is paused.
    SponsorInactive,
    /// The sponsor's per-period budget would be exceeded.
    SponsorBudgetPeriodExceeded,
    /// The per-beneficiary budget would be exceeded.
    SponsorBudgetBeneficiaryExceeded,
    /// The claim nonce was already spent.
    ClaimNonceReplay,
    /// The claim deadline passed.
    ClaimExpired,
    /// The beneficiary has not enrolled a consent key.
    BeneficiaryNotEnrolled,
    /// The policy module is not initialized.
    PolicyNotInitialized,
    /// No queued allowlist change exists for the asset.
    PolicyNoQueuedChange,
    /// The timelock delay has not elapsed yet.
    PolicyTimelockNotElapsed,
    /// No admin handoff is pending.
    PolicyNoPendingHandoff,
    /// The dispute resolver is not the stream's sender.
    ResolveCallerNotSender,
    /// The stream is not active.
    StreamNotActive,
    /// A dispute is already open on the stream.
    RaiseDisputeAlreadyActive,
    /// The dispute timelock has not elapsed yet.
    ExpireDisputeTooEarly,
    /// No ownership proposal is pending for the stream.
    NoPendingOwnership,
    /// The accepter is not the proposal's new owner.
    AcceptNotTarget,
    /// The ownership proposal has expired.
    OwnershipProposalExpired,
    /// The canceller is not the proposal's proposer.
    CancelProposalNotProposer,
    /// The caller holds neither the sender nor the recipient role.
    ProposeNotAuthorized,
    /// The proposed new owner is the current owner (or the recipient for a
    /// sender transfer).
    ProposeInvalidTarget,
    /// A proposal is already pending and still live.
    ProposeAlreadyPending,
    /// No sender-transfer proposal exists for the stream.
    SenderTransferNotFound,
    /// The sender-transfer accepter is not the stream's recipient.
    SenderTransferNotConsenter,
    /// The presented nonce does not match the proposal.
    SenderTransferNonceMismatch,
    /// The sender-transfer proposal has expired.
    SenderTransferExpired,
    /// A sender-transfer proposal is already pending and still live.
    SenderTransferPending,
    /// The sender-transfer proposal has not expired yet.
    SenderTransferNotExpired,
    /// The stored parameters no longer hash to the recorded commitment.
    IntentParamsMismatch,
    /// The intent has reached `expires_at`.
    IntentExpired,
    /// The next occurrence has not reached `execute_after`.
    IntentNotYetExecutable,
    /// The execution window opened before cancellation.
    IntentNotCancellable,
    /// The caller holds neither the sender nor the recipient role.
    RateProposeNotAuthorized,
    /// The proposed amount_per_second is zero or negative.
    RateProposalAmountNonPositive,
    /// The stream's end_time is at or before the current time.
    RateProposalWindowElapsed,
    /// An unexpired rate-change proposal already exists.
    RateProposalPending,
    /// The caller is not the proposal's named counterparty.
    RateAcceptNotTarget,
    /// The rate proposal's acceptance window has elapsed.
    RateProposalExpired,
    /// No rate-change proposal is stored for the stream.
    NoPendingRateChange,
    /// The caller did not create the pending rate-change proposal.
    RateCancelNotProposer,
    // ------------------------------------------------------------ lineage
    /// A rate multiplication (`deposit * elapsed`) would overflow u128.
    RateProductOverflow,
    /// Summing segment accruals would overflow i128.
    RateSegmentSumOverflow,
    /// The conservation identity (`deposit == withdrawn + claimable +
    /// refundable`) does not hold for an input or an output of a split/merge.
    LineageConservationViolated,
    /// The lineage boundary is at or past the stream's end.
    LineageWindowElapsed,
    /// A split child ends before its parent does.
    SplitEndBeforeParent,
    /// A split child would run longer than the maximum stream duration.
    SplitDurationTooLong,
    /// The first child's remaining share is not within the unaccrued remainder.
    SplitAllocationOutOfRange,
    /// The output schedule would exceed the rate-segment cap.
    RateSegmentLimitReached,
    /// Both merge inputs name the same stream.
    MergeSameStream,
    /// The two merge inputs differ in parties, token, cancelability or clock.
    MergeIncompatible,
    // ---------------------------------------------------------- conditions
    /// The condition threshold is zero or exceeds the publisher count.
    InvalidConditionThreshold,
    /// A condition is already registered for the stream.
    ConditionAlreadyRegistered,
    /// No condition is registered for the stream.
    ConditionNotFound,
    /// The condition is already satisfied.
    ConditionAlreadySatisfied,
    /// The attester is not one of the condition's publishers.
    NotConditionPublisher,
    /// The attestation is stale against the condition's time window.
    ConditionAttestationStale,
    /// The condition's timeout has passed.
    ConditionExpired,
    /// The register caller is neither the stream's sender nor its recipient.
    ConditionRegisterNotAuthorized,
    /// The core contract is frozen.
    ContractFrozen,
    // ------------------------------------------------------- batch withdrawal
    /// A batch withdrawal was requested with zero stream ids.
    WithdrawManyEmpty,
    /// A batch withdrawal lists more streams than the per-call cap.
    WithdrawManyTooLarge,
    /// A batch withdrawal lists the same stream id twice.
    WithdrawManyDuplicateIds,
    /// The summed batch payout would overflow i128.
    WithdrawManyTotalOverflow,
    // ---------------------------------------- dispute (fired transitively: admin entrypoint -> core setter)
    DisputeNotOpen,
    // ---------------------------------------- governance / treasury / upgrade (fired transitively: admin entrypoint -> core setter)
    SetFeeRateTooHigh,
    AcceptGovernorNoPending,
    AcceptGovernorNotNominee,
    WithdrawTreasuryAmountNonPositive,
    WithdrawTreasuryExceedsBalance,
    TreasuryPayoutFailed,
    ExecuteUpgradeNoPending,
    TimelockNotExpired,
    CancelUpgradeNoPending,
    UpgradeDelayTooShort,
    // ---------------------------------------- sponsor (fired transitively: admin entrypoint -> core setter)
    SponsoredWithdrawAmountExceedsAvailable,
    // ---------------------------------------- oracle (fired transitively: admin entrypoint -> core setter)
    InvalidOracleThreshold,
    OraclePublishersNotConfigured,
    OracleReportTooOld,
    NotOraclePublisher,
    // ---------------------------------------- rate (fired transitively: admin entrypoint -> core setter)
    RateAcceptStaleParties,
    RateReserveOverflow,
    RateHeadroomUnderflow,
    RatePolicyBelowFloor,
    RatePolicyAboveCeiling,
    RateTopUpTransferFailed,
    RateRefundFailed,
    // ---------------------------------------- lineage (fired transitively: admin entrypoint -> core setter)
    LineageStreamEncumbered,
    // ---------------------------------------- shared core checks (also reachable from admin entrypoints via core setters)
    AvailableBalanceOverflow,
    GovernorNotAllowed,
    PayoutOverflow,
    RecipientPayoutFailed,
    SchemaVersionUnsupported,
    StreamNotFound,
    WithdrawManyNotStreamRecipient,
    WithdrawMaxNothingToWithdraw,
    // ---------------------------------------- template registry (#788)
    TemplateRegistryInvalid,
    // ---------------------------------------- batch creation (moved from core)
    /// `create_streams_batch`: entries is empty.
    CreateBatchEmpty,
    /// `create_streams_batch`: entries length exceeds MAX_BATCH.
    CreateBatchTooLarge,
    // ---------------------------------------- stream templates (moved from core)
    TemplateNotFound,
    TemplateAlreadyApproved,
    TemplateVersionMismatch,
    TemplateValidationFailed,
    TemplateRateInvalid,
    /// `instantiate_template`: start + template duration overflows / is too long.
    CreateDurationTooLong,
    // ---------------------------------------- integrator hooks (fired in the core setter)
    HookAlreadyRegistered,
    HookNotFound,
    InvalidHookSelector,
    // ---------------------------------------- policy floors (template approval)
    PolicyDepositBelowFloor,
    PolicyDurationBelowFloor,
    PolicyDurationAboveCeiling,
    PolicyRateBelowFloor,
    PolicyRateAboveCeiling,
}

impl Branch {
    /// The [`StreamError`] this branch returns. Every governance branch maps
    /// to the same-named error variant (the core registry does the same).
    pub fn error(self) -> StreamError {
        match self {
            Branch::GovernanceNotInitialized => StreamError::GovernanceNotInitialized,
            Branch::GovernanceAlreadyInitialized => StreamError::GovernanceAlreadyInitialized,
            Branch::NotGovernanceSigner => StreamError::NotGovernanceSigner,
            Branch::GovernanceDuplicateSigner => StreamError::GovernanceDuplicateSigner,
            Branch::GovernanceSignerSetEmpty => StreamError::GovernanceSignerSetEmpty,
            Branch::GovernanceTooManySigners => StreamError::GovernanceTooManySigners,
            Branch::GovernanceSignersNotDistinct => StreamError::GovernanceSignersNotDistinct,
            Branch::GovernanceProposalNotFound => StreamError::GovernanceProposalNotFound,
            Branch::GovernanceVetoWindowOpen => StreamError::GovernanceVetoWindowOpen,
            Branch::GovernanceVetoWindowClosed => StreamError::GovernanceVetoWindowClosed,
            Branch::GovernanceVetoWindowTooShort => StreamError::GovernanceVetoWindowTooShort,
            Branch::GovernanceAlreadyVetoed => StreamError::GovernanceAlreadyVetoed,
            Branch::GovernanceAlreadyExecuted => StreamError::GovernanceAlreadyExecuted,
            Branch::GovernanceDuplicateSignature => StreamError::GovernanceDuplicateSignature,
            Branch::GovernanceSignaturesInsufficient => {
                StreamError::GovernanceSignaturesInsufficient
            }
            Branch::GovernanceTimelockRequired => StreamError::GovernanceTimelockRequired,
            Branch::ScheduleDepositBelowMinimum => StreamError::DepositBelowMinimum,
            Branch::ScheduleInvalidParameters => StreamError::InvalidScheduleParameters,
            Branch::IntentNotFound => StreamError::IntentNotFound,
            Branch::CapacityOverflow => StreamError::MathOverflow,
            Branch::IntentNotPending => StreamError::IntentNotPending,
            Branch::IntentNotExpired => StreamError::IntentNotExpired,
            Branch::IntentParamsMismatch => StreamError::IntentParamsMismatch,
            Branch::IntentExpired => StreamError::IntentExpired,
            Branch::IntentNotYetExecutable => StreamError::IntentNotYetExecutable,
            Branch::IntentNotCancellable => StreamError::IntentNotCancellable,
            Branch::SponsorNotFound => StreamError::SponsorNotFound,
            Branch::RegisterLimitNonPositive => StreamError::ZeroAmount,
            Branch::SponsoredWithdrawAmountNonPositive => StreamError::ZeroAmount,
            Branch::SponsorInactive => StreamError::SponsorInactive,
            Branch::SponsorBudgetPeriodExceeded => StreamError::SponsorBudgetExceeded,
            Branch::SponsorBudgetBeneficiaryExceeded => StreamError::BeneficiaryBudgetExceeded,
            Branch::ClaimNonceReplay => StreamError::ClaimNonceReplay,
            Branch::ClaimExpired => StreamError::ClaimExpired,
            Branch::BeneficiaryNotEnrolled => StreamError::BeneficiaryNotEnrolled,
            Branch::PolicyNotInitialized => StreamError::PolicyNotInitialized,
            Branch::PolicyNoQueuedChange => StreamError::PolicyNoQueuedChange,
            Branch::PolicyTimelockNotElapsed => StreamError::PolicyTimelockNotElapsed,
            Branch::PolicyNoPendingHandoff => StreamError::PolicyNoPendingHandoff,
            Branch::ResolveCallerNotSender => StreamError::NotAuthorized,
            Branch::StreamNotActive => StreamError::StreamNotActive,
            Branch::RaiseDisputeAlreadyActive => StreamError::DisputeActive,
            Branch::ExpireDisputeTooEarly => StreamError::DisputeNotExpired,
            Branch::NoPendingOwnership => StreamError::NoPendingOwnership,
            Branch::AcceptNotTarget => StreamError::NotAuthorized,
            Branch::OwnershipProposalExpired => StreamError::OwnershipProposalExpired,
            Branch::CancelProposalNotProposer => StreamError::NotAuthorized,
            Branch::ProposeNotAuthorized => StreamError::NotAuthorized,
            Branch::ProposeInvalidTarget => StreamError::InvalidTransferTarget,
            Branch::ProposeAlreadyPending => StreamError::OwnershipProposalPending,
            Branch::SenderTransferNotFound => StreamError::SenderTransferNotFound,
            Branch::SenderTransferNotConsenter => StreamError::SenderTransferNotConsenter,
            Branch::SenderTransferNonceMismatch => StreamError::SenderTransferNonceMismatch,
            Branch::SenderTransferExpired => StreamError::SenderTransferExpired,
            Branch::SenderTransferPending => StreamError::SenderTransferPending,
            Branch::SenderTransferNotExpired => StreamError::SenderTransferNotExpired,
            // ---------------------------------------------- rate renegotiation
            Branch::RateProposeNotAuthorized
            | Branch::RateAcceptNotTarget
            | Branch::RateCancelNotProposer => StreamError::NotAuthorized,
            Branch::RateProposalAmountNonPositive => StreamError::ZeroAmount,
            Branch::RateProposalWindowElapsed => StreamError::InvalidTimeRange,
            Branch::RateProposalPending => StreamError::RateProposalPending,
            Branch::RateProposalExpired => StreamError::RateProposalExpired,
            Branch::NoPendingRateChange => StreamError::NoPendingRateChange,
            // ------------------------------------------------------------ lineage
            Branch::RateProductOverflow => StreamError::MathOverflow,
            Branch::RateSegmentSumOverflow => StreamError::MathOverflow,
            Branch::LineageConservationViolated => StreamError::MathOverflow,
            Branch::LineageWindowElapsed => StreamError::LineageWindowElapsed,
            Branch::SplitEndBeforeParent => StreamError::InvalidLineageEndTime,
            Branch::SplitDurationTooLong => StreamError::DurationTooLong,
            Branch::SplitAllocationOutOfRange => StreamError::InvalidSplitAllocation,
            Branch::RateSegmentLimitReached => StreamError::TooManyRateSegments,
            Branch::MergeSameStream => StreamError::MergeSameStream,
            Branch::MergeIncompatible => StreamError::MergeIncompatibleStreams,
            // ---------------------------------------------------------- conditions
            Branch::InvalidConditionThreshold => StreamError::InvalidConditionThreshold,
            Branch::ConditionAlreadyRegistered => StreamError::ConditionAlreadyRegistered,
            Branch::ConditionNotFound => StreamError::ConditionNotFound,
            Branch::ConditionAlreadySatisfied => StreamError::ConditionAlreadySatisfied,
            Branch::NotConditionPublisher => StreamError::NotConditionPublisher,
            Branch::ConditionAttestationStale => StreamError::ConditionAttestationStale,
            Branch::ConditionExpired => StreamError::ConditionExpired,
            Branch::ConditionRegisterNotAuthorized => StreamError::NotAuthorized,
            Branch::ContractFrozen => StreamError::ContractFrozen,
            // ------------------------------------------------------- batch withdrawal
            Branch::WithdrawManyEmpty => StreamError::WithdrawBatchEmpty,
            Branch::WithdrawManyTooLarge => StreamError::WithdrawBatchTooLarge,
            Branch::WithdrawManyDuplicateIds => StreamError::WithdrawDuplicateStreamIds,
            Branch::WithdrawManyTotalOverflow => StreamError::MathOverflow,
            // dispute
            Branch::DisputeNotOpen => StreamError::DisputeNotFound,
            // governance / treasury / upgrade
            Branch::SetFeeRateTooHigh => StreamError::FeeRateTooHigh,
            Branch::AcceptGovernorNoPending => StreamError::NoPendingGovernor,
            Branch::AcceptGovernorNotNominee => StreamError::NotGovernor,
            Branch::WithdrawTreasuryAmountNonPositive => StreamError::ZeroAmount,
            Branch::WithdrawTreasuryExceedsBalance => StreamError::InsufficientTreasuryBalance,
            Branch::TreasuryPayoutFailed => StreamError::TreasuryPayoutFailed,
            Branch::ExecuteUpgradeNoPending => StreamError::NoPendingUpgrade,
            Branch::TimelockNotExpired => StreamError::TimelockNotExpired,
            Branch::CancelUpgradeNoPending => StreamError::NoPendingUpgrade,
            Branch::UpgradeDelayTooShort => StreamError::UpgradeDelayTooShort,
            // sponsor
            Branch::SponsoredWithdrawAmountExceedsAvailable => StreamError::AmountExceedsAvailable,
            // oracle
            Branch::InvalidOracleThreshold => StreamError::InvalidOracleThreshold,
            Branch::OraclePublishersNotConfigured => StreamError::OraclePublishersNotConfigured,
            Branch::OracleReportTooOld => StreamError::OracleReportTooOld,
            Branch::NotOraclePublisher => StreamError::NotOraclePublisher,
            // rate
            Branch::RateAcceptStaleParties => StreamError::NotAuthorized,
            Branch::RateReserveOverflow => StreamError::MathOverflow,
            Branch::RateHeadroomUnderflow => StreamError::MathOverflow,
            Branch::RatePolicyBelowFloor => StreamError::PolicyRateBelowFloor,
            Branch::RatePolicyAboveCeiling => StreamError::PolicyRateAboveCeiling,
            Branch::RateTopUpTransferFailed => StreamError::TopUpTransferFailed,
            Branch::RateRefundFailed => StreamError::SenderRefundFailed,
            // lineage
            Branch::LineageStreamEncumbered => StreamError::StreamEncumbered,
            // shared core checks
            Branch::AvailableBalanceOverflow => StreamError::MathOverflow,
            Branch::GovernorNotAllowed => StreamError::NotGovernor,
            Branch::PayoutOverflow => StreamError::MathOverflow,
            Branch::RecipientPayoutFailed => StreamError::RecipientPayoutFailed,
            Branch::SchemaVersionUnsupported => StreamError::SchemaVersionUnsupported,
            Branch::StreamNotFound => StreamError::StreamNotFound,
            Branch::WithdrawManyNotStreamRecipient => StreamError::NotAuthorized,
            Branch::WithdrawMaxNothingToWithdraw => StreamError::NothingToWithdraw,
            Branch::TemplateRegistryInvalid => StreamError::TemplateValidationFailed,
            Branch::CreateBatchEmpty => StreamError::BatchEmpty,
            Branch::CreateBatchTooLarge => StreamError::BatchTooLarge,
            Branch::TemplateNotFound => StreamError::TemplateNotFound,
            Branch::TemplateAlreadyApproved => StreamError::TemplateAlreadyApproved,
            Branch::TemplateVersionMismatch => StreamError::TemplateVersionMismatch,
            Branch::TemplateValidationFailed => StreamError::TemplateValidationFailed,
            Branch::TemplateRateInvalid => StreamError::TemplateRateInvalid,
            Branch::CreateDurationTooLong => StreamError::DurationTooLong,
            Branch::HookAlreadyRegistered => StreamError::HookAlreadyRegistered,
            Branch::HookNotFound => StreamError::HookNotFound,
            Branch::InvalidHookSelector => StreamError::InvalidHookSelector,
            Branch::PolicyDepositBelowFloor => StreamError::PolicyDepositBelowFloor,
            Branch::PolicyDurationBelowFloor => StreamError::PolicyDurationBelowFloor,
            Branch::PolicyDurationAboveCeiling => StreamError::PolicyDurationAboveCeiling,
            Branch::PolicyRateBelowFloor => StreamError::PolicyRateBelowFloor,
            Branch::PolicyRateAboveCeiling => StreamError::PolicyRateAboveCeiling,
        }
    }
}

/// Whether a branch can fire on a reachable path.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Reachability {
    /// The branch guards a caller-visible validation.
    Reachable,
    /// A `checked_*` guard whose precondition the invariants rule out.
    Defensive,
}

impl Branch {
    /// Every branch in the admin registry, in declaration order.
    pub const ALL: [Branch; 136] = [
        Branch::GovernanceNotInitialized,
        Branch::GovernanceAlreadyInitialized,
        Branch::NotGovernanceSigner,
        Branch::GovernanceDuplicateSigner,
        Branch::GovernanceSignerSetEmpty,
        Branch::GovernanceTooManySigners,
        Branch::GovernanceSignersNotDistinct,
        Branch::GovernanceProposalNotFound,
        Branch::GovernanceVetoWindowOpen,
        Branch::GovernanceVetoWindowClosed,
        Branch::GovernanceVetoWindowTooShort,
        Branch::GovernanceAlreadyVetoed,
        Branch::GovernanceAlreadyExecuted,
        Branch::GovernanceDuplicateSignature,
        Branch::GovernanceSignaturesInsufficient,
        Branch::GovernanceTimelockRequired,
        Branch::ScheduleDepositBelowMinimum,
        Branch::ScheduleInvalidParameters,
        Branch::IntentNotFound,
        Branch::CapacityOverflow,
        Branch::IntentNotPending,
        Branch::IntentNotExpired,
        Branch::SponsorNotFound,
        Branch::RegisterLimitNonPositive,
        Branch::SponsoredWithdrawAmountNonPositive,
        Branch::SponsorInactive,
        Branch::SponsorBudgetPeriodExceeded,
        Branch::SponsorBudgetBeneficiaryExceeded,
        Branch::ClaimNonceReplay,
        Branch::ClaimExpired,
        Branch::BeneficiaryNotEnrolled,
        Branch::PolicyNotInitialized,
        Branch::PolicyNoQueuedChange,
        Branch::PolicyTimelockNotElapsed,
        Branch::PolicyNoPendingHandoff,
        Branch::ResolveCallerNotSender,
        Branch::StreamNotActive,
        Branch::RaiseDisputeAlreadyActive,
        Branch::ExpireDisputeTooEarly,
        Branch::NoPendingOwnership,
        Branch::AcceptNotTarget,
        Branch::OwnershipProposalExpired,
        Branch::CancelProposalNotProposer,
        Branch::ProposeNotAuthorized,
        Branch::ProposeInvalidTarget,
        Branch::ProposeAlreadyPending,
        Branch::SenderTransferNotFound,
        Branch::SenderTransferNotConsenter,
        Branch::SenderTransferNonceMismatch,
        Branch::SenderTransferExpired,
        Branch::SenderTransferPending,
        Branch::SenderTransferNotExpired,
        Branch::IntentParamsMismatch,
        Branch::IntentExpired,
        Branch::IntentNotYetExecutable,
        Branch::IntentNotCancellable,
        Branch::RateProposeNotAuthorized,
        Branch::RateProposalAmountNonPositive,
        Branch::RateProposalWindowElapsed,
        Branch::RateProposalPending,
        Branch::RateAcceptNotTarget,
        Branch::RateProposalExpired,
        Branch::NoPendingRateChange,
        Branch::RateCancelNotProposer,
        Branch::RateProductOverflow,
        Branch::RateSegmentSumOverflow,
        Branch::LineageConservationViolated,
        Branch::LineageWindowElapsed,
        Branch::SplitEndBeforeParent,
        Branch::SplitDurationTooLong,
        Branch::SplitAllocationOutOfRange,
        Branch::RateSegmentLimitReached,
        Branch::MergeSameStream,
        Branch::MergeIncompatible,
        Branch::InvalidConditionThreshold,
        Branch::ConditionAlreadyRegistered,
        Branch::ConditionNotFound,
        Branch::ConditionAlreadySatisfied,
        Branch::NotConditionPublisher,
        Branch::ConditionAttestationStale,
        Branch::ConditionExpired,
        Branch::ConditionRegisterNotAuthorized,
        Branch::ContractFrozen,
        Branch::WithdrawManyEmpty,
        Branch::WithdrawManyTooLarge,
        Branch::WithdrawManyDuplicateIds,
        Branch::WithdrawManyTotalOverflow,
        Branch::DisputeNotOpen,
        Branch::SetFeeRateTooHigh,
        Branch::AcceptGovernorNoPending,
        Branch::AcceptGovernorNotNominee,
        Branch::WithdrawTreasuryAmountNonPositive,
        Branch::WithdrawTreasuryExceedsBalance,
        Branch::TreasuryPayoutFailed,
        Branch::ExecuteUpgradeNoPending,
        Branch::TimelockNotExpired,
        Branch::CancelUpgradeNoPending,
        Branch::UpgradeDelayTooShort,
        Branch::SponsoredWithdrawAmountExceedsAvailable,
        Branch::InvalidOracleThreshold,
        Branch::OraclePublishersNotConfigured,
        Branch::OracleReportTooOld,
        Branch::NotOraclePublisher,
        Branch::RateAcceptStaleParties,
        Branch::RateReserveOverflow,
        Branch::RateHeadroomUnderflow,
        Branch::RatePolicyBelowFloor,
        Branch::RatePolicyAboveCeiling,
        Branch::RateTopUpTransferFailed,
        Branch::RateRefundFailed,
        Branch::LineageStreamEncumbered,
        Branch::AvailableBalanceOverflow,
        Branch::GovernorNotAllowed,
        Branch::PayoutOverflow,
        Branch::RecipientPayoutFailed,
        Branch::SchemaVersionUnsupported,
        Branch::StreamNotFound,
        Branch::WithdrawManyNotStreamRecipient,
        Branch::WithdrawMaxNothingToWithdraw,
        Branch::TemplateRegistryInvalid,
        Branch::CreateBatchEmpty,
        Branch::CreateBatchTooLarge,
        Branch::TemplateNotFound,
        Branch::TemplateAlreadyApproved,
        Branch::TemplateVersionMismatch,
        Branch::TemplateValidationFailed,
        Branch::TemplateRateInvalid,
        Branch::CreateDurationTooLong,
        Branch::HookAlreadyRegistered,
        Branch::HookNotFound,
        Branch::InvalidHookSelector,
        Branch::PolicyDepositBelowFloor,
        Branch::PolicyDurationBelowFloor,
        Branch::PolicyDurationAboveCeiling,
        Branch::PolicyRateBelowFloor,
        Branch::PolicyRateAboveCeiling,
    ];

    /// The admin entrypoints that can return this branch's error.
    /// Transplanted from the core registry (`main` surface.rs) and filtered
    /// to the entrypoints that live on this contract; the core registry keeps
    /// the shared branches because the core setters reject with them too.
    pub const fn entrypoints(self) -> &'static [&'static str] {
        match self {
            Branch::GovernanceNotInitialized => &[
                "governance_propose",
                "governance_sign",
                "governance_veto",
                "governance_execute",
            ],
            Branch::GovernanceAlreadyInitialized => &["governance_bootstrap"],
            Branch::NotGovernanceSigner => {
                &["governance_propose", "governance_sign", "governance_veto"]
            }
            Branch::GovernanceDuplicateSigner => &[
                "governance_bootstrap",
                "governance_propose",
                "governance_execute",
            ],
            Branch::GovernanceSignerSetEmpty => &[
                "governance_bootstrap",
                "governance_propose",
                "governance_execute",
            ],
            Branch::GovernanceTooManySigners => &[
                "governance_bootstrap",
                "governance_propose",
                "governance_execute",
            ],
            Branch::GovernanceSignersNotDistinct => &[
                "governance_bootstrap",
                "governance_propose",
                "governance_execute",
            ],
            Branch::GovernanceProposalNotFound => {
                &["governance_sign", "governance_veto", "governance_execute"]
            }
            Branch::GovernanceVetoWindowOpen => &["governance_execute"],
            Branch::GovernanceVetoWindowClosed => &["governance_veto"],
            Branch::GovernanceVetoWindowTooShort => &["governance_bootstrap", "governance_propose"],
            Branch::GovernanceAlreadyVetoed => {
                &["governance_sign", "governance_veto", "governance_execute"]
            }
            Branch::GovernanceAlreadyExecuted => {
                &["governance_sign", "governance_veto", "governance_execute"]
            }
            Branch::GovernanceDuplicateSignature => &["governance_sign"],
            Branch::GovernanceSignaturesInsufficient => &["governance_execute"],
            Branch::GovernanceTimelockRequired => &[
                "set_fee_bps",
                "nominate_governor",
                "withdraw_treasury",
                "set_stream_policy",
                "set_frozen",
                "propose_upgrade",
                "execute_upgrade",
                "set_oracle_config",
            ],
            Branch::ScheduleDepositBelowMinimum => &["schedule_stream"],
            Branch::ScheduleInvalidParameters => &["schedule_stream"],
            Branch::IntentNotFound => &[
                "get_intent",
                "execute_scheduled",
                "cancel_scheduled",
                "reclaim_expired",
                "import_legacy_intent",
            ],
            Branch::CapacityOverflow => &["accept_rate_change", "split_stream", "merge_streams"],
            Branch::IntentNotPending => &[
                "execute_scheduled",
                "cancel_scheduled",
                "reclaim_expired",
                "import_legacy_intent",
            ],
            Branch::IntentNotExpired => &["reclaim_expired"],
            Branch::SponsorNotFound => &["sponsored_withdraw"],
            Branch::RegisterLimitNonPositive => &["register_sponsor"],
            Branch::SponsoredWithdrawAmountNonPositive => &["sponsored_withdraw"],
            Branch::SponsorInactive => &["sponsored_withdraw"],
            Branch::SponsorBudgetPeriodExceeded => &["sponsored_withdraw"],
            Branch::SponsorBudgetBeneficiaryExceeded => &["sponsored_withdraw"],
            Branch::ClaimNonceReplay => &["sponsored_withdraw"],
            Branch::ClaimExpired => &["sponsored_withdraw"],
            Branch::BeneficiaryNotEnrolled => &["sponsored_withdraw"],
            Branch::PolicyNotInitialized => &[
                "policy_execute_asset",
                "policy_propose_asset",
                "policy_propose_handoff",
                "policy_accept_handoff",
                "policy_cancel_handoff",
                "policy_set_timelock_delay",
            ],
            Branch::PolicyNoQueuedChange => &["policy_execute_asset"],
            Branch::PolicyTimelockNotElapsed => &["policy_execute_asset"],
            Branch::PolicyNoPendingHandoff => &["policy_accept_handoff", "policy_cancel_handoff"],
            Branch::ResolveCallerNotSender => &["resolve_dispute"],
            Branch::StreamNotActive => &[
                "withdraw_many",
                "raise_dispute",
                "sponsored_withdraw",
                "propose_ownership_transfer",
                "accept_ownership_transfer",
                "propose_rate_change",
                "accept_rate_change",
                "propose_sender_transfer",
                "accept_sender_transfer",
                "split_stream",
                "merge_streams",
            ],
            Branch::RaiseDisputeAlreadyActive => &["raise_dispute"],
            Branch::ExpireDisputeTooEarly => &["expire_dispute"],
            Branch::NoPendingOwnership => {
                &["accept_ownership_transfer", "cancel_ownership_transfer"]
            }
            Branch::AcceptNotTarget => &["accept_ownership_transfer"],
            Branch::OwnershipProposalExpired => &["accept_ownership_transfer"],
            Branch::CancelProposalNotProposer => &["cancel_ownership_transfer"],
            Branch::ProposeNotAuthorized => {
                &["propose_ownership_transfer", "propose_sender_transfer"]
            }
            Branch::ProposeInvalidTarget => {
                &["propose_ownership_transfer", "propose_sender_transfer"]
            }
            Branch::ProposeAlreadyPending => &["propose_ownership_transfer"],
            Branch::SenderTransferNotFound => &["accept_sender_transfer", "expire_sender_transfer"],
            Branch::SenderTransferNotConsenter => &["accept_sender_transfer"],
            Branch::SenderTransferNonceMismatch => &["accept_sender_transfer"],
            Branch::SenderTransferExpired => &["accept_sender_transfer"],
            Branch::SenderTransferPending => &["propose_sender_transfer"],
            Branch::SenderTransferNotExpired => &["expire_sender_transfer"],
            Branch::IntentParamsMismatch => &["execute_scheduled"],
            Branch::IntentExpired => &["execute_scheduled"],
            Branch::IntentNotYetExecutable => &["execute_scheduled"],
            Branch::IntentNotCancellable => &["cancel_scheduled"],
            Branch::RateProposeNotAuthorized => &["propose_rate_change"],
            Branch::RateProposalAmountNonPositive => &["propose_rate_change"],
            Branch::RateProposalWindowElapsed => &["propose_rate_change", "accept_rate_change"],
            Branch::RateProposalPending => &["propose_rate_change"],
            Branch::RateAcceptNotTarget => &["accept_rate_change"],
            Branch::RateProposalExpired => &["accept_rate_change"],
            Branch::NoPendingRateChange => &["accept_rate_change", "cancel_rate_change"],
            Branch::RateCancelNotProposer => &["cancel_rate_change"],
            Branch::RateProductOverflow => {
                &["withdraw_many", "sponsored_withdraw", "accept_rate_change"]
            }
            Branch::RateSegmentSumOverflow => &["sponsored_withdraw", "accept_rate_change"],
            Branch::LineageConservationViolated => &["split_stream", "merge_streams"],
            Branch::LineageWindowElapsed => &["split_stream", "merge_streams"],
            Branch::SplitEndBeforeParent => &["split_stream"],
            Branch::SplitDurationTooLong => &["split_stream"],
            Branch::SplitAllocationOutOfRange => &["split_stream"],
            Branch::RateSegmentLimitReached => &["accept_rate_change"],
            Branch::MergeSameStream => &["merge_streams"],
            Branch::MergeIncompatible => &["merge_streams"],
            Branch::InvalidConditionThreshold => &["register_condition"],
            Branch::ConditionAlreadyRegistered => &["register_condition"],
            Branch::ConditionNotFound => &["attest_condition"],
            Branch::ConditionAlreadySatisfied => &["attest_condition"],
            Branch::NotConditionPublisher => &["attest_condition"],
            Branch::ConditionAttestationStale => &["attest_condition"],
            Branch::ConditionExpired => &["register_condition", "attest_condition"],
            Branch::ConditionRegisterNotAuthorized => &["register_condition"],
            Branch::DisputeNotOpen => &["get_dispute", "resolve_dispute", "expire_dispute"],
            Branch::SetFeeRateTooHigh => &["set_fee_bps"],
            Branch::AcceptGovernorNoPending => &["accept_governor"],
            Branch::AcceptGovernorNotNominee => &["accept_governor"],
            Branch::WithdrawTreasuryAmountNonPositive => &["withdraw_treasury"],
            Branch::WithdrawTreasuryExceedsBalance => &["withdraw_treasury"],
            Branch::TreasuryPayoutFailed => &["withdraw_treasury"],
            Branch::ExecuteUpgradeNoPending => &["execute_upgrade"],
            Branch::TimelockNotExpired => &["execute_upgrade"],
            Branch::CancelUpgradeNoPending => &["cancel_upgrade"],
            Branch::UpgradeDelayTooShort => &["propose_upgrade"],
            Branch::SponsoredWithdrawAmountExceedsAvailable => &["sponsored_withdraw"],
            Branch::InvalidOracleThreshold => &["set_oracle_config"],
            Branch::OraclePublishersNotConfigured => &["submit_oracle_time"],
            Branch::OracleReportTooOld => &["submit_oracle_time"],
            Branch::NotOraclePublisher => &["submit_oracle_time"],
            Branch::RateAcceptStaleParties => &["accept_rate_change"],
            Branch::RateReserveOverflow => &["accept_rate_change"],
            Branch::RateHeadroomUnderflow => &["accept_rate_change"],
            Branch::RatePolicyBelowFloor => &["accept_rate_change"],
            Branch::RatePolicyAboveCeiling => &["accept_rate_change"],
            Branch::RateTopUpTransferFailed => &["accept_rate_change"],
            Branch::RateRefundFailed => &["accept_rate_change"],
            Branch::LineageStreamEncumbered => &["split_stream", "merge_streams"],
            Branch::AvailableBalanceOverflow => &["withdraw_many"],
            Branch::GovernorNotAllowed => &[
                "set_fee_bps",
                "nominate_governor",
                "withdraw_treasury",
                "set_frozen",
                "propose_upgrade",
                "cancel_upgrade",
                "execute_upgrade",
                "set_stream_policy",
                "governance_bootstrap",
                "policy_init",
                "import_legacy_intent",
                "approve_template",
            ],
            Branch::PayoutOverflow => &["withdraw_many", "sponsored_withdraw"],
            Branch::RecipientPayoutFailed => &["withdraw_many"],
            Branch::SchemaVersionUnsupported => &["withdraw_many", "sponsored_withdraw"],
            Branch::StreamNotFound => &[
                "withdraw_many",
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
                "split_stream",
                "merge_streams",
                "register_hook",
                "unregister_hook",
            ],
            Branch::WithdrawManyNotStreamRecipient => &["withdraw_many"],
            Branch::WithdrawMaxNothingToWithdraw => &["withdraw_many"],
            Branch::ContractFrozen => &[
                "withdraw_many",
                "propose_ownership_transfer",
                "accept_ownership_transfer",
                "cancel_ownership_transfer",
                "propose_rate_change",
                "accept_rate_change",
                "cancel_rate_change",
                "propose_sender_transfer",
                "accept_sender_transfer",
                "expire_sender_transfer",
                "create_streams",
                "approve_template",
                "instantiate_template",
                "register_hook",
                "unregister_hook",
            ],
            Branch::WithdrawManyEmpty => &["withdraw_many"],
            Branch::WithdrawManyTooLarge => &["withdraw_many"],
            Branch::WithdrawManyDuplicateIds => &["withdraw_many"],
            Branch::WithdrawManyTotalOverflow => &["withdraw_many"],
            Branch::TemplateRegistryInvalid => &[
                "register_template",
                "deprecate_template",
                "supersede_template",
            ],
            Branch::CreateBatchEmpty | Branch::CreateBatchTooLarge => &["create_streams_batch"],
            Branch::TemplateNotFound => &["instantiate_template"],
            Branch::TemplateAlreadyApproved
            | Branch::TemplateVersionMismatch
            | Branch::TemplateRateInvalid => &["approve_template"],
            Branch::TemplateValidationFailed => &["approve_template", "instantiate_template"],
            Branch::CreateDurationTooLong => &["instantiate_template"],
            Branch::HookAlreadyRegistered | Branch::InvalidHookSelector => &["register_hook"],
            Branch::HookNotFound => &["unregister_hook"],
            Branch::PolicyDepositBelowFloor
            | Branch::PolicyDurationBelowFloor
            | Branch::PolicyDurationAboveCeiling
            | Branch::PolicyRateBelowFloor
            | Branch::PolicyRateAboveCeiling => &["approve_template"],
        }
    }

    /// Human-readable condition, used to generate `docs/ERROR_SURFACE.md`.
    /// Transplanted verbatim from the core registry (`main` surface.rs).
    pub const fn condition(self) -> &'static str {
        match self {
            Branch::GovernanceNotInitialized => {
                "the governance signer set has not been bootstrapped"
            },
            Branch::GovernanceAlreadyInitialized => {
                "governance_bootstrap was called but a signer set already exists"
            },
            Branch::NotGovernanceSigner => "the caller is not a member of the signer set",
            Branch::GovernanceDuplicateSigner => {
                "the signer set lists the same address twice (one key in two slots)"
            },
            Branch::GovernanceSignerSetEmpty => "the signer set is empty",
            Branch::GovernanceTooManySigners => "the signer set exceeds MAX_SIGNERS",
            Branch::GovernanceSignersNotDistinct => {
                "the signer set holds fewer than two distinct keys"
            },
            Branch::GovernanceProposalNotFound => "no proposal is stored under the id",
            Branch::GovernanceVetoWindowOpen => {
                "execution was attempted before the veto window closed"
            },
            Branch::GovernanceVetoWindowClosed => {
                "a veto was attempted after the veto window closed"
            },
            Branch::GovernanceVetoWindowTooShort => {
                "the veto window is shorter than MIN_VETO_WINDOW_SECONDS"
            },
            Branch::GovernanceAlreadyVetoed => "the proposal was vetoed and is dead",
            Branch::GovernanceAlreadyExecuted => "the proposal has already been executed",
            Branch::GovernanceDuplicateSignature => {
                "this address already signed the proposal; execution needs two distinct keys"
            },
            Branch::GovernanceSignaturesInsufficient => {
                "fewer than the required distinct, still-current signatures are recorded"
            },
            Branch::GovernanceTimelockRequired => {
                "the action requires an executed governance proposal now that governance is bootstrapped"
            },
            Branch::ScheduleDepositBelowMinimum => {
                "the per-occurrence deposit_amount is below MIN_STREAM_DEPOSIT (the dust floor)"
            },
            Branch::ScheduleInvalidParameters => {
                "schedule parameters are inconsistent or out of bounds"
            },
            Branch::IntentNotFound => "no scheduled intent is stored under the id",
            Branch::CapacityOverflow => "deposit * duration would overflow u128",
            Branch::IntentNotPending => "the intent is already executed, cancelled, or expired",
            Branch::IntentNotExpired => "the intent has not reached expires_at",
            Branch::SponsorNotFound => "no sponsor budget is registered for the address",
            Branch::RegisterLimitNonPositive => {
                "a sponsor budget cap (per-period or per-beneficiary) is zero or negative"
            },
            Branch::SponsoredWithdrawAmountNonPositive => {
                "a sponsored claim requests a zero or negative payout"
            },
            Branch::SponsorInactive => "the sponsor's budget is paused (inactive)",
            Branch::SponsorBudgetPeriodExceeded => {
                "the claim would exceed the sponsor's per-period budget cap"
            },
            Branch::SponsorBudgetBeneficiaryExceeded => {
                "the claim would exceed the per-beneficiary budget cap"
            },
            Branch::ClaimNonceReplay => "the claim's nonce was already spent for this pair",
            Branch::ClaimExpired => "the relayed claim was submitted after its deadline",
            Branch::BeneficiaryNotEnrolled => {
                "the beneficiary has not enrolled an ed25519 consent key"
            },
            Branch::PolicyNotInitialized => "the policy module has not been initialized",
            Branch::PolicyNoQueuedChange => "no policy change is queued for the specified asset",
            Branch::PolicyTimelockNotElapsed => {
                "the timelock delay has not elapsed for this queued policy change"
            },
            Branch::PolicyNoPendingHandoff => "no admin handoff proposal is pending",
            Branch::ResolveCallerNotSender => "resolve_dispute called by a non-sender",
            Branch::StreamNotActive => "the stream status is Cancelled or Depleted",
            Branch::RaiseDisputeAlreadyActive => "raise_dispute called while a dispute is open",
            Branch::ExpireDisputeTooEarly => {
                "expire_dispute called before the dispute timelock elapsed"
            },
            Branch::NoPendingOwnership => "no ownership proposal is stored for the stream",
            Branch::AcceptNotTarget => "the caller is not the proposal's named new owner",
            Branch::OwnershipProposalExpired => {
                "the proposal's acceptance window has elapsed"
            },
            Branch::CancelProposalNotProposer => {
                "the caller did not create the pending ownership proposal"
            }
            // ---------------------------------------------- rate renegotiation,
            Branch::ProposeNotAuthorized => {
                "the caller is neither the current sender nor the current recipient"
            },
            Branch::ProposeInvalidTarget => "the proposed target already holds that role",
            Branch::ProposeAlreadyPending => {
                "an unexpired ownership proposal already exists for the stream"
            },
            Branch::SenderTransferNotFound => {
                "no sender-transfer proposal is stored for the stream"
            },
            Branch::SenderTransferNotConsenter => {
                "the caller is not the stream's recipient"
            },
            Branch::SenderTransferNonceMismatch => {
                "the presented nonce does not match the stored proposal's nonce"
            },
            Branch::SenderTransferExpired => {
                "the sender transfer's acceptance window has elapsed"
            },
            Branch::SenderTransferPending => {
                "an unexpired sender-transfer proposal already exists for the stream"
            },
            Branch::SenderTransferNotExpired => {
                "the sender transfer is still inside its acceptance window"
            },
            Branch::IntentParamsMismatch => {
                "stored parameters do not match the authorization commitment"
            },
            Branch::IntentExpired => "the intent has reached expires_at",
            Branch::IntentNotYetExecutable => "the next occurrence has not reached execute_after",
            Branch::IntentNotCancellable => "the execution window opened before cancellation",
            Branch::RateProposeNotAuthorized => {
                "the caller is neither the current sender nor the current recipient"
            },
            Branch::RateProposalAmountNonPositive => {
                "the proposed amount_per_second is zero or negative"
            },
            Branch::RateProposalWindowElapsed => {
                "the stream's end_time is at or before the current time, so no window is left to re-rate"
            },
            Branch::RateProposalPending => {
                "an unexpired rate-change proposal already exists for the stream"
            },
            Branch::RateAcceptNotTarget => {
                "the caller is not the proposal's named counterparty"
            },
            Branch::RateProposalExpired => {
                "the rate proposal's acceptance window has elapsed"
            },
            Branch::NoPendingRateChange => "no rate-change proposal is stored for the stream",
            Branch::RateCancelNotProposer => {
                "the caller did not create the pending rate-change proposal"
            },
            Branch::RateProductOverflow => "deposit * elapsed would overflow u128",
            Branch::RateSegmentSumOverflow => {
                "adding a per-segment term would overflow i128 (accrual sum, or a top-up onto a segment's allocation)"
            },
            Branch::LineageConservationViolated => {
                "split/merge outputs do not carry exactly the inputs' withdrawn, claimable and refundable value"
            },
            Branch::LineageWindowElapsed => {
                "the (earlier) stream window has elapsed; nothing is left to re-allocate"
            },
            Branch::SplitEndBeforeParent => "a child end_time is before the parent end_time",
            Branch::SplitDurationTooLong => {
                "a child window exceeds MAX_DURATION_SECONDS (100 years)"
            },
            Branch::SplitAllocationOutOfRange => {
                "first_remaining is not strictly between zero and the unaccrued remainder"
            },
            Branch::RateSegmentLimitReached => {
                "the stream already carries MAX_RATE_SEGMENTS rate-change segments"
            },
            Branch::MergeSameStream => "both ids name the same stream",
            Branch::MergeIncompatible => {
                "the streams differ in sender, recipient, token, status, cancelability, clock or refund target"
            },
            Branch::InvalidConditionThreshold => {
                "condition quorum threshold is zero or exceeds publisher count"
            },
            Branch::ConditionAlreadyRegistered => {
                "a release condition is already registered for this stream"
            },
            Branch::ConditionNotFound => "no release condition found for the stream",
            Branch::ConditionAlreadySatisfied => "release condition is already satisfied",
            Branch::NotConditionPublisher => "caller is not an authorized condition publisher",
            Branch::ConditionAttestationStale => "condition attestation timestamp is too old",
            // ------------------------------------------------------ stream templates,
            Branch::ConditionExpired => {
                "release condition has passed its timeout without satisfaction"
            },
            Branch::ConditionRegisterNotAuthorized => "the caller is neither the stream's sender nor its recipient",
            Branch::DisputeNotOpen => "no open dispute exists on the stream",
            Branch::SetFeeRateTooHigh => "new_fee_bps exceeds MAX_FEE_BPS (the protocol cap)",
            Branch::AcceptGovernorNoPending => "accept_governor with no nomination pending",
            Branch::AcceptGovernorNotNominee => "the caller is not the nominated governor",
            Branch::WithdrawTreasuryAmountNonPositive => {
                "treasury withdrawal amount is zero or negative"
            },
            Branch::WithdrawTreasuryExceedsBalance => {
                "amount exceeds fees collected minus fees already withdrawn"
            },
            Branch::TreasuryPayoutFailed => {
                "the token refuses the payout of collected protocol fees"
            },
            Branch::ExecuteUpgradeNoPending => "execute_upgrade called with no upgrade pending",
            Branch::TimelockNotExpired => "upgrade timelock delay has not yet expired",
            Branch::CancelUpgradeNoPending => "cancel_upgrade called with no upgrade pending",
            Branch::UpgradeDelayTooShort => {
                "proposed upgrade delay is shorter than MIN_UPGRADE_DELAY_SECONDS"
            },
            Branch::SponsoredWithdrawAmountExceedsAvailable => {
                "a sponsored claim exceeds the stream's accrued-but-unwithdrawn balance"
            },
            Branch::InvalidOracleThreshold => {
                "oracle threshold is invalid (e.g. zero or exceeds publisher count)"
            },
            Branch::OraclePublishersNotConfigured => "oracle publishers are not configured",
            Branch::OracleReportTooOld => "oracle report timestamp is too far in the past or future",
            Branch::NotOraclePublisher => "the caller is not an authorized oracle publisher",
            Branch::RateAcceptStaleParties => {
                "the proposal's proposer or counterparty no longer holds a role on the stream"
            },
            Branch::RateReserveOverflow => {
                "amount_per_second * remaining_seconds (or owed + that reserve) would overflow i128"
            },
            Branch::RateHeadroomUnderflow => {
                "deposit - owed would underflow (an invariant-violating stored stream)"
            },
            Branch::RatePolicyBelowFloor => {
                "the new rate is below the governance policy rate floor"
            },
            Branch::RatePolicyAboveCeiling => {
                "the new rate exceeds the governance policy rate ceiling"
            },
            Branch::RateTopUpTransferFailed => {
                "the token refuses the pull of the shortfall a rate increase requires"
            },
            Branch::RateRefundFailed => {
                "the token refuses the refund of the escrow a rate decrease frees"
            }
            // ------------------------------------------------------- pause / resume,
            Branch::LineageStreamEncumbered => {
                "an input stream is paused, disputed, hook-bound, release-gated, has an outstanding advance or a pending proposal"
            },
            Branch::AvailableBalanceOverflow => {
                "withdrawn exceeds streamed (an invariant-violating stored stream)"
            },
            Branch::GovernorNotAllowed => "the caller is not the treasury governor",
            Branch::PayoutOverflow => "withdrawn + amount would overflow i128",
            Branch::RecipientPayoutFailed => {
                "the token refuses a payout to the recipient"
            },
            Branch::SchemaVersionUnsupported => {
                "the stored record carries a layout version this build does not understand"
            },
            Branch::StreamNotFound => "no stream is stored under the id",
            Branch::WithdrawManyNotStreamRecipient => {
                "a stream in the batch belongs to a different recipient than the caller"
            },
            Branch::WithdrawMaxNothingToWithdraw => {
                "nothing has accrued yet, or everything accrued was already withdrawn"
            },
            Branch::ContractFrozen => "the contract is frozen for maintenance or upgrade",
            Branch::WithdrawManyEmpty => "the batch withdraw was requested with zero stream ids",
            Branch::WithdrawManyTooLarge => {
                "the batch withdraw exceeds MAX_WITHDRAW_BATCH stream ids"
            },
            Branch::WithdrawManyDuplicateIds => {
                "the same stream id appears more than once in the batch"
            },
            Branch::WithdrawManyTotalOverflow => {
                "summing the batch's per-stream payouts into the summary total would overflow"
            }
            Branch::TemplateRegistryInvalid => {
                "template registry state transition or version reference is invalid"
            }
            Branch::CreateBatchEmpty => "entries is empty",
            Branch::CreateBatchTooLarge => "entries length exceeds MAX_BATCH",
            Branch::TemplateNotFound => "template id and version not found",
            Branch::TemplateAlreadyApproved => "template version has already been approved",
            Branch::TemplateVersionMismatch => {
                "template version must be exactly next in sequence"
            }
            Branch::TemplateValidationFailed => {
                "template parameters fail validation against policy"
            }
            Branch::TemplateRateInvalid => {
                "template stream rate evaluates to zero or overflow"
            }
            Branch::CreateDurationTooLong => "duration exceeds MAX_DURATION_SECONDS (100 years)",
            Branch::HookAlreadyRegistered => {
                "a callback hook is already registered for this event class"
            }
            Branch::HookNotFound => "no callback hook found to unregister",
            Branch::InvalidHookSelector => "callback selector is invalid",
            Branch::PolicyDepositBelowFloor => {
                "stream deposit is below the governance policy floor"
            }
            Branch::PolicyDurationBelowFloor => {
                "stream duration is below the governance policy floor"
            }
            Branch::PolicyDurationAboveCeiling => {
                "stream duration exceeds the governance policy ceiling"
            }
            Branch::PolicyRateBelowFloor => "stream rate is below the governance policy floor",
            Branch::PolicyRateAboveCeiling => {
                "stream rate exceeds the governance policy ceiling"
            }
            // ----------------------------------------------------------- receivables,
        }
    }

    /// Whether this branch can fire. No admin branch is defensive today:
    /// every admin branch guards a caller-visible validation, so all are
    /// reachable; the match arm exists so a future defensive branch is
    /// declared explicitly instead of silently defaulting.
    pub const fn reachability(self) -> Reachability {
        match self {
            // Invariant-protected guards, as in the core registry: for every
            // stored stream `0 <= withdrawn <= streamed <= deposit <= i128::MAX`,
            // so these checked operations cannot cross an i128 boundary, and
            // `check_conservation` re-derives an identity the construction
            // already guarantees.
            Branch::RateSegmentSumOverflow
            | Branch::RateHeadroomUnderflow
            | Branch::LineageConservationViolated
            | Branch::WithdrawManyTotalOverflow
            | Branch::AvailableBalanceOverflow
            | Branch::PayoutOverflow => Reachability::Defensive,

            _ => Reachability::Reachable,
        }
    }
}

/// Funnel an expected failure through its branch. In non-test builds this
/// is exactly the error it returns.
pub fn reject(branch: Branch) -> StreamError {
    branch.error()
}
