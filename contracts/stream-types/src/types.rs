//! Shared Soroban types for the StreamPay contracts.
//!
//! These types cross the core <-> admin contract boundary
//! (as `admin_apply` arguments, setter arguments, and view
//! returns), so they live in one crate both contracts depend
//! on. Their XDR shape is part of the public interface: do not
//! reorder fields, rename variants, or change types. The
//! definitions here are copied verbatim from
//! `contracts/streaming-payments/src/` (see docs/SPLIT_DESIGN.md).

use crate::errors::StreamError;
use soroban_sdk::{contracttype, Address, BytesN, Vec};

#[cfg_attr(not(target_family = "wasm"), doc = " Lifecycle state of a stream.")]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum StreamStatus {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Running; funds accrue and can be withdrawn or topped up."
    )]
    Active,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Cancelled; remaining funds were split at cancellation. Terminal."
    )]
    Cancelled,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Fully streamed and fully withdrawn. Terminal."
    )]
    Depleted,
}

#[cfg_attr(not(target_family = "wasm"), doc = " Full state of a payment stream.")]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Field order and names are the storage wire format: appending a field is a"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " schema change that bumps [`CURRENT_STREAM_RECORD_VERSION`], and the field"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " must be an `Option` (or defaulted by a migration) so older records keep"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " decoding.")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stream {
    pub id: u64,
    pub sender: Address,
    pub recipient: Address,
    pub token: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total amount funded into the stream (original deposit + top-ups)."
    )]
    pub deposit: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total amount paid to the recipient so far (withdrawals + cancel payout)."
    )]
    pub withdrawn: i128,
    pub start_time: u64,
    pub end_time: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " If true, the recipient may also cancel and reclaim their accrued balance."
    )]
    pub cancelable: bool,
    pub status: StreamStatus,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " If true, settles against external oracle time feed instead of ledger time."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Optional because records written before the oracle clock existed carry no"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `use_oracle` key at all; the SDK decodes an absent field as `None`, which"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " means ledger time. Every stream this build writes sets `Some(_)`, so the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " on-ledger shape of new records is unchanged."
    )]
    pub use_oracle: Option<bool>,
}

impl Stream {
    /// Seconds in the stream's full window. Always `>= 1` for a stored stream
    /// (`create_stream` rejects `end_time <= start_time`).
    pub fn duration(&self) -> u64 {
        self.end_time - self.start_time
    }

    /// The oracle flag as behaviour. `None` is a pre-oracle record and settles
    /// against ledger time, exactly like `Some(false)`.
    pub fn uses_oracle(&self) -> bool {
        self.use_oracle.unwrap_or(false)
    }
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " One window of a stream's piecewise rate schedule."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " A segment reserves `allocation` tokens for the half-open window"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `[start_time, end_time)` and accrues them pro rata over `basis_seconds`:"
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(not(target_family = "wasm"), doc = " ```text")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " floor(allocation * elapsed_within_window / basis_seconds)"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " ```")]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `basis_seconds` is normally the window's own length, which makes the term"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " exact (no rounding at all) whenever `allocation` is a whole multiple of it —"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the shape every renegotiated segment has, because it is priced as"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `amount_per_second * window_length`. It is the *original* stream duration for"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the first segment of a renegotiated stream, whose `allocation` is the deposit"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the schedule started from: keeping that pair untouched is what makes an"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " accepted change unable to re-price the past."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Because each window is a sub-interval of the stream, the elapsed part of it"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " is never longer than `basis_seconds`, which is the condition"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " [`validate_capacity`] needs to guarantee the product cannot overflow."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateSegment {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " First timestamp this segment accrues at (inclusive)."
    )]
    pub start_time: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Last timestamp this segment accrues at (exclusive)."
    )]
    pub end_time: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Tokens reserved for the window, as of the segment being accepted."
    )]
    pub allocation: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Divisor of the pro-rata term; see the struct docs."
    )]
    pub basis_seconds: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " One output child of a lineage split/merge, as planned by the admin"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " contract and applied by the core setters. `stream.id` is assigned by"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the core setter from the stream-id reservation; the value carried here"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " is ignored on apply and must equal the `next_stream_id` the admin read"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " from the `lineage_input` view.")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LineageChild {
    pub stream: Stream,
    pub segments: Vec<RateSegment>,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Everything the admin contract needs to plan a split or a merge of one"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " stream, read from core state in one call. `resolved_now` is the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " oracle-resolved time (or ledger fallback) clamped to the stream's start,"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " i.e. the boundary the lineage planning must not accrue past."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LineageInput {
    pub stream: Stream,
    pub segments: Vec<RateSegment>,
    pub resolved_now: u64,
    pub next_stream_id: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `withdraw_many` answers every requested id (see [`WithdrawEntry`]) and this"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " type describes money that actually moved, so it is also what the batch's"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the `BatchWithdrawSummary` event event lists."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WithdrawOutcome {
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The whole accrued-but-unwithdrawn balance delivered for this stream."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Always positive: an entry that had nothing to pay is an `Err`, not a"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " zero-amount outcome.")]
    pub amount: i128,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " The per-entry answer of `withdraw_many`, one per"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " requested id and in request order."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " This is deliberately a struct carrying an amount *or* a code, rather than a"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `Vec<Result<WithdrawOutcome, StreamError>>`. Soroban encodes `Result::Err` as"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " an `ScError`, and the off-chain ScVal decoder (`scValToNative` in"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `@stellar/stellar-sdk`) has no conversion for it, so a batch with even one"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " skipped entry would arrive as a decode failure instead of a partial result —"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " defeating the point of per-entry isolation. A map per entry always decodes,"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " and `code` is the same stable discriminant the contract reports on a revert."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WithdrawEntry {
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Tokens delivered for this stream; `0` when the entry was skipped."
    )]
    pub amount: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `0` once the entry settled, otherwise the [`crate::StreamError`] that"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " skipped it, as its numeric code.")]
    pub code: u32,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Governance-managed policy floors and ceilings for streams."
)]
#[contracttype]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct StreamPolicy {
    pub min_rate: i128,
    pub max_rate: i128,
    pub min_duration: u64,
    pub max_duration: u64,
    pub min_deposit: i128,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " An open dispute on a stream. Stored only while the dispute is live;"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " resolution/expiry deletes the entry."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Dispute {
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The stream recipient who raised it (always the stream's recipient)."
    )]
    pub raised_by: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Bond held by the contract for the duration of the dispute."
    )]
    pub bond: i128,
    pub started_at: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " First ledger timestamp at which the dispute can be expired."
    )]
    pub expires_at: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Oracle configuration stored in instance storage."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleConfig {
    #[cfg_attr(not(target_family = "wasm"), doc = " Authorized oracle publishers.")]
    pub publishers: Vec<Address>,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Minimum number of fresh publisher reports required for quorum."
    )]
    pub threshold: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Maximum staleness in seconds before a report is considered stale."
    )]
    pub max_stale_seconds: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " An individual report from an authorized publisher."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleReport {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The external reference timestamp."
    )]
    pub reported_time: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp when the report was recorded on-chain."
    )]
    pub ledger_time: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Result of resolving reference time for a stream."
)]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub struct ResolvedTime {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The resolved reference timestamp."
    )]
    pub timestamp: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Whether the timestamp came from oracle aggregation (`true`) or ledger fallback (`false`)."
    )]
    pub is_oracle: bool,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Typed predicate gating the release of a conditional stream."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ConditionPredicate {
    PriceBand(i128, i128),
    Boolean(bool),
    TimeWindow(u64, u64),
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Status of an oracle-attested release condition."
)]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ConditionStatus {
    Pending = 0,
    Met = 1,
    Expired = 2,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " A release condition gating whether accrued value is withdrawable."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamCondition {
    pub condition_id: u64,
    pub stream_id: u64,
    pub predicate: ConditionPredicate,
    pub publishers: Vec<Address>,
    pub threshold: u32,
    pub timeout: u64,
    pub status: ConditionStatus,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " An individual condition attestation from an authorized publisher."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConditionAttestation {
    pub publisher: Address,
    pub predicate: ConditionPredicate,
    pub ledger_time: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Accumulated reputation counters for one address."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Field order and names are the storage wire format for the *stored*"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " record; only append fields. What [`get_record`] returns is a merge: the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " stored record carries the dispute counters plus the completion"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " contributions archived by `sweep_stream`, and the completion counters"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " of streams that still exist are derived live and added in (see the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " module's Cost section). Counters are aggregates, never a history list."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReputationRecord {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Streams that ran to full settlement with this address as a party."
    )]
    pub completed_streams: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Completed streams this address funded that had been topped up at"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " least once before settling (sender-side refill reliability)."
    )]
    pub refilled_completions: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Disputes resolved in this address's favour."
    )]
    pub disputes_won: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Disputes resolved against this address."
    )]
    pub disputes_lost: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total value settled across this address's completed streams."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Informational (auditing/integrator display); never scored directly,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " so inflating stream sizes cannot inflate the score."
    )]
    pub settled_total: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp of the last scored outcome. Drives decay."
    )]
    pub last_activity: u64,
}

impl ReputationRecord {
    pub fn zero() -> Self {
        ReputationRecord {
            completed_streams: 0,
            refilled_completions: 0,
            disputes_won: 0,
            disputes_lost: 0,
            settled_total: 0,
            last_activity: 0,
        }
    }
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " What the integrator-facing read returns: the merged counters plus the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " score as of the current ledger time (raw and decayed)."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReputationView {
    pub record: ReputationRecord,
    #[cfg_attr(not(target_family = "wasm"), doc = " Score before inactivity decay.")]
    pub raw_score: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Score after inactivity decay at the current ledger timestamp. This"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " is the value access gates should use."
    )]
    pub score: u32,
}

#[cfg_attr(not(target_family = "wasm"), doc = " Per-token fee accounting.")]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Kept in persistent storage under [`DataKey::Treasury`], written only by"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " fee-affecting entrypoints, so it changes strictly in step with the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `FeeCharged` / `FeeWithdrawn` event streams."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Treasury {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total fees ever charged for this token (Σ `FeeCharged` events)."
    )]
    pub charged_total: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total fees ever withdrawn for this token (Σ `FeeWithdrawn` events)."
    )]
    pub withdrawn_total: i128,
}

impl Treasury {
    /// Fees currently held for this token: charged minus withdrawn. Checked;
    /// a consistent contract can never underflow here.
    pub fn collectible(&self) -> Result<i128, StreamError> {
        self.charged_total
            .checked_sub(self.withdrawn_total)
            .ok_or(StreamError::MathOverflow)
    }
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Result of one bounded verification scan over the stream-id space"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " (see [`crate::StreamingPayments::verify_treasury`])."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeScan {
    #[cfg_attr(not(target_family = "wasm"), doc = " Token whose fees were scanned.")]
    pub token: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " First stream id of the scan window."
    )]
    pub start_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Number of stream ids actually examined (window may be shorter than"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " requested near the end of the id space)."
    )]
    pub scanned_count: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Sum of per-stream stored fees within the window."
    )]
    pub fees_in_range: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Where the next scan window starts (scan is finished when"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " `done` is true).")]
    pub next_start: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " True when the window reached the end of the id space — paging from"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " id 1 until `done` visits every stream exactly once."
    )]
    pub done: bool,
}

/// Bond required to raise the next dispute (see dispute.rs).
pub const DISPUTE_BOND_BPS: u128 = 500;
/// Minimum dispute bond (see dispute.rs).
pub const MIN_DISPUTE_BOND: i128 = 1;
/// How long a dispute freezes the stream before it can expire: 7 days.
pub const DISPUTE_TIMEOUT_SECONDS: u64 = 7 * 24 * 60 * 60;

/// Bond required to raise the next dispute on a stream with `deposit` that
/// has already been disputed `prior_disputes` times.
///
/// `bond = max(MIN_DISPUTE_BOND, deposit * 5% * (prior + 1))`. Linear
/// escalation makes serial griefing progressively more expensive: round n
/// risks n-times the base bond. Pure and checked — returns
/// [`StreamError::MathOverflow`] instead of panicking when the product
/// leaves `u128` (unreachable for realistic deposits: it tolerates any
/// amount below `u128::MAX / (500 * rounds)`).
pub fn required_bond(deposit: i128, prior_disputes: u32) -> Result<i128, StreamError> {
    if deposit <= 0 {
        return Ok(MIN_DISPUTE_BOND);
    }
    let rounds = (prior_disputes as u128) + 1;
    let scaled = (deposit as u128)
        .checked_mul(DISPUTE_BOND_BPS)
        .and_then(|p| p.checked_mul(rounds))
        .ok_or(StreamError::MathOverflow)?;
    let bond = (scaled / 10_000).max(MIN_DISPUTE_BOND as u128);
    // `bond <= deposit * rounds * BPS / 10000 <= deposit * rounds`, and the
    // checked product above guarantees it fits `u128` — but it may exceed
    // `i128::MAX` for deposits near the top of `i128`; report as overflow.
    i128::try_from(bond).map_err(|_| StreamError::MathOverflow)
}

/// Bond split when a dispute expires without a verdict:
/// `(sender_share, recipient_share)`.
///
/// The sender is compensated for a week of frozen control even though no
/// bad-faith verdict was reached; refunding the full bond on expiry would
/// make serial disputes free for a patient griefer. Rounding favors the
/// sender (odd bonds pay the extra unit there), and the shares always sum
/// back to `bond`.
pub fn bond_shares(bond: i128) -> (i128, i128) {
    let recipient_share = bond / 2;
    (bond - recipient_share, recipient_share)
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Lifecycle state of a scheduled intent."
)]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum IntentStatus {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Authorized and (partially) executable; some occurrences remain."
    )]
    Pending,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Every occurrence has been materialized into a stream. Terminal."
    )]
    Executed,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Cancelled by the sender before the execution window opened. Terminal."
    )]
    Cancelled,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Passed `expires_at` with occurrences outstanding; escrow refunded."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " Terminal.")]
    Expired,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " A sender-authorized, keeper-executable intent to create one or more streams."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `deposit` and `fee_budget` are *per occurrence*: the sender escrows"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `(deposit + fee_budget) * occurrences_total` at scheduling time. Each"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " execution creates one stream and pays the keeper one `fee_budget`."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ScheduledIntent {
    pub id: u64,
    pub sender: Address,
    pub recipient: Address,
    pub token: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Deposit escrowed for *each* occurrence."
    )]
    pub deposit: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Scheduled start of the first occurrence."
    )]
    pub start_time: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Scheduled end of the first occurrence (`end_time > start_time`)."
    )]
    pub end_time: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Whether created streams may be cancelled by their recipient."
    )]
    pub cancelable: bool,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Seconds between occurrence starts; `0` for a one-shot intent."
    )]
    pub interval: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total occurrences this intent will ever create (`>= 1`)."
    )]
    pub occurrences_total: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Occurrences not yet materialized."
    )]
    pub occurrences_remaining: u32,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Keeper fee escrowed for *each* occurrence (`>= 0`)."
    )]
    pub fee_budget: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Earliest time the first occurrence may be executed."
    )]
    pub execute_after: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " After this time no occurrence may be executed."
    )]
    pub expires_at: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " SHA-256 commitment over every immutable scheduling parameter."
    )]
    pub params_hash: BytesN<32>,
    pub status: IntentStatus,
}

impl ScheduledIntent {
    /// Seconds in a single occurrence's window (`>= 1`).
    pub fn duration(&self) -> u64 {
        self.end_time - self.start_time
    }

    /// Number of occurrences already materialized.
    pub fn executed_count(&self) -> u32 {
        self.occurrences_total
            .saturating_sub(self.occurrences_remaining)
    }

    /// Half-open window `[start, end)` of occurrence `index` (0-based).
    ///
    /// Saturating arithmetic is used to avoid panics; the recurrence window is
    /// validated at scheduling time so saturation is unreachable for stored
    /// intents.
    pub fn occurrence_window(&self, index: u32) -> (u64, u64) {
        let shift = self.interval.saturating_mul(index as u64);
        (
            self.start_time.saturating_add(shift),
            self.end_time.saturating_add(shift),
        )
    }

    /// Earliest time occurrence `index` may be executed.
    pub fn occurrence_due(&self, index: u32) -> u64 {
        self.execute_after
            .saturating_add(self.interval.saturating_mul(index as u64))
    }

    /// Escrow still locked for the outstanding occurrences.
    pub fn remaining_escrow(&self) -> Result<i128, StreamError> {
        let per = self
            .deposit
            .checked_add(self.fee_budget)
            .ok_or(StreamError::MathOverflow)?;
        per.checked_mul(self.occurrences_remaining as i128)
            .ok_or(StreamError::MathOverflow)
    }
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " A sponsor's budget policy. The sponsor address is the map key, so it is not"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " repeated here.")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SponsorConfig {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The single token this sponsor will fund claims against. A claim whose"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " stream uses any other token is rejected: caps are per-token, otherwise a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " sponsor capping cheap tokens could be drained on expensive ones."
    )]
    pub token: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Maximum total payout the sponsor will absorb per `window_seconds`."
    )]
    pub per_period_limit: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Maximum payout to a single beneficiary per `window_seconds`."
    )]
    pub per_beneficiary_limit: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Budget period length in seconds. Spend counters reset when the ledger"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " timestamp crosses `period_start + window_seconds`."
    )]
    pub window_seconds: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " When false, all claims against this sponsor are rejected. Lets a sponsor"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " stop the bleeding without deleting (or losing) its budget state."
    )]
    pub active: bool,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Spend accumulated within one budget window. Reused for both the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " sponsor-global and the per-beneficiary counters."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PeriodSpend {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp at which the current window began."
    )]
    pub period_start: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Total payout absorbed in the current window."
    )]
    pub spend: i128,
}

impl PeriodSpend {
    /// Spend counted against the *current* window at `now`: an elapsed window
    /// has effectively zero spend (it rolls over before the next claim).
    pub fn effective(&self, window_seconds: u64, now: u64) -> i128 {
        if now.saturating_sub(self.period_start) < window_seconds {
            self.spend
        } else {
            0
        }
    }

    /// Records `amount` spent, rolling the window forward first if it elapsed.
    /// Returns [`StreamError::MathOverflow`] if `spend + amount` would overflow
    /// `i128` (defensive: caps are validated `> 0` and a passing cap check
    /// already keeps the sum well inside `i128`).
    pub fn spend_more(&mut self, amount: i128, now: u64, window: u64) -> Result<(), StreamError> {
        if now.saturating_sub(self.period_start) >= window {
            self.period_start = now;
            self.spend = 0;
        }
        self.spend = self
            .spend
            .checked_add(amount)
            .ok_or(StreamError::MathOverflow)?;
        Ok(())
    }
}

// --- Ownership / sender transfer (moved from core stream.rs, issue #441) ---
/// storage TTL, so the semantics are identical on every network.
pub const OWNERSHIP_PROPOSAL_TTL_SECONDS: u64 = 7 * 24 * 60 * 60;

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " The role being handed over by a two-step ownership transfer."
)]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum OwnershipRole {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The payer: may top up and cancel, and receives cancellation refunds."
    )]
    Sender,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The claimant: may withdraw accrued funds."
    )]
    Recipient,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " A pending two-step ownership proposal for one stream."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Proposals live under their own storage key ([`DataKey::PendingOwnership`])"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " rather than inside [`Stream`], so accepting or cancelling one leaves the"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " stream's accounting fields untouched and the dedicated key can be given its"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " own TTL treatment.")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingOwnership {
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The current role holder that created the proposal (and the only address"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " allowed to cancel it).")]
    pub proposed_by: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The address that must accept the role before it takes effect."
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
    doc = " nonce) cannot be executed by accident."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingSenderTransfer {
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The sender at the time the proposal was made, and the address whose"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " authorization is required to propose it."
    )]
    pub sender_from: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The address that will hold the sender role once the recipient consents."
    )]
    pub new_sender: Address,
    pub nonce: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp at or after which the proposal is stale."
    )]
    pub expires_at: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Whether consenting also moves the refund claim for the existing deposit"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (see [`SenderTransferRecord::refund_rights_transferred`]). Fixed at"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " proposal time so the recipient consents to exactly one meaning."
    )]
    pub transfer_refund_rights: bool,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " One executed sender transfer, appended to [`SenderHistory::transfers`]."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SenderTransferRecord {
    pub sender_from: Address,
    pub sender_to: Address,
    pub nonce: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp at which the recipient's consent executed the transfer."
    )]
    pub at: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " True when the amendment explicitly moved the refund claim for the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " existing deposit to `sender_to`. False means the deposit keeps accruing"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " to the original sender's claim even though the role moved — refund"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " rights are only ever moved on purpose, never implied by a role change."
    )]
    pub refund_rights_transferred: bool,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Append-only ledger of who held the sender role for one stream."
)]
#[cfg_attr(not(target_family = "wasm"), doc = "")]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " `sender_at_creation` is the first entry of the record kept for a stream, and"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " the log is never rewritten: consenting to a transfer appends exactly one"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " [`SenderTransferRecord`]. That is what lets an auditor answer \"who funded"
)]
#[cfg_attr(
    not(target_family = "wasm"),
    doc = " this deposit?\" after several hops, which the mutable `Stream::sender` field"
)]
#[cfg_attr(not(target_family = "wasm"), doc = " alone cannot.")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SenderHistory {
    pub stream_id: u64,
    pub sender_at_creation: Address,
    pub transfers: Vec<SenderTransferRecord>,
}

// --- Rate renegotiation (moved from core stream.rs, issue #441) ---
/// Minimum number of stream entries permitted in a batch.
pub const MIN_BATCH: u32 = 1;

/// Maximum number of stream entries permitted in a batch.
///
/// Bounded to 25 because each stream creation emits a `StreamCreated` event
/// and a token `transfer` event (~600 bytes combined). At 25 streams, event
/// size is ~15.5 KB, safely within Soroban's network limit of 16,384 bytes (16 KB),
/// and consumes ~16.2M CPU instructions (~16% of the 100M transaction budget).
pub const MAX_BATCH: u32 = 25;

/// Maximum number of stream ids a single `withdraw_many` call may carry.
///
/// Tighter than [`MAX_BATCH`] (creation) because each claim entry costs more
/// than a creation entry: it reads a stream record, extends its TTL, resolves
/// oracle time for streams that use an oracle, rewrites the record, emits both
/// a per-stream `Withdrawn` event and a `transfer`, and pays out. 20 is sized so
/// the measured worst case — 20 fully accrued claims plus the summary event —
/// runs at 6.27M CPU against Soroban's 100M-instruction transaction ceiling,
/// leaving room for the caller's own footprint and rent; see
/// `test.rs::withdraw_many_footprint_harness` and `docs/FOOTPRINT.md` §4.1.
pub const MAX_WITHDRAW_BATCH: u32 = 20;

/// Maximum supported stream duration: 100 years, including leap days
/// (36,525 days). Bounds worst-case rate multiplications and rejects
/// nonsensical windows early.
pub const MAX_DURATION_SECONDS: u64 = 3_155_760_000;

/// Maximum number of rate segments one stream may carry.
///
/// Every renegotiation replaces the tail of the schedule with one new window,
/// so a stream accumulates at most one segment per accepted change. The cap
/// bounds the size of the stored schedule (and therefore the footprint of every
/// accrual read, which walks it): 32 segments is under 2 KB of entries, well
/// inside Soroban's per-entry limits, and far more rate changes than a
/// human-scale payroll stream will ever hold.
pub const MAX_RATE_SEGMENTS: u32 = 32;

/// Lifetime of a pending ownership proposal, in seconds (7 days).
///
/// A proposal that is not accepted within this window becomes stale: it can no
/// longer be accepted (the target must ask the current role holder to propose
/// again), but the current holder can still cancel it explicitly or replace it
/// with a fresh proposal. Expiry is enforced against the ledger timestamp, not
/// storage TTL.
///
/// Lifetime of a pending rate-change proposal, in seconds (7 days).
///
/// Same window and same semantics as [`OWNERSHIP_PROPOSAL_TTL_SECONDS`], and
/// deliberately a separate constant: the two are independent knobs, and a
/// negotiation that must be re-priced (a rate is only fair at the moment it is
/// accepted) can need a different horizon from a name change. Expiry is
/// enforced against the ledger timestamp, not storage TTL.
pub const RATE_PROPOSAL_TTL_SECONDS: u64 = 7 * 24 * 60 * 60;

#[cfg_attr(not(target_family = "wasm"), doc = " stream's accounting fields.")]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingRateChange {
    pub stream_id: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The stream party that created the proposal (and the only address allowed"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " to cancel it).")]
    pub proposed_by: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The other party: the address whose acceptance makes the change effective."
    )]
    pub counterparty: Address,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The proposed rate, in whole token units per second, for the window that"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " starts when the proposal is accepted."
    )]
    pub amount_per_second: i128,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp at or after which the proposal is stale. What the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " proposal commits to is the *rate*; the funds movement it implies is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " computed from the schedule at the moment it is accepted."
    )]
    pub expires_at: u64,
}

/// Result of applying an accepted rate change (returned by the core setter
/// so the admin contract can emit `RateChangeAccepted`).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateChangeResult {
    /// Accrued at the change boundary under the old schedule.
    pub owed: i128,
    /// `amount_per_second * (end_time - boundary)` under the new rate.
    pub reserved: i128,
    /// `reserved - (deposit - owed)`; positive = sender tops up, negative =
    /// sender is refunded.
    pub adjustment: i128,
    /// The stream's new deposit (`owed + reserved`).
    pub deposit: i128,
    /// The ledger timestamp the new rate takes effect from.
    pub effective_from: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Queued policy change for an asset awaiting timelock expiry."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedAssetChange {
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Desired allowlist state (true = allowed, false = removed)."
    )]
    pub allowed: bool,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Timestamp when the change was queued."
    )]
    pub queued_at: u64,
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Ledger timestamp at or after which the change can be executed."
    )]
    pub executable_after: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Default lifetime of a stream rate swap proposal in seconds (7 days)."
)]
pub const SWAP_PROPOSAL_TTL_SECONDS: u64 = 7 * 24 * 60 * 60;

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Lifecycle state of a two-party stream rate swap."
)]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum SwapStatus {
    Proposed = 0,
    Active = 1,
    Unwound = 2,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Two-party stream rate swap linking two sibling streams of the same token."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamSwap {
    pub id: u64,
    pub leg_a_id: u64,
    pub leg_b_id: u64,
    pub token: Address,
    pub proposed_by: Address,
    pub counterparty: Address,
    pub status: SwapStatus,
    pub proposed_at: u64,
    pub expires_at: u64,
    pub executed_at: u64,
    pub last_settled_at: u64,
    pub last_streamed_a: i128,
    pub last_streamed_b: i128,
    pub last_withdrawn_a: i128,
    pub last_withdrawn_b: i128,
    pub netted_a: i128,
    pub netted_b: i128,
    pub total_net_to_b: i128,
    pub total_net_to_a: i128,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Basis-points denominator (100% = 10_000 bps) for vesting schedule weights."
)]
pub const VESTING_BPS_DENOMINATOR: u32 = 10_000;

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Vesting schedule preset kind (issue #790)."
)]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum VestingKind {
    CliffLinear = 0,
    Graded = 1,
    SteppedTranche = 2,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Validated vesting schedule descriptor stored in stream-admin."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VestingScheduleDescriptor {
    pub kind: VestingKind,
    pub cliff_seconds: u64,
    pub step_count: u32,
    pub interval_seconds: u64,
    pub cliff_weight_bps: u32,
    pub tranche_weights: Vec<u32>,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Versioned vesting stream template preset stored in stream-admin."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VestingTemplate {
    pub id: u32,
    pub version: u32,
    pub token: Address,
    pub duration: u64,
    pub cancelable: bool,
    pub min_deposit: i128,
    pub max_deposit: i128,
    pub schedule: VestingScheduleDescriptor,
    pub created_at: u64,
}

// --- Batch creation, stream templates, integrator hooks -------------------
//
// These shapes cross the core <-> admin boundary now that `create_streams`,
// `create_streams_batch`, the template surface, and the hook registration
// surface live in the admin contract (core Wasm-size budget): the admin
// contract takes them as entrypoint arguments and passes the hook shapes
// back into the core's admin-gated hook setters. Field order and variant
// discriminants are the wire format and are unchanged from their original
// definitions in the core crate.

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Parameters for one stream in a `create_streams` call (admin contract)."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamInput {
    pub recipient: Address,
    pub token: Address,
    pub deposit_amount: i128,
    pub start_time: u64,
    pub end_time: u64,
    pub cancelable: bool,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Parameters for creating a single stream within a batch creation call."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchEntry {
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
    doc = " Immutable, versioned stream template preset."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamTemplate {
    pub id: u32,
    pub version: u32,
    pub token: Address,
    pub duration: u64,
    pub cancelable: bool,
    pub use_oracle: bool,
    pub min_deposit: i128,
    pub max_deposit: i128,
    pub created_at: u64,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Lineage linking an instantiated stream to its template preset."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TemplateLineage {
    pub template_id: u32,
    pub version: u32,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Lifecycle transition event classes supported for callbacks."
)]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum HookEventClass {
    Withdraw = 1,
    Cancel = 2,
    Complete = 3,
}

impl HookEventClass {
    /// The storage-key / event symbol for this class (`on_withdraw`, …).
    pub fn as_symbol(self, env: &soroban_sdk::Env) -> soroban_sdk::Symbol {
        match self {
            HookEventClass::Withdraw => soroban_sdk::Symbol::new(env, "on_withdraw"),
            HookEventClass::Cancel => soroban_sdk::Symbol::new(env, "on_cancel"),
            HookEventClass::Complete => soroban_sdk::Symbol::new(env, "on_complete"),
        }
    }
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Failure policy for a callback invocation."
)]
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum HookFailurePolicy {
    EmitAndContinue = 0,
    Revert = 1,
}

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Registered callback hook definition."
)]
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StreamHook {
    pub callback_contract: Address,
    pub selector: soroban_sdk::Symbol,
    pub failure_policy: HookFailurePolicy,
    pub registered_by: Address,
}
