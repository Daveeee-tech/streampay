//! Events emitted by the admin contract.
//!
//! Moved verbatim from `contracts/streaming-payments/src/events.rs`:
//! these are the governance lifecycle events, emitted by the admin
//! contract's governance entrypoints. The `action` fields reference
//! `crate::governance::GovernanceAction` (this crate).

use soroban_sdk::{contractevent, Address, BytesN, Vec};

use streampay_types::{OwnershipRole, WithdrawOutcome};
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the signer set is established or rotated, and when the veto"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " window changes. The set is emitted in full because \"which keys govern this"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " contract\" is only auditable from the transcript, not from a delta."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GovernanceSignersSet {
    #[topic]
    pub set_by: Address,
    pub signers: Vec<Address>,
    pub veto_window: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a signer proposes an admin action. `executable_at` is the end of"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the veto window: from that timestamp the proposal is executable by anyone and"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " is never voided by time.")]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GovernanceActionProposed {
    #[topic]
    pub proposal_id: u64,
    pub proposed_by: Address,
    pub executable_at: u64,
    pub action: crate::governance::GovernanceAction,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted for each distinct signature. A second signature from an address that"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " already signed is refused before this event can fire, so `signature_count`"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " here is always a count of distinct keys."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GovernanceActionSigned {
    #[topic]
    pub proposal_id: u64,
    pub signer: Address,
    pub signature_count: u32,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a signer vetoes a proposal inside its veto window."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GovernanceActionVetoed {
    #[topic]
    pub proposal_id: u64,
    pub vetoed_by: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a matured, multiply-signed proposal is applied. `executed_by` is"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " whoever submitted the transaction — execution is permissionless — while"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `signers` names the keys that actually authorized it."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GovernanceActionExecuted {
    #[topic]
    pub proposal_id: u64,
    pub action: crate::governance::GovernanceAction,
    pub signers: Vec<Address>,
    pub executed_by: Address,
}

// ------------------------------------------------------------------ schedule
//
// Scheduled stream intents (moved here from the core contract, issue #441).
// The intent state lives here; the escrow is held by the core contract.
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a sender pre-authorizes a future (optionally recurring)"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " stream creation and escrows the deposit plus keeper fee budget."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamScheduled {
    #[topic]
    pub intent_id: u64,
    pub sender: Address,
    pub recipient: Address,
    pub token: Address,
    pub deposit: i128,
    pub start_time: u64,
    pub end_time: u64,
    pub cancelable: bool,
    pub interval: u64,
    pub occurrences: u32,
    pub fee_budget: i128,
    pub execute_after: u64,
    pub expires_at: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a keeper executes one occurrence of a scheduled intent,"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " creating the stream and paying itself the escrowed per-occurrence fee."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScheduledStreamExecuted {
    #[topic]
    pub intent_id: u64,
    pub keeper: Address,
    pub stream_id: u64,
    pub occurrence_index: u32,
    pub occurrences_remaining: u32,
    pub fee_paid: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a sender cancels a not-yet-executable intent and is refunded"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the escrow for all outstanding occurrences."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScheduledIntentCancelled {
    #[topic]
    pub intent_id: u64,
    pub sender: Address,
    pub refund: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an intent passed `expires_at` with occurrences outstanding and"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " its escrow was returned to the sender."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScheduledIntentExpired {
    #[topic]
    pub intent_id: u64,
    pub sender: Address,
    pub refund: i128,
}

// ------------------------------------------------------------------ sponsor
//
// Sponsorship (moved here from the core contract, issue #441). The sponsor
// budget state lives here; the stream withdrawal is done by the core
// contract through `admin_sponsored_withdraw`.
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a sponsor registers (or reconfigures) a gas-sponsorship"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " budget. Keyed by the sponsor address; the `registered` symbol lets indexers"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " separate budget setup from sponsored claims."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SponsorRegistered {
    #[topic]
    pub sponsor: Address,
    #[topic]
    pub kind: soroban_sdk::Symbol,
    pub token: Address,
    pub per_period_limit: i128,
    pub per_beneficiary_limit: i128,
    pub window_seconds: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a sponsor pauses or resumes its budget."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SponsorActiveSet {
    #[topic]
    pub sponsor: Address,
    #[topic]
    pub kind: soroban_sdk::Symbol,
    pub active: bool,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a beneficiary binds an ed25519 consent key, and again whenever"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " they rotate it. Keyed by the beneficiary address."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BeneficiaryEnrolled {
    #[topic]
    pub beneficiary: Address,
    #[topic]
    pub kind: soroban_sdk::Symbol,
    pub public_key: BytesN<32>,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a sponsor rotates its authorized operator (relayer) key. The"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " previous operator key stops validating relay signatures immediately."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OperatorKeyRotated {
    #[topic]
    pub sponsor: Address,
    #[topic]
    pub kind: soroban_sdk::Symbol,
    pub new_operator_key: BytesN<32>,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a claim is sponsored and paid out: the operator relayed the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " beneficiary's withdrawal and the sponsor's budget absorbed the gas. The"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " payout still flows from the stream, exactly as in an unsponsored withdraw."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SponsorClaim {
    #[topic]
    pub sponsor: Address,
    #[topic]
    pub kind: soroban_sdk::Symbol,
    #[topic]
    pub stream_id: u64,
    pub beneficiary: Address,
    pub amount: i128,
    pub nonce: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the policy module is initialized with its initial admin."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyInitialized {
    pub admin: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when an asset allowlist mutation is proposed and queued under timelock."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyAssetQueued {
    #[topic]
    pub asset: Address,
    pub allowed: bool,
    pub executable_after: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a queued asset allowlist change is executed after timelock expiry."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyAssetExecuted {
    #[topic]
    pub asset: Address,
    pub allowed: bool,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the admin proposes a new admin in step 1 of the two-step handoff."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyHandoffProposed {
    #[topic]
    pub current_admin: Address,
    pub proposed_admin: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the proposed admin accepts the handoff in step 2."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyHandoffAccepted {
    #[topic]
    pub new_admin: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a pending admin handoff is cancelled by the current admin."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyHandoffCancelled {
    #[topic]
    pub proposed_admin: Address,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the recipient raises a dispute, freezing the stream's"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " cancel/top-up mutations until resolution or expiry. The bond (stream"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " token, held by the contract) accompanies the flag."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeRaised {
    #[topic]
    pub stream_id: u64,
    pub recipient: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Bond pulled into the contract for the duration of the dispute."
    )]
    pub bond: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " First ledger timestamp at which the dispute can be expired."
    )]
    pub expires_at: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the sender resolves an open dispute. `accept = true`"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " refunds the bond to the recipient and unwinds the stream pro-rata"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " (a `StreamCancelled` event accompanies it); `accept = false` treats the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " dispute as bad-faith and slashes the bond to the sender, resuming the"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " stream normally.")]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeResolved {
    #[topic]
    pub stream_id: u64,
    pub sender: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Whether the sender accepted the dispute as legitimate."
    )]
    pub accept: bool,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The bond at stake (paid to the recipient on accept, slashed to the"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " sender otherwise).")]
    pub bond: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a dispute's timelock expires without a verdict: the stream"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " resumes and the bond is split, `sender_share` rounding up."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeExpired {
    #[topic]
    pub stream_id: u64,
    pub recipient: Address,
    pub bond: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Half of the bond (rounded up) paid to the sender as compensation for"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " the frozen window.")]
    pub sender_share: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The remainder of the bond refunded to the recipient."
    )]
    pub recipient_share: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a current sender or recipient proposes handing their role to a"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " new address. The handoff takes effect only when the target accepts."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OwnershipProposed {
    #[topic]
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The current role holder (must be the stream's sender or recipient)."
    )]
    pub current_owner: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Address that must accept before the role moves."
    )]
    pub new_owner: Address,
    pub role: OwnershipRole,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp at or after which the proposal is stale."
    )]
    pub expires_at: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a proposed ownership handoff is accepted by its target. The"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " stream's accounting fields (`deposit`, `withdrawn`, time window) are"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " unchanged; only the role address moves."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OwnershipAccepted {
    #[topic]
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The role holder before the transfer."
    )]
    pub previous_owner: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The new role holder (the accepting address)."
    )]
    pub new_owner: Address,
    pub role: OwnershipRole,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the sender proposes handing the payer role to a new address."
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Unlike [`OwnershipProposed`], this handoff is not completed by the target's"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " acceptance: the *recipient* consents, because changing who pays them (and"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " who can cancel on them) is their risk to take."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SenderTransferProposed {
    #[topic]
    pub stream_id: u64,
    pub sender_from: Address,
    pub new_sender: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The proposal's freshness marker, which the consenting call must repeat."
    )]
    pub nonce: u64,
    pub expires_at: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Whether consenting also moves the refund claim for the existing deposit."
    )]
    pub transfer_refund_rights: bool,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the recipient's consent executes a proposed sender transfer."
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `sender_from` / `sender_to` name both sides of the hop; the accounting"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " fields of the stream are untouched."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SenderTransferred {
    #[topic]
    pub stream_id: u64,
    pub sender_from: Address,
    pub sender_to: Address,
    pub nonce: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " False when the deposit's refund claim stayed with the original sender —"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the default, and the reason this is a field rather than an inference."
    )]
    pub refund_rights_transferred: bool,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a proposal that aged out of its acceptance window is reclaimed,"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " freeing its storage. The role never moved."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SenderTransferExpired {
    #[topic]
    pub stream_id: u64,
    pub sender_from: Address,
    pub new_sender: Address,
    pub nonce: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when the sender or recipient proposes a new streaming rate. The"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " change takes effect only when the counterparty accepts, and only from the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " moment of acceptance: nothing accrues differently before it, and the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `RateChangeAccepted` event that follows carries the settled amounts."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateChangeProposed {
    #[topic]
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The proposing party (the stream's sender or recipient)."
    )]
    pub proposed_by: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The party whose acceptance the change requires."
    )]
    pub counterparty: Address,
    pub amount_per_second: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp at or after which the proposal is stale."
    )]
    pub expires_at: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a pending rate change is accepted and its rebalancing settles."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " The four amounts are the whole funds-bug audit trail for one change, and"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " they are exact by construction: `reserved_at_new_rate` is an integer product"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " (`new_amount_per_second * window length`) and `deposit` is"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `owed_at_change + reserved_at_new_rate`. `adjustment` is the signed"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " difference against the deposit before the change — positive means the sender"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " topped up that amount, negative means the sender was refunded its absolute"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " value, zero means the old reserve still covered the new rate exactly."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateChangeAccepted {
    #[topic]
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The accepting counterparty (the address that authorized the change)."
    )]
    pub accepted_by: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Rate in effect from `effective_from` (inclusive) to the stream's"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `end_time`; the rate the proposal committed to."
    )]
    pub new_amount_per_second: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " First timestamp accrued at the new rate."
    )]
    pub effective_from: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Accrued at `effective_from` under the previous schedule. The change"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " cannot alter this amount — that is the property the segment split keeps."
    )]
    pub owed_at_change: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Reserved for `[effective_from, end_time)` at the new rate."
    )]
    pub reserved_at_new_rate: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Funds moved to settle the change (see the struct docs)."
    )]
    pub adjustment: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Stream deposit after the adjustment; equals"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `owed_at_change + reserved_at_new_rate`."
    )]
    pub deposit: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a release condition is registered for a stream."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConditionRegistered {
    #[topic]
    pub stream_id: u64,
    pub condition_id: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a release condition is attested and met."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConditionMet {
    #[topic]
    pub stream_id: u64,
    pub condition_id: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when a release condition expires without being met."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConditionExpired {
    #[topic]
    pub stream_id: u64,
    pub condition_id: u64,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when `split_stream` splits a stream into two children. The parent"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " becomes `Cancelled` with no payout; its history (accrued amount and"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " cumulative `withdrawn`) moves to `first_child_id`, and its unaccrued"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " remainder is divided between the two children from `split_at` on."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitStream {
    #[topic]
    pub parent_id: u64,
    pub first_child_id: u64,
    pub second_child_id: u64,
    pub split_at: u64,
    pub first_remaining: i128,
    pub second_remaining: i128,
    pub first_end_time: u64,
    pub second_end_time: u64,
    pub claimable: i128,
    pub withdrawn: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted when `merge_streams` merges two streams into `child_id`. Both"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " parents become `Cancelled` with no payout; their histories and summed"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " remainders stream on the child until `end_time`, the earlier parent end."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MergeStream {
    #[topic]
    pub child_id: u64,
    pub first_parent_id: u64,
    pub second_parent_id: u64,
    pub merged_at: u64,
    pub remaining: i128,
    pub end_time: u64,
    pub claimable: i128,
    pub withdrawn: i128,
}
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Emitted once after a `withdraw_many` batch settles, alongside the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " per-stream [`Withdrawn`] events. The per-stream shape is unchanged so"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " existing consumers keep working; this event is the batch-level view: every"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " entry that paid, the total, and how many of the requested ids were skipped."
)]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchWithdrawSummary {
    #[topic]
    pub recipient: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Entries that settled, in request order. A skipped entry appears only in"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the entrypoint's return value, never here — nothing was paid for it."
    )]
    pub settled: Vec<WithdrawOutcome>,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Sum of the delivered amounts: the total the recipient received."
    )]
    pub total: i128,
    #[cfg_attr(not(target_family = "wasm"), doc = " Ids the caller asked for.")]
    pub requested: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `requested - settled.len()`: entries skipped with a per-entry error."
    )]
    pub skipped: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateRegistered {
    #[topic]
    pub template_id: u32,
    #[topic]
    pub version: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateDeprecated {
    #[topic]
    pub template_id: u32,
    #[topic]
    pub version: u32,
    pub deprecated_at: u64,
    pub reason_hash: Option<soroban_sdk::BytesN<32>>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateSuperseded {
    #[topic]
    pub template_id: u32,
    #[topic]
    pub version: u32,
    pub superseded_by: u32,
    pub deprecated_at: u64,
    pub reason_hash: Option<soroban_sdk::BytesN<32>>,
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
