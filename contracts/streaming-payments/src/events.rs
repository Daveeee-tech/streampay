//! Events emitted by StreamPay.
//!
//! Per-stream events are keyed by `stream_id`; `StreamsCreated` is keyed by
//! sender and carries the batch ids. (`BatchWithdrawSummary` is keyed by the
//! recipient of a `withdraw_many` call and lives in the admin contract,
//! issue #441.) Non-topic fields are event data.

use soroban_sdk::{contractevent, Address, BytesN, Symbol, Vec};
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a new stream is created and its deposit pulled in."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamCreated {
    #[topic]
    pub stream_id: u64,
    pub sender: Address,
    pub recipient: Address,
    pub token: Address,
    pub deposit: i128,
    pub start_time: u64,
    pub end_time: u64,
    pub cancelable: bool,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted once after an atomic batch creates its streams."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamsCreated {
    #[topic]
    pub sender: Address,
    pub stream_ids: Vec<u64>,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the recipient withdraws accrued funds."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
    #[topic]
    pub stream_id: u64,
    pub recipient: Address,
    pub amount: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total withdrawn from the stream after this withdrawal."
    )]
    pub withdrawn_total: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a stream is cancelled. The recipient's accrued balance and"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the sender's refund are both paid atomically in the same transaction."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamCancelled {
    #[topic]
    pub stream_id: u64,
    pub cancelled_by: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Amount paid out to the recipient at cancellation."
    )]
    pub recipient_amount: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Amount refunded to the sender at cancellation."
    )]
    pub sender_amount: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the sender adds funds to an existing stream."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamToppedUp {
    #[topic]
    pub stream_id: u64,
    pub sender: Address,
    pub amount: i128,
    #[cfg_attr(not(target_family = "wasm"), doc = " Stream deposit after the top-up.")]
    pub new_deposit: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the sender pauses a stream, freezing accrual at `paused_at`."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamPaused {
    #[topic]
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Stream-clock timestamp at which accrual was frozen."
    )]
    pub paused_at: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the sender resumes a paused stream. The window shifts by"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the paused length, so accrual continues from the frozen point."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamResumed {
    #[topic]
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The stream's `end_time` after shifting it by the paused length."
    )]
    pub new_end_time: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted exactly once per funded stream that owes a protocol fee, in the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " same transaction as (and immediately after) `StreamCreated`. Keyed by"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `stream_id` so fee history is auditable per stream; the stream's stored"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " fee (`stream_fee` read) and the token's `treasury_status` totals must"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " always reconcile with the sum of these events — that reconciliation is"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the treasury invariant, checkable by anyone via `verify_treasury` and"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " `scripts/verify-fees.ts`.")]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeCharged {
    #[topic]
    pub stream_id: u64,
    pub token: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The sender who paid the fee on top of the deposit."
    )]
    pub payer: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Fee amount in smallest token units (deposit * fee_bps / 10_000, floored)."
    )]
    pub amount: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The fee rate in basis points that produced this amount."
    )]
    pub fee_bps: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the treasury governor withdraws accumulated protocol fees for"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " one token. Keyed by `token` (treasury accounting is per token);"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `withdrawn_total` carries the cumulative withdrawn amount so event"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " consumers can reconcile against `treasury_status` without reading state."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeWithdrawn {
    #[topic]
    pub token: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The governor who authorized the withdrawal."
    )]
    pub governor: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Where the withdrawn fees were sent."
    )]
    pub recipient: Address,
    pub amount: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total fees withdrawn for this token after this withdrawal."
    )]
    pub withdrawn_total: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a contract upgrade is proposed with a timelock delay."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeProposed {
    #[topic]
    pub new_wasm_hash: BytesN<32>,
    pub unlock_time: u64,
    pub proposer: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a pending contract upgrade is cancelled by the governor."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeCancelled {
    #[topic]
    pub new_wasm_hash: BytesN<32>,
    pub cancelled_by: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a contract upgrade is executed after its timelock has elapsed."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContractUpgraded {
    #[topic]
    pub new_wasm_hash: BytesN<32>,
    pub executed_by: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the contract freeze state is toggled by the governor."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContractFrozenStateChanged {
    #[topic]
    pub frozen: bool,
    pub changed_by: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a batch of streams is migrated to a new storage schema version."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StorageMigrated {
    #[topic]
    pub from_version: u32,
    #[topic]
    pub to_version: u32,
    pub start_id: u64,
    pub end_id: u64,
    pub is_complete: bool,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a single stream's storage record is re-encoded under a new"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " layout version. Only fired when a rewrite actually happened: an"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " already-current record migrates as a silent no-op, so the absence of this"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " event is what makes repeated `migrate_stream_version` calls idempotent."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamRecordMigrated {
    #[topic]
    pub stream_id: u64,
    pub from_version: u32,
    pub to_version: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a stream policy floor/ceiling configuration is updated."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamPolicySet {
    pub token: Option<Address>,
    pub old_policy: Option<crate::policy::StreamPolicy>,
    pub new_policy: crate::policy::StreamPolicy,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the oracle configuration is updated by governance."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleConfigUpdated {
    pub threshold: u32,
    pub max_stale_seconds: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an authorized oracle publisher reports a reference timestamp."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleTimeReported {
    #[topic]
    pub publisher: Address,
    pub reported_time: u64,
    pub ledger_time: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when oracle time resolution falls back to native ledger time due to"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " stale feed, insufficient reports, or unconfigured registry."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleStaleFallback {
    #[topic]
    pub stream_id: u64,
    pub ledger_time: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted whenever the refund claim of a stream is pinned to a new address —"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " at creation (`create_stream_with_refund`) or later by the sender"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " (`set_refund_target`). The unstreamed remainder of the deposit is paid to"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `new_target` on cancellation instead of to the sender. Accrual, the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " recipient's claims and who may cancel are untouched: this is a destination"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " change, not a value change.")]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamRefundTargetChanged {
    #[topic]
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The address that held the claim before this change: the previous"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `new_target`, or the sender on the first routing of a stream."
    )]
    pub previous_target: Address,
    pub new_target: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " True when the routing was set by `create_stream_with_refund`, so a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " reader can tell a creation-time destination from a later amendment."
    )]
    pub at_creation: bool,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a recipient draws an advance against future stream accrual."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdvanceDrawn {
    #[topic]
    pub stream_id: u64,
    pub recipient: Address,
    pub lender: Address,
    pub amount: i128,
    pub fee: i128,
    pub repayment_bps: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an advance is partially or fully repaid."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdvanceRepaid {
    #[topic]
    pub stream_id: u64,
    pub recipient: Address,
    pub lender: Address,
    pub amount: i128,
    pub remaining_owed: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an advance is liquidated upon stream cancellation."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdvanceLiquidated {
    #[topic]
    pub stream_id: u64,
    pub recipient: Address,
    pub lender: Address,
    pub amount: i128,
    pub remaining_unpaid: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when governance approves a new stream template or version."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateApproved {
    #[topic]
    pub template_id: u32,
    pub version: u32,
    pub token: Address,
    pub duration: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a stream is instantiated from an approved template."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateInstantiated {
    #[topic]
    pub template_id: u32,
    pub version: u32,
    pub stream_id: u64,
    pub sender: Address,
    pub recipient: Address,
    pub deposit: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an integrator callback hook is registered."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HookRegistered {
    #[topic]
    pub stream_id: u64,
    pub event_class: Symbol,
    pub callback_contract: Address,
    pub selector: Symbol,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an integrator callback hook is invoked successfully."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HookInvoked {
    #[topic]
    pub stream_id: u64,
    pub event_class: Symbol,
    pub callback_contract: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an integrator callback hook fails or reverts."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HookFailed {
    #[topic]
    pub stream_id: u64,
    pub event_class: Symbol,
    pub callback_contract: Address,
    pub error_code: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when `sweep_stream` removes a finished, settled, unencumbered"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " stream's storage (#78). No tokens move: a swept stream holds none."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamSwept {
    #[topic]
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The stream's refund target at sweep time: the designated party for its"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " unaccrued remainder. The sweep pays it nothing (the stream holds no tokens,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " and Soroban does not refund prepaid rent when an entry is deleted)."
    )]
    pub refund_target: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " True when the stream ended `Depleted`, false when it ended `Cancelled`."
    )]
    pub depleted: bool,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Number of per-stream persistent entries deleted."
    )]
    pub entries_removed: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an emergency state-migration export is finalized on the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " source instance (issue #569). `root` is the Merkle root over every"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " exported record, published on-chain by this event and by the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `migration_export` view; the source instance is frozen from the"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " moment the export began.")]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationExported {
    #[topic]
    pub source: Address,
    pub nonce: u64,
    pub root: BytesN<32>,
    pub records: u64,
    pub total_value: i128,
    pub pages: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a migration import completes on the target instance:"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " every page verified against the source's published root and written,"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " with the imported totals matching the exported totals (conservation)."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationImported {
    #[topic]
    pub source: Address,
    pub nonce: u64,
    pub root: BytesN<32>,
    pub records: u64,
    pub total_value: i128,
    pub pages: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a migration is finalized on the target instance. The"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " root is consumed at this point: it can never be imported into this"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " instance again. The target stays frozen until governance unfreezes it."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MigrationFinalized {
    #[topic]
    pub source: Address,
    pub nonce: u64,
    pub root: BytesN<32>,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when `create_stream_with_nft` atomically creates a stream and"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " mints its linked stream NFT in the same transaction. Keyed by both the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " stream id and the NFT contract, so the bidirectional link (stream -> NFT"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " here, NFT -> stream in the companion's bound stream id) is auditable"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " from the event trail alone.")]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamNftMinted {
    #[topic]
    pub stream_id: u64,
    #[topic]
    pub nft_contract: Address,
    pub recipient: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted in the failure path of `create_stream_with_nft` immediately"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " before the call aborts with the mapped `StreamError`. Because the abort"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " rolls the transaction back, this event is visible in simulation/trace"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " output rather than the committed ledger log: its role is diagnostics,"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " while the no-orphan invariant itself is enforced by the rollback."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamNftLinkFailed {
    #[topic]
    pub stream_id: u64,
    #[topic]
    pub nft_contract: Address,
    pub recipient: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The mapped StreamPay error code the call aborts with (never a raw"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " NFT-contract code).")]
    pub error_code: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an address's reputation record changes after a resolved"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " dispute (issue #574). Completions emit no event: they are derived at"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " read time from the settlement state itself (see reputation.rs). Carries"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " the subject's new")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " raw (pre-decay) score and completion count so indexers can track the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " score without re-reading storage."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReputationUpdated {
    #[topic]
    pub subject: Address,
    pub stream_id: u64,
    pub score: u32,
    pub completed_streams: u32,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when one party proposes a stream rate swap linking two sibling streams."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapProposed {
    #[topic]
    pub swap_id: u64,
    pub leg_a_id: u64,
    pub leg_b_id: u64,
    pub proposed_by: Address,
    pub counterparty: Address,
    pub expires_at: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the counterparty accepts and activates a stream rate swap."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapExecuted {
    #[topic]
    pub swap_id: u64,
    pub leg_a_id: u64,
    pub leg_b_id: u64,
    pub executed_by: Address,
    pub executed_at: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a stream rate swap is unwound on cancel, expiry, or explicit unwind."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SwapUnwound {
    #[topic]
    pub swap_id: u64,
    pub leg_a_id: u64,
    pub leg_b_id: u64,
    pub reason: Symbol,
    pub total_net_to_b: i128,
    pub total_net_to_a: i128,
}
