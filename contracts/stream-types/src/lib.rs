#![no_std]

//! Shared Soroban types for the StreamPay contracts.
//!
//! These types cross the core (`streaming-payments`) <-> admin
//! (`stream-admin`) contract boundary — as `admin_apply` arguments, setter
//! arguments, and view returns — so they live in one crate both contracts
//! depend on. Their XDR shape is part of the public interface: do not
//! reorder fields, rename variants, or change types. See
//! `docs/SPLIT_DESIGN.md` for the split design.

pub mod admin;
pub mod errors;
pub mod types;

pub use admin::AdminAction;
pub use errors::StreamError;
pub use types::{bond_shares, required_bond};
pub use types::{
    ConditionAttestation, ConditionPredicate, ConditionStatus, Dispute, FeeScan, IntentStatus,
    LineageChild, LineageInput, OracleConfig, OracleReport, PeriodSpend, RateSegment,
    ReputationRecord, ReputationView, ResolvedTime, ScheduledIntent, SponsorConfig, Stream,
    StreamCondition, StreamPolicy, StreamStatus, Treasury, WithdrawEntry, WithdrawOutcome,
};
pub use types::{
    OwnershipRole, PendingOwnership, PendingRateChange, PendingSenderTransfer, QueuedAssetChange,
    RateChangeResult, SenderHistory, SenderTransferRecord, DISPUTE_BOND_BPS,
    DISPUTE_TIMEOUT_SECONDS, MAX_DURATION_SECONDS, MAX_RATE_SEGMENTS, MAX_WITHDRAW_BATCH,
    MIN_DISPUTE_BOND, OWNERSHIP_PROPOSAL_TTL_SECONDS, RATE_PROPOSAL_TTL_SECONDS,
};

pub use types::{
    BatchEntry, HookEventClass, HookFailurePolicy, StreamHook, StreamInput, StreamTemplate,
    TemplateLineage, MAX_BATCH, MIN_BATCH,
};
pub use types::{
    StreamSwap, SwapStatus, VestingKind, VestingScheduleDescriptor, VestingTemplate,
    SWAP_PROPOSAL_TTL_SECONDS, VESTING_BPS_DENOMINATOR,
};
