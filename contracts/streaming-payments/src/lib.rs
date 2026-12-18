#![no_std]

//! StreamPay: continuous, linear streaming payments for Stellar (Soroban).
//!
//! Lock a deposit and let it accrue to a recipient per second between
//! `start_time` and `end_time` — for payroll, DAO contributor pay,
//! subscriptions, or vesting. The recipient withdraws accrued funds at any
//! time; the sender can top up or cancel with a fair pro-rata refund.
//!
//! # Entry points
//!
//! This is the CORE contract of the split (see `docs/SPLIT_DESIGN.md`):
//! the hot stream lifecycle and the funds. Governance, policy, sponsor,
//! scheduling, disputes, ownership/rate renegotiation, lineage, and batch
//! withdrawals live in the `stream-admin` contract, which dispatches
//! privileged actions here through `admin_apply` after the one-time
//! `set_admin_contract` wiring. `withdraw_all` was removed in the split;
//! claim-all is `recipient_streams` paging plus chunked `withdraw_many`
//! (admin).
//!
//! - [`StreamingPayments::create_stream`] — open a stream and pull the deposit
//! - [`StreamingPayments::create_streams`] — atomically create a batch of streams
//! - [`StreamingPayments::withdraw`] — recipient claims accrued funds
//! - [`StreamingPayments::withdraw_max`] — recipient claims *all* accrued
//!   funds in one atomic call
//! - [`StreamingPayments::cancel_stream`] — sender (or recipient, if the
//!   stream is `cancelable`) closes the stream with a pro-rata split
//! - [`StreamingPayments::top_up`] — add funds to a running stream
//! - [`StreamingPayments::create_stream_with_refund`] /
//!   [`StreamingPayments::set_refund_target`] — route the refund of the
//!   unstreamed remainder to an address other than the sender
//! - [`StreamingPayments::get_stream`] / [`StreamingPayments::available`] —
//!   read-only views
//! - [`StreamingPayments::get_dispute`] — dispute read-only view
//! - [`StreamingPayments::recipient_streams`] /
//!   [`StreamingPayments::sender_streams`] — paginated on-chain discovery
//!   indexes per address
//! - [`StreamingPayments::treasury_status`] /
//!   [`StreamingPayments::stream_fee`] / [`StreamingPayments::verify_treasury`] —
//!   open verification reads for the protocol-fee ledger (see `treasury.rs`)
//! - [`StreamingPayments::get_reputation`] /
//!   [`StreamingPayments::reputation_score`] — read-only views of the
//!   non-transferable, wash-resistant stream credit reputation score
//!   (see `reputation.rs`)
//!
//! # Invariants
//!
//! - `0 <= withdrawn <= streamed <= deposit` for every stored stream.
//! - The contract's token balance always covers `sum(deposit - withdrawn)`
//!   over live (non-cancelled) streams, plus all outstanding dispute bonds,
//!   plus `charged_total - withdrawn_total` over all token treasuries (funds
//!   are only ever moved by these entry points; a cancelled stream holds
//!   nothing once its split was paid).
//! - All state changes happen *before* token transfers (checks-effects-
//!   interactions), so reentrant token callbacks cannot over-withdraw.
//! - Every token call goes through the SDK's fallible (`try_`) client and a
//!   failure is re-raised as a distinct `StreamError` transfer-failure code
//!   (18–22). Token contract errors share the `Error(Contract, #N)` namespace
//!   with this contract's codes, so propagating them raw would let a token's
//!   own code masquerade as a StreamPay code in clients. Because the failure
//!   is still returned as `Err`, the whole invocation — including any effects
//!   written before the transfer — rolls back atomically.
//! - `treasury.charged_total == sum of FeeCharged events == sum of stored
//!   per-stream fees`, provable from public reads (see `treasury.rs`).
//! - A dispute freezes cancel/top-up only: accrual keeps running and the
//!   recipient can always withdraw accrued funds, dispute or not.

#[cfg(test)]
extern crate std;

#[cfg(test)]
mod cei_trace;
mod client_parity_test;
#[cfg(test)]
mod clock_skew_test;
#[cfg(test)]
mod differential_harness;
#[cfg(test)]
mod differential_test;

#[cfg(test)]
mod atomic_nft_test;
mod dispute;
mod dust;
#[cfg(test)]
mod dust_test;
#[cfg(test)]
mod event_registry;
mod events;
// Governance tests moved to the  crate (issue #441);
//  and  live there now.
pub mod hooks;
#[cfg(test)]
mod hostile_token_fuzz_test;
mod lineage;
mod migration;
mod nft_link;
pub mod oracle;
mod policy;
pub mod receivables;
#[cfg(test)]
mod receivables_conditions_templates_hooks_test;
pub mod reputation;
#[cfg(test)]
mod reputation_test;
#[cfg(test)]
mod storage_golden;
mod stream;
pub mod surface;
pub mod swaps;
#[cfg(test)]
mod swaps_test;
pub mod templates;
#[cfg(test)]
mod test;
#[cfg(any(test, feature = "testutils"))]
pub mod test_client;
mod treasury;
pub mod verification;

pub use hooks::{HookEventClass, HookFailurePolicy, StreamHook};
pub use lineage::StreamLineage;
pub use oracle::{ConditionAttestation, ConditionPredicate, ConditionStatus, StreamCondition};
pub use receivables::{Advance, ReceivablesConfig};
pub use templates::{StreamTemplate, TemplateLineage};

use soroban_sdk::{
    contract, contractimpl, contracttype, token::TokenClient, Address, BytesN, ConversionError,
    Env, Error as SorobanError, InvokeError, MuxedAddress, Symbol, Vec,
};

use surface::Branch;

pub use dispute::{
    bond_shares, required_bond, Dispute, DISPUTE_BOND_BPS, DISPUTE_TIMEOUT_SECONDS,
    MIN_DISPUTE_BOND,
};
pub use dust::{MIN_CLAIM_AMOUNT, MIN_STREAM_DEPOSIT, SWEEP_GRACE_SECONDS};
pub use events::{
    AdvanceDrawn, AdvanceLiquidated, AdvanceRepaid, ContractFrozenStateChanged, ContractUpgraded,
    FeeCharged, FeeWithdrawn, HookFailed, HookInvoked, HookRegistered, MigrationExported,
    MigrationFinalized, MigrationImported, OracleConfigUpdated, OracleStaleFallback,
    OracleTimeReported, ReputationUpdated, StorageMigrated, StreamCancelled, StreamCreated,
    StreamNftLinkFailed, StreamNftMinted, StreamPaused, StreamPolicySet, StreamRecordMigrated,
    StreamRefundTargetChanged, StreamResumed, StreamSwept, StreamToppedUp, StreamsCreated,
    TemplateApproved, TemplateInstantiated, UpgradeCancelled, UpgradeProposed, Withdrawn,
};
pub use migration::{
    ExportPhase, ExportSession, ImportPhase, ImportSession, MigrationGlobals, MigrationProof,
    MigrationRecord, MigrationSourceApi, MAX_MIGRATION_PAGE_RECORDS,
};
pub use oracle::{OracleConfig, OracleReport, ResolvedTime, DEFAULT_MAX_STALE_SECONDS};
pub use policy::{validate_rate_args, validate_stream_args, validate_top_up_args, StreamPolicy};
pub use reputation::{ReputationRecord, ReputationView};
use streampay_types::AdminAction;
pub use streampay_types::StreamError;
pub use streampay_types::{IntentStatus, RateChangeResult, ScheduledIntent};
pub use streampay_types::{LineageChild, LineageInput};
pub use streampay_types::{PeriodSpend, SponsorConfig};
// `streamed_at` is re-exported for the fuzz target and downstream rate
// calculators: it is a pure function requiring no `Env`.
pub use stream::{
    streamed_amount_at_segments, streamed_at, AssetTransfer, BatchEntry, ClaimFailure,
    MigrationStatus, OwnershipRole, PageBounds, PendingOwnership, PendingRateChange,
    PendingSenderTransfer, PendingUpgrade, RateSegment, SenderHistory, SenderTransferRecord,
    Stream, StreamStatus, StreamVersionReport, VersionedStream, WithdrawAllResult, WithdrawEntry,
    WithdrawOutcome, CURRENT_STREAM_RECORD_VERSION, INITIAL_SCHEMA_VERSION, MAX_BATCH,
    MAX_DURATION_SECONDS, MAX_MIGRATION_BATCH_SIZE, MAX_PAGE_SIZE, MAX_RATE_SEGMENTS,
    MAX_WITHDRAW_BATCH, MIN_BATCH, MIN_UPGRADE_DELAY_SECONDS, OWNERSHIP_PROPOSAL_TTL_SECONDS,
    RATE_PROPOSAL_TTL_SECONDS, STREAM_RECORD_VERSION_V1, STREAM_RECORD_VERSION_V2,
    TARGET_SCHEMA_VERSION,
};
pub use treasury::{fee_amount, FeeScan, Treasury, TreasuryStatus, BPS_DENOMINATOR, MAX_FEE_BPS};

#[cfg_attr(
    not(target_family = "wasm"),
    doc = " Parameters for one stream in a [`StreamingPayments::create_streams`] call."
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
    doc = " The StreamPay streaming-payments contract."
)]
#[contract]
pub struct StreamingPayments;

/// Outcome of an SDK fallible (`try_`) call on a token contract: an outer
/// `Err` is a failed invocation (token contract error or host failure), an
/// inner `Err` a return-value conversion failure (a non-SEP-41 return type).
type TokenCall<T> = Result<Result<T, ConversionError>, Result<SorobanError, InvokeError>>;

/// Unwraps a token call, mapping **every** failure mode to `on_failure`.
///
/// A token's own error code must never escape this contract: contract error
/// numbers are per-contract and clients see them as `Error(Contract, #N)`, so
/// a token's `#5` would otherwise be indistinguishable from
/// [`StreamError::StreamNotActive`] (#5). Callers must always propagate the
/// mapped error with `?`: returning `Err` aborts the top-level invocation, so
/// effects already written in this call roll back together with the failed
/// (and therefore fully rolled-back) token transfer — no partial state and no
/// partial event log can survive a failed transfer.
fn token_result<T>(res: TokenCall<T>, on_failure: Branch) -> Result<T, StreamError> {
    match res {
        Ok(Ok(value)) => Ok(value),
        // Conversion failures mean the callee did not return a SEP-41 shaped
        // value; treat a non-compliant token exactly like a failed transfer.
        // Both failure modes are reported through the branch registry, so the
        // error-surface matrix sees the exact `(entrypoint, condition)` that
        // refused the call.
        Ok(Err(_)) | Err(_) => Err(surface::reject(on_failure)),
    }
}

/// Pulls `amount` of `token` from `payer` into this contract via
/// `transfer_from`, mapping a token-side failure (insufficient balance or
/// allowance, a non-transferable asset, a non-token contract) to the code
/// `on_failure` declares.
fn pull(
    env: &Env,
    token: &Address,
    payer: &Address,
    amount: i128,
    on_failure: Branch,
) -> Result<(), StreamError> {
    #[cfg(test)]
    cei_trace::record("transfer_from token");
    let current_contract = env.current_contract_address();
    let res = TokenClient::new(env, token).try_transfer_from(
        &current_contract,
        payer,
        &current_contract,
        &amount,
    );
    token_result(res, on_failure)
}

/// Sends `amount` of `token` held by `from` to `recipient` via
/// `transfer`, mapping a token-side failure to the code `on_failure` declares.
fn push_from(
    env: &Env,
    token: &Address,
    from: &Address,
    recipient: &MuxedAddress,
    amount: i128,
    on_failure: Branch,
) -> Result<(), StreamError> {
    #[cfg(test)]
    cei_trace::record(match on_failure {
        Branch::RecipientPayoutFailed => "transfer recipient payout",
        Branch::SenderRefundFailed => "transfer sender refund",
        Branch::TreasuryPayoutFailed => "transfer treasury payout",
        Branch::RateRefundFailed => "transfer rate refund",
        _ => "transfer token",
    });
    let res = TokenClient::new(env, token).try_transfer(from, recipient, &amount);
    token_result(res, on_failure)
}

/// Sends `amount` of `token` held by this contract to `recipient` via
/// `transfer`, mapping a token-side failure to the code `on_failure` declares.
fn push(
    env: &Env,
    token: &Address,
    recipient: &MuxedAddress,
    amount: i128,
    on_failure: Branch,
) -> Result<(), StreamError> {
    push_from(
        env,
        token,
        &env.current_contract_address(),
        recipient,
        amount,
        on_failure,
    )
}

#[contractimpl]
impl StreamingPayments {
    /// Shared body of `pause_stream` / `resume_stream` (one copy in the Wasm).
    fn set_paused(
        env: &Env,
        caller: Address,
        stream_id: u64,
        pause: bool,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(env)?;
        caller.require_auth();
        let mut s = stream::get_stream(env, stream_id)?;
        if s.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        if caller != s.sender {
            return Err(surface::reject(Branch::PauseNotAuthorized));
        }
        let paused_at = stream::get_paused_at(env, stream_id);
        let now = oracle::resolve_stream_time(env, stream_id, s.uses_oracle()).timestamp;
        if pause {
            if paused_at.is_some() {
                return Err(surface::reject(Branch::PauseAlreadyPaused));
            }
            stream::set_paused_at(env, stream_id, Some(now));
            #[cfg(test)]
            cei_trace::record("event StreamPaused");
            StreamPaused {
                stream_id,
                paused_at: now,
            }
            .publish(env);
            return Ok(());
        }
        let Some(paused_at) = paused_at else {
            return Err(surface::reject(Branch::ResumeNotPaused));
        };
        // Shift the window by the time spent paused *inside* it: a pause taken
        // before `start_time` only shifts by however far `now` is past it, and
        // one taken at or after `end_time` changes nothing about accrual.
        let shift = if paused_at >= s.end_time {
            0
        } else {
            now.saturating_sub(paused_at.max(s.start_time))
        };
        if shift > 0 {
            s.start_time = s.start_time.saturating_add(shift);
            s.end_time = s.end_time.saturating_add(shift);
            let mut segments = stream::get_rate_segments(env, stream_id);
            for i in 0..segments.len() {
                let mut seg = segments.get_unchecked(i);
                seg.start_time = seg.start_time.saturating_add(shift);
                seg.end_time = seg.end_time.saturating_add(shift);
                segments.set(i, seg);
            }
            if !segments.is_empty() {
                stream::put_rate_segments(env, stream_id, &segments);
            }
            stream::put_stream(env, &s);
        }
        stream::set_paused_at(env, stream_id, None);
        #[cfg(test)]
        cei_trace::record("event StreamResumed");
        StreamResumed {
            stream_id,
            new_end_time: s.end_time,
        }
        .publish(env);
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Internal helper: verifies that mutating entrypoints are not called"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " while the contract is frozen for maintenance or upgrade."
    )]
    fn require_not_frozen(env: &Env) -> Result<(), StreamError> {
        if stream::is_frozen(env) {
            return Err(surface::reject(Branch::ContractFrozen));
        }
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Deploy-time constructor: binds the treasury governor."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Binding governance in the deployment transaction (rather than via a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " later `initialize` call) removes the front-running window where an"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " attacker could claim an uninitialized treasury. The fee rate starts"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " at 0 and is configured afterwards via"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamingPayments::set_fee_bps`]."
    )]
    pub fn __constructor(env: Env, governor: Address) {
        env.storage()
            .instance()
            .set(&stream::DataKey::Governor, &governor);
        env.storage()
            .instance()
            .extend_ttl(stream::TTL_THRESHOLD_LEDGERS, stream::TTL_EXTEND_LEDGERS);
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Creates a linear payment stream and pulls `deposit_amount` of `token`"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " from `sender` into this contract."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The sender must first approve this contract as a spender on `token`"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (`token.approve(sender, streaming_contract, deposit_amount, ...)`)."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " When a protocol fee is configured, the approval (and the pull) cover"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `deposit_amount + fee`, where `fee = deposit_amount * fee_bps / 10_000`"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " is charged once, here at the deposit boundary — never during"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " accrual or payout. At `fee_bps == 0` the call is identical to the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " fee-less contract: same pull, same events, same state."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * `start_time` must not be in the past (UIs pass the current time to"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "   start streaming immediately).")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * `end_time` must be strictly after `start_time` (zero-duration streams"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   are rejected) and at most `MAX_DURATION_SECONDS` long."
    )]
    #[allow(clippy::too_many_arguments)] // 8-arg surface is the intended client API
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * `cancelable` controls whether the recipient may also call"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   `cancel_stream` to reclaim their accrued balance."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Returns the new stream id (monotonically increasing, starting at 1)."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The deposit pull is mapped to [`StreamError::DepositTransferFailed`]"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (missing balance/allowance, or an asset that refuses the transfer);"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " nothing is persisted when it fails, so no stream id is consumed."
    )]
    pub fn create_stream(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
    ) -> Result<u64, StreamError> {
        Self::create_stream_with_oracle(
            env,
            sender,
            recipient,
            token,
            deposit_amount,
            start_time,
            end_time,
            cancelable,
            false,
        )
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Creates a payment stream with optional oracle reference time source."
    )]
    #[allow(clippy::too_many_arguments)]
    pub fn create_stream_with_oracle(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        use_oracle: bool,
    ) -> Result<u64, StreamError> {
        Self::require_not_frozen(&env)?;
        sender.require_auth();

        let now = env.ledger().timestamp();
        Self::validate_stream_creation(now, deposit_amount, start_time, end_time)?;

        // Policy check: if the policy module is active, the asset must be on
        // the allowlist. Uninitialized policy permits all assets (opt-in).
        policy::check_asset_allowed(&env, &token)?;

        let stream_policy = policy::get_stream_policy(&env, Some(token.clone()));
        let duration = end_time - start_time;
        policy::validate_stream_args(stream_policy.as_ref(), deposit_amount, duration)?;

        // Protocol fee, computed at the deposit boundary only. The accrual
        // math (`deposit`, `streamed_at`, cancel splits) never sees it.
        let fee_bps = treasury::current_fee_bps(&env);
        let fee = treasury::fee_amount(deposit_amount, fee_bps)?;
        let pull_amount = deposit_amount
            .checked_add(fee)
            .ok_or(StreamError::MathOverflow)?;

        // Interaction: pull the deposit (plus fee, when configured) from
        // the sender. A token-side failure maps to a distinct code; returning
        // `Err` aborts before anything is persisted (no id consumed, no fee
        // recorded, no event emitted).
        pull(
            &env,
            &token,
            &sender,
            pull_amount,
            Branch::CreateDepositTransferFailed,
        )?;

        // Effects: persist the stream and announce it (shared leg with the
        // batch and scheduled paths below).
        Self::persist_new_stream(
            &env,
            sender,
            recipient,
            token,
            deposit_amount,
            start_time,
            end_time,
            cancelable,
            use_oracle,
            fee,
            fee_bps,
        )
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Creates a stream and mints its linked stream NFT atomically in one"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " transaction (issue #575): either both exist when the call returns, or"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " neither does. The stream leg is the shared `create_stream_with_oracle`"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " path, so validation, the deposit pull, the protocol fee and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `StreamCreated` are identical to `create_stream`; every stream effect"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " completes before the single external interaction, the companion NFT's"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `mint_linked` call (checks-effects-interactions). The NFT must already"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " be initialized and bound to the id this call will allocate (the next"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " stream id): the binding is re-read and checked before minting, and the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " companion re-verifies it on its side, making the link bidirectional."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " If the mint fails for any reason (callee error, panic, trap, binding"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " mismatch) the call emits `StreamNftLinkFailed` for trace diagnostics"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " and aborts with a mapped `StreamError`: the abort rolls the whole"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " transaction back, so no stream record, no deposit and no NFT can be"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " orphaned, and token conservation holds exactly as for `create_stream`."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " A reentrant `create_stream_with_nft` attempted while the mint is in"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " flight (a hostile NFT calling back) is refused with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `AtomicMintReentrancyBlocked`, failing the mint and the pair with it."
    )]
    #[allow(clippy::too_many_arguments)]
    pub fn create_stream_with_nft(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        nft_contract: Address,
    ) -> Result<u64, StreamError> {
        // Guard first: a reentrant atomic creation sees the lock before it
        // can produce any effect of its own.
        if nft_link::atomic_mint_in_flight(&env) {
            return Err(surface::reject(Branch::CreateWithNftReentrancyBlocked));
        }

        // Effects: the full stream-creation leg (checks, deposit pull,
        // persistence, indexes, fee, `StreamCreated`) completes before the
        // external mint interaction below.
        let id = Self::create_stream_with_oracle(
            env.clone(),
            sender,
            recipient.clone(),
            token,
            deposit_amount,
            start_time,
            end_time,
            cancelable,
            false,
        )?;

        nft_link::set_atomic_mint_lock(&env, true);

        // Bidirectional binding check: the companion must be bound to the
        // stream just created, otherwise the pair cannot be linked.
        let bound = nft_link::nft_bound_stream_id(&env, &nft_contract);
        if bound != Some(id) {
            nft_link::set_atomic_mint_lock(&env, false);
            StreamNftLinkFailed {
                stream_id: id,
                nft_contract: nft_contract.clone(),
                recipient: recipient.clone(),
                error_code: StreamError::NftLinkMismatch as u32,
            }
            .publish(&env);
            return Err(surface::reject(Branch::CreateWithNftLinkMismatch));
        }

        // Interaction: the one external call, made with every effect in
        // place and the reentrancy lock held.
        let minted = nft_link::try_mint_linked(&env, &nft_contract, &recipient, id);
        nft_link::set_atomic_mint_lock(&env, false);
        if !minted {
            StreamNftLinkFailed {
                stream_id: id,
                nft_contract: nft_contract.clone(),
                recipient,
                error_code: StreamError::NftMintFailed as u32,
            }
            .publish(&env);
            return Err(surface::reject(Branch::CreateWithNftMintFailed));
        }

        // Link effect, written only after the mint succeeded, then announced.
        nft_link::put_nft_link(&env, id, &nft_contract);
        StreamNftMinted {
            stream_id: id,
            nft_contract,
            recipient,
        }
        .publish(&env);
        Ok(id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Returns the stream-NFT contract linked to `stream_id` at atomic"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " creation, or `None` when the stream was created without a linked NFT."
    )]
    pub fn stream_nft_link(env: Env, stream_id: u64) -> Option<Address> {
        nft_link::get_nft_link(&env, stream_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Creates a stream whose unstreamed remainder is refundable to `refund_to`"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " rather than to the sender.")]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The refund claim normally travels with the sender role; pinning it at"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " creation is how a payer routes a cancellation back to the account that"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " actually funded the deposit — a treasury behind the signing key, a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " corporate payer whose payroll wallet is ephemeral, or a parent grant that"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " must reclaim what its beneficiary's stream never spent. Accrual, the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " recipient's claims and `cancel_stream`'s authorization are untouched: only"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the destination of the *remainder* changes, so"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `0 <= withdrawn <= streamed <= deposit` and the conservation invariant are"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " identical to [`StreamingPayments::create_stream`]."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `refund_to` must differ from `sender` — that is already where the claim"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " sits, and refusing the no-op keeps the event log to real routing changes."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The address is *not* required to exist, hold a balance, or be able to"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " receive: routing to an address that cannot accept the transfer surfaces"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " later as [`StreamError::SenderRefundFailed`] on the cancellation, so this"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " is the sender's own risk to take, and the reason the choice is announced"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " by `StreamRefundTargetChanged` rather than stored silently."
    )]
    #[allow(clippy::too_many_arguments)]
    pub fn create_stream_with_refund(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        refund_to: Address,
    ) -> Result<u64, StreamError> {
        Self::require_not_frozen(&env)?;
        if refund_to == sender {
            return Err(surface::reject(Branch::RefundTargetUnchanged));
        }

        // The deposit, the escrow and every creation check are the plain
        // creation path; nothing about routing changes them.
        let id = Self::create_stream_with_oracle(
            env.clone(),
            sender.clone(),
            recipient,
            token,
            deposit_amount,
            start_time,
            end_time,
            cancelable,
            false,
        )?;

        // Effects, then the event — same CEI shape as the amendment path. No
        // token moves here: the deposit is already escrowed in the contract.
        stream::put_refund_target(&env, id, &refund_to);

        #[cfg(test)]
        cei_trace::record("event StreamRefundTargetChanged");
        StreamRefundTargetChanged {
            stream_id: id,
            previous_target: sender,
            new_target: refund_to,
            at_creation: true,
        }
        .publish(&env);

        Ok(id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Re-routes the refund of a stream's unstreamed remainder to `refund_to`."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Only the current sender may call this, and only while the stream is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `Active`: the claim is the counterpart of the money that funded the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " stream, so nobody else gets to redirect it, and once the stream is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " cancelled or depleted there is no remainder left to route."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Routing to the sender's own address is the way to *undo* a previous"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " routing (or to make a routed claim follow the role again), and is a real"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " change whenever the pinned target differs from the current sender — see"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamingPayments::refund_target`]."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The claim is deliberately *not* re-derived from the role on every hop: a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " consented sender transfer keeps whatever routing was in force, which is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " why [`StreamingPayments::propose_sender_transfer`] carries an explicit"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `transfer_refund_rights` flag instead of implying one here. A top-up by a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " later sender therefore enlarges the pot that the *pinned* target reclaims"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " — route with intent.")]
    pub fn set_refund_target(
        env: Env,
        caller: Address,
        stream_id: u64,
        refund_to: Address,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        caller.require_auth();

        let s = stream::get_stream(&env, stream_id)?;
        if s.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        if caller != s.sender {
            return Err(surface::reject(Branch::RefundTargetNotSender));
        }
        let previous = stream::refund_target(&env, &s);
        if previous == refund_to {
            return Err(surface::reject(Branch::RefundTargetUnchanged));
        }

        stream::put_refund_target(&env, stream_id, &refund_to);

        #[cfg(test)]
        cei_trace::record("event StreamRefundTargetChanged");
        StreamRefundTargetChanged {
            stream_id,
            previous_target: previous,
            new_target: refund_to,
            at_creation: false,
        }
        .publish(&env);

        Ok(())
    }

    fn validate_stream_creation(
        now: u64,
        deposit_amount: i128,
        start_time: u64,
        end_time: u64,
    ) -> Result<(), StreamError> {
        if deposit_amount <= 0 {
            return Err(surface::reject(Branch::CreateDepositNonPositive));
        }
        if deposit_amount < MIN_STREAM_DEPOSIT {
            return Err(surface::reject(Branch::CreateDepositBelowMinimum));
        }
        if start_time < now {
            return Err(surface::reject(Branch::CreateStartTimeInPast));
        }
        if end_time <= start_time {
            return Err(surface::reject(Branch::CreateInvalidTimeRange));
        }
        // The ordered range check above makes this subtraction safe.
        let duration = end_time - start_time;
        if duration > MAX_DURATION_SECONDS {
            return Err(surface::reject(Branch::CreateDurationTooLong));
        }
        stream::validate_capacity(deposit_amount, duration)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Shared effects leg for every creation path: allocates the next stream"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " id, persists the stream, indexes it under both parties, applies the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " protocol fee when one is owed, then emits [`StreamCreated`] (and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`FeeCharged`] after it when a fee was charged). No authorization and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " no token movement: callers are responsible for the checks and for"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " having the deposit escrowed in the contract (scheduled execution uses"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " an intent's already-escrowed deposit and passes `fee = 0`)."
    )]
    #[allow(clippy::too_many_arguments)]
    fn persist_new_stream(
        env: &Env,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        use_oracle: bool,
        fee: i128,
        fee_bps: u32,
    ) -> Result<u64, StreamError> {
        let id = stream::next_stream_id(env);
        let s = Stream {
            id,
            sender: sender.clone(),
            recipient: recipient.clone(),
            token: token.clone(),
            deposit,
            withdrawn: 0,
            start_time,
            end_time,
            cancelable,
            status: StreamStatus::Active,
            use_oracle: Some(use_oracle),
        };
        stream::put_stream(env, &s);
        stream::index_stream(env, &s);
        if fee > 0 {
            // Effects: accumulate the fee in the token's treasury and store
            // the per-stream fee before any event announces it.
            treasury::apply_fee(env, &token, id, fee)?;
        }

        #[cfg(test)]
        cei_trace::record("event StreamCreated");
        StreamCreated {
            stream_id: id,
            sender,
            recipient,
            token,
            deposit,
            start_time,
            end_time,
            cancelable,
        }
        .publish(env);

        if fee > 0 {
            FeeCharged {
                stream_id: id,
                token: s.token.clone(),
                payer: s.sender.clone(),
                amount: fee,
                fee_bps,
            }
            .publish(env);
        }

        Ok(id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Creates multiple streams atomically, authorizing the sender once and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " grouping deposits into one token pull per token. Every item uses the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " same validation and fee rules as `create_stream`; if any item is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " invalid, the entire transaction (including transfers and state writes)"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " is rolled back. An empty input returns an empty vector without auth."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Emits one `StreamCreated` event per stream followed by a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `StreamsCreated` summary; individual `FeeCharged` events are still"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " emitted when fees apply.")]
    pub fn create_streams(
        env: Env,
        sender: Address,
        inputs: Vec<StreamInput>,
    ) -> Result<Vec<u64>, StreamError> {
        Self::require_not_frozen(&env)?;
        let mut ids = Vec::new(&env);
        let count = inputs.len();
        if count == 0 {
            return Ok(ids);
        }

        sender.require_auth();

        let now = env.ledger().timestamp();
        let fee_bps = treasury::current_fee_bps(&env);
        let mut pull_totals: Vec<(Address, i128)> = Vec::new(&env);
        let mut fees = Vec::new(&env);
        let mut index = 0;
        while index < count {
            let input = inputs.get(index).ok_or(StreamError::MathOverflow)?;
            Self::validate_stream_creation(
                now,
                input.deposit_amount,
                input.start_time,
                input.end_time,
            )?;
            policy::check_asset_allowed(&env, &input.token)?;

            let stream_policy = policy::get_stream_policy(&env, Some(input.token.clone()));
            let duration = input.end_time - input.start_time;
            policy::validate_stream_args(stream_policy.as_ref(), input.deposit_amount, duration)?;

            let fee = treasury::fee_amount(input.deposit_amount, fee_bps)?;
            let pull_amount = input
                .deposit_amount
                .checked_add(fee)
                .ok_or(StreamError::MathOverflow)?;
            let mut token_index = 0;
            let mut found = false;
            while token_index < pull_totals.len() {
                let (token, total) = pull_totals
                    .get(token_index)
                    .ok_or(StreamError::MathOverflow)?;
                if token == input.token {
                    pull_totals.set(
                        token_index,
                        (
                            token,
                            total
                                .checked_add(pull_amount)
                                .ok_or(StreamError::MathOverflow)?,
                        ),
                    );
                    found = true;
                    break;
                }
                token_index += 1;
            }
            if !found {
                pull_totals.push_back((input.token, pull_amount));
            }
            fees.push_back(fee);
            index += 1;
        }

        let first_id = stream::reserve_stream_ids(&env, count)?;
        index = 0;
        while index < count {
            let id = first_id
                .checked_add(index as u64)
                .ok_or(StreamError::MathOverflow)?;
            ids.push_back(id);
            index += 1;
        }

        let mut token_index = 0;
        while token_index < pull_totals.len() {
            let (token, amount) = pull_totals
                .get(token_index)
                .ok_or(StreamError::MathOverflow)?;
            // A token-side refusal maps to [`StreamError::DepositTransferFailed`]
            // like the single-stream path: the whole batch aborts and every
            // effect written so far (including the reserved ids) rolls back.
            pull(
                &env,
                &token,
                &sender,
                amount,
                Branch::CreateDepositTransferFailed,
            )?;
            token_index += 1;
        }

        let mut index = 0;
        while index < count {
            let input = inputs.get(index).ok_or(StreamError::MathOverflow)?;
            let id = ids.get(index).ok_or(StreamError::MathOverflow)?;
            let fee = fees.get(index).ok_or(StreamError::MathOverflow)?;
            let created = Stream {
                id,
                sender: sender.clone(),
                recipient: input.recipient,
                token: input.token,
                deposit: input.deposit_amount,
                withdrawn: 0,
                start_time: input.start_time,
                end_time: input.end_time,
                cancelable: input.cancelable,
                status: StreamStatus::Active,
                use_oracle: Some(false),
            };
            stream::put_stream(&env, &created);
            stream::index_stream(&env, &created);
            if fee > 0 {
                treasury::apply_fee(&env, &created.token, id, fee)?;
            }
            #[cfg(test)]
            cei_trace::record("event StreamCreated");
            StreamCreated {
                stream_id: id,
                sender: created.sender.clone(),
                recipient: created.recipient.clone(),
                token: created.token.clone(),
                deposit: created.deposit,
                start_time: created.start_time,
                end_time: created.end_time,
                cancelable: created.cancelable,
            }
            .publish(&env);
            if fee > 0 {
                FeeCharged {
                    stream_id: id,
                    token: created.token.clone(),
                    payer: sender.clone(),
                    amount: fee,
                    fee_bps,
                }
                .publish(&env);
            }
            index += 1;
        }

        StreamsCreated {
            sender,
            stream_ids: ids.clone(),
        }
        .publish(&env);

        Ok(ids)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Creates a batch of payment streams in a single transaction."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Semantics are all-or-nothing per entry but best-effort across the batch:"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " each entry validates its parameters and attempts its own deposit pull."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Failures are reported per-entry in the returned vector without aborting"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " or rolling back successfully created sibling streams."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The entire batch call reverts if `entries` is empty ([`StreamError::BatchEmpty`])"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " or exceeds [`MAX_BATCH`] ([`StreamError::BatchTooLarge`])."
    )]
    pub fn create_streams_batch(
        env: Env,
        entries: Vec<BatchEntry>,
    ) -> Result<Vec<Result<u64, StreamError>>, StreamError> {
        let count = entries.len();
        if count < stream::MIN_BATCH {
            return Err(surface::reject(Branch::CreateBatchEmpty));
        }
        if count > stream::MAX_BATCH {
            return Err(surface::reject(Branch::CreateBatchTooLarge));
        }

        let mut results = Vec::new(&env);
        let mut authorized_senders = Vec::new(&env);
        for entry in entries.iter() {
            if !authorized_senders.contains(&entry.sender) {
                entry.sender.require_auth();
                authorized_senders.push_back(entry.sender.clone());
            }
            let res = Self::create_single_batch_entry(&env, &entry);
            results.push_back(res);
        }

        Ok(results)
    }

    fn create_single_batch_entry(env: &Env, entry: &BatchEntry) -> Result<u64, StreamError> {
        Self::validate_stream_creation(
            env.ledger().timestamp(),
            entry.deposit,
            entry.start_time,
            entry.end_time,
        )?;

        let fee_bps = treasury::current_fee_bps(env);
        let fee = treasury::fee_amount(entry.deposit, fee_bps)?;
        let pull_amount = entry
            .deposit
            .checked_add(fee)
            .ok_or(StreamError::MathOverflow)?;

        let pull_res = TokenClient::new(env, &entry.token).try_transfer_from(
            &env.current_contract_address(),
            &entry.sender,
            &env.current_contract_address(),
            &pull_amount,
        );
        match pull_res {
            Ok(Ok(())) => {}
            _ => return Err(StreamError::AmountExceedsAvailable),
        }

        Self::persist_new_stream(
            env,
            entry.sender.clone(),
            entry.recipient.clone(),
            entry.token.clone(),
            entry.deposit,
            entry.start_time,
            entry.end_time,
            entry.cancelable,
            false,
            fee,
            fee_bps,
        )
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Withdraws up to `amount` of the accrued-but-unwithdrawn balance and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " pays it to the stream recipient. Only the recipient can call this"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (their authorization is required)."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Reverts with [`StreamError::AmountExceedsAvailable`] if `amount`"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " exceeds what has accrued so far; before `start_time` nothing has"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " accrued, at or after `end_time` the full remainder is available."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " A token-side failure to deliver the payout returns"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::RecipientPayoutFailed`] and rolls the recorded"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " `withdrawn` update back with it.")]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " # Ordering against `cancel_stream` (same-ledger race)"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `withdraw` and `cancel_stream` are strictly serial: each invocation"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " runs to completion — including its CEI state writes — before the next"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " begins, even when both land in the same ledger. There is no"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " interleaving and no partial application; whichever call executes"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " first wins, and the loser observes the post-write state:"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * If `cancel_stream` executes first, the stream is already `Cancelled`"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   when `withdraw` runs, so it reverts with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   [`StreamError::StreamNotActive`] (code 5) without moving tokens."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * If `withdraw` executes first, a subsequent `cancel_stream` splits"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   only the *remaining* balance (`streamed − withdrawn`). If this"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   withdrawal drained the stream (`withdrawn == deposit`, status"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   `Depleted`), the cancel instead reverts with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   [`StreamError::StreamNotActive`] (code 5)."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The losing call never mutates state, so the funds-conservation"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " outcome is identical to the serial composition: the recipient"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " receives exactly the amount accrued at the later call and the sender"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " is refunded the unaccrued remainder. Regression tests pin these"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " sequences in `test.rs` (`race_*`); the race table lives in"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " `docs/ARCHITECTURE.md` §6.1.")]
    pub fn withdraw(env: Env, stream_id: u64, amount: i128) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        if hooks::is_stream_locked(&env, stream_id) {
            return Err(surface::reject(Branch::HookReentrancyBlocked));
        }
        if amount <= 0 {
            return Err(surface::reject(Branch::WithdrawAmountNonPositive));
        }
        if oracle::is_release_gated(&env, stream_id) {
            return Err(surface::reject(Branch::ConditionNotMet));
        }
        let mut s = Self::authorize_withdrawal(&env, stream_id)?;

        let resolved = oracle::resolve_stream_time(&env, stream_id, s.uses_oracle());
        let available = stream::available_amount_with_plan(&env, &s, resolved.timestamp)?;
        if amount > available {
            return Err(surface::reject(Branch::WithdrawAmountExceedsAvailable));
        }
        dust::check_claim(
            &env,
            &s,
            resolved.timestamp,
            amount,
            Branch::WithdrawBelowMinimum,
        )?;

        Self::pay_out(&env, &mut s, amount)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Withdraws the entire accrued-but-unwithdrawn balance in one call and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " returns the amount paid. Only the recipient can call this (their"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " authorization is required).")]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " This is the atomic form of \"read `available`, then `withdraw` it\":"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " clients never risk a stale amount between the two calls. Reverts with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::NothingToWithdraw`] when nothing has accrued yet (or"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " everything accrued has already been withdrawn), with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::StreamNotActive`] on cancelled or depleted streams, and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " with [`StreamError::RecipientPayoutFailed`] if the token refuses the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " payout (state rolls back unchanged)."
    )]
    pub fn withdraw_max(env: Env, stream_id: u64) -> Result<i128, StreamError> {
        Self::require_not_frozen(&env)?;
        if hooks::is_stream_locked(&env, stream_id) {
            return Err(surface::reject(Branch::HookReentrancyBlocked));
        }
        if oracle::is_release_gated(&env, stream_id) {
            return Err(surface::reject(Branch::ConditionNotMet));
        }
        let mut s = Self::authorize_withdrawal(&env, stream_id)?;
        // Same reads as `accrued_balance`, with the clock resolved once so the
        // dust floor is judged at the exact instant the balance was measured.
        let now = oracle::resolve_stream_time(&env, stream_id, s.uses_oracle()).timestamp;
        let amount = stream::available_amount_with_plan(&env, &s, now)?;
        if amount <= 0 {
            return Err(surface::reject(Branch::WithdrawMaxNothingToWithdraw));
        }
        dust::check_claim(&env, &s, now, amount, Branch::WithdrawMaxBelowMinimum)?;
        Self::pay_out(&env, &mut s, amount)?;
        Ok(amount)
    }

    // ------------------------------------------------------- batch withdrawal
    // `withdraw_many` lives in the admin contract (issue #441): the batch
    // orchestration (dedup, strict/non-strict handling, per-entry reporting,
    // the `BatchWithdrawSummary` event) moved there, and the per-stream
    // settlement stays here behind this setter. `withdraw_all` was CUT in the
    // same step (see below): its outcome is replicable with the existing
    // `recipient_streams` view + `withdraw_many`, and its per-asset transfer
    // aggregation cannot leave the core contract.
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Settles one batch-withdrawal entry the admin contract validated:"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the stream must belong to `recipient` and be active; pays the whole"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " accrued-but-unwithdrawn balance and returns the amount paid. Only"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the wired admin contract may call this."
    )]
    pub fn admin_withdraw_one(
        env: Env,
        admin: Address,
        stream_id: u64,
        recipient: Address,
    ) -> Result<i128, StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let mut s = Self::authorize_batch_withdrawal(&env, stream_id, &recipient)?;
        Self::settle_accrued(&env, stream_id, &mut s)
    }

    /// Shared claim tail for `withdraw_max` and every `withdraw_many` entry:
    /// resolve the stream's clock, take the whole accrued-but-unwithdrawn
    /// balance, and pay it out. Takes the already-authorized stream so the two
    /// entrypoints differ only in how they authorize.
    fn settle_accrued(env: &Env, stream_id: u64, s: &mut Stream) -> Result<i128, StreamError> {
        let amount = Self::accrued_balance(env, stream_id, s)?;
        Self::pay_out(env, s, amount)?;
        Ok(amount)
    }

    /// The whole accrued-but-unwithdrawn balance at the stream's own clock;
    /// `NothingToWithdraw` when it is zero.
    fn accrued_balance(env: &Env, stream_id: u64, s: &Stream) -> Result<i128, StreamError> {
        let resolved = oracle::resolve_stream_time(env, stream_id, s.uses_oracle());
        let amount = stream::available_amount_with_plan(env, s, resolved.timestamp)?;
        if amount <= 0 {
            return Err(surface::reject(Branch::WithdrawMaxNothingToWithdraw));
        }
        Ok(amount)
    }

    // `withdraw_all` was CUT in issue #441 (WASM-size budget): it claimed a
    // page of the recipient's index with one aggregated transfer per asset.
    // The same outcome is available from the existing `recipient_streams`
    // view + `withdraw_many` (now in the admin contract), which pays one
    // transfer per stream instead of one per asset. The
    // `WithdrawAllResult` / `AssetTransfer` / `ClaimFailure` / `PageBounds`
    // types are retained in `stream.rs` for the baseline test client only;
    // no entrypoint references them anymore.

    /// Batch-mode authorization: the stream must exist, belong to the batch
    /// caller, and be active.
    ///
    /// The identity check runs *before* any authorization is required, because
    /// a `require_auth` failure for a stranger's recipient aborts the whole
    /// transaction rather than producing a per-entry error — the batch could
    /// not report the offending entry if it got that far.
    fn authorize_batch_withdrawal(
        env: &Env,
        stream_id: u64,
        recipient: &Address,
    ) -> Result<Stream, StreamError> {
        let s = stream::get_stream(env, stream_id)?;
        if &s.recipient != recipient {
            return Err(surface::reject(Branch::WithdrawManyNotStreamRecipient));
        }
        if s.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        Ok(s)
    }

    /// Shared preamble for both withdrawal paths: load the stream, require
    /// the recipient's authorization, and reject terminal streams.
    fn authorize_withdrawal(env: &Env, stream_id: u64) -> Result<Stream, StreamError> {
        let s = stream::get_stream(env, stream_id)?;
        s.recipient.require_auth();
        if s.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        Ok(s)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Shared payout tail for both withdrawal paths, checks-effects-"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " interactions ordered: record `withdrawn` and emit the event *before*"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " moving tokens, so a reentrant token callback can never double-spend."
    )]
    fn pay_out(env: &Env, s: &mut Stream, amount: i128) -> Result<(), StreamError> {
        let (net_recipient, intercept_lender, lender_opt) =
            receivables::intercept_repayment(env, s.id, amount);

        Self::record_payout(env, s, amount)?;

        if intercept_lender > 0 {
            if let Some(lender) = lender_opt {
                push(
                    env,
                    &s.token,
                    &stream::muxed(&lender),
                    intercept_lender,
                    Branch::RecipientPayoutFailed,
                )?;
            }
        }

        if net_recipient > 0 {
            push(
                env,
                &s.token,
                &stream::muxed(&s.recipient),
                net_recipient,
                Branch::RecipientPayoutFailed,
            )?;
        }

        hooks::dispatch_hook(env, s.id, HookEventClass::Withdraw, amount)?;
        if s.status == StreamStatus::Depleted {
            hooks::dispatch_hook(env, s.id, HookEventClass::Complete, amount)?;
        }

        Ok(())
    }

    /// The checks-effects half of [`Self::pay_out`]: books `amount` as withdrawn
    /// and emits `Withdrawn`. The caller owes the recipient the token transfer.
    fn record_payout(env: &Env, s: &mut Stream, amount: i128) -> Result<(), StreamError> {
        s.withdrawn = s
            .withdrawn
            .checked_add(amount)
            .ok_or_else(|| surface::reject(Branch::PayoutOverflow))?;
        let newly_depleted = s.status != StreamStatus::Depleted && s.withdrawn == s.deposit;
        if newly_depleted {
            s.status = StreamStatus::Depleted;
        }
        stream::put_stream(env, s);

        #[cfg(test)]
        cei_trace::record("event Withdrawn");
        Withdrawn {
            stream_id: s.id,
            recipient: s.recipient.clone(),
            amount,
            withdrawn_total: s.withdrawn,
        }
        .publish(env);
        // Reputation (#574): nothing is recorded here. A stream that has
        // just run to depletion has *settled*, and both parties' completion
        // credit is derived from this very state at read time (see
        // reputation.rs, "Cost") — writing records on this hot path is
        // what the performance budget forbids. Cancellations never reach
        // this site as a depletion, so churn earns nothing.
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Cancels a stream: pays the recipient their accrued-but-unwithdrawn"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " balance and refunds the sender the unaccrued remainder, atomically."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Callable by the sender always, and by the recipient only if the stream"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " was created with `cancelable = true`. Cancelling an already-cancelled"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " or depleted stream reverts with [`StreamError::StreamNotActive`]."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Each payout leg maps a token-side failure to its own code —"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::RecipientPayoutFailed`] for the recipient's accrued"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " share and [`StreamError::SenderRefundFailed`] for the sender's refund —"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " and any failure rolls the whole cancellation back: the stream stays"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `Active`, `withdrawn` is restored, and no event survives."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " # Ordering against `withdraw` (same-ledger race)"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The counterpart of the ordering documented on"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamingPayments::withdraw`]: cancellation is atomic and sees the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `withdrawn` balance as of *its* execution point."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * If the recipient's `withdraw` executes first, the cancel splits the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   remainder only (`streamed − withdrawn` to the recipient,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   `deposit − streamed` to the sender). If that withdrawal already"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   drained the stream to `Depleted`, the cancel reverts with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   [`StreamError::StreamNotActive`] (code 5)."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * If this cancel executes first, the stream is `Cancelled` and any"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   later `withdraw` / `withdraw_max` reverts with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   [`StreamError::StreamNotActive`] (code 5)."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Last write wins in execution order; no interleaving exists within a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " ledger, and the losing call leaves state and balances untouched."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Pinned by the `race_*` regression tests in `test.rs`; see"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `docs/ARCHITECTURE.md` §6.1 for the race table."
    )]
    pub fn cancel_stream(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        if hooks::is_stream_locked(&env, stream_id) {
            return Err(surface::reject(Branch::HookReentrancyBlocked));
        }
        caller.require_auth();

        let s = stream::get_stream(&env, stream_id)?;
        if s.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        if dispute::get_dispute_opt(&env, stream_id).is_some() {
            return Err(surface::reject(Branch::CancelDuringDispute));
        }
        if caller != s.sender {
            if caller == s.recipient {
                if !s.cancelable {
                    return Err(surface::reject(Branch::CancelStreamNotCancellable));
                }
            } else {
                return Err(surface::reject(Branch::CancelStreamNotAuthorized));
            }
        }

        let resolved = oracle::resolve_stream_time(&env, stream_id, s.uses_oracle());
        swaps::unwind_on_cancel(&env, stream_id, resolved.timestamp)?;
        // Re-read stream in case swap settlement updated `withdrawn` on this leg.
        let mut s = stream::get_stream(&env, stream_id)?;
        let (recipient_amount, sender_amount) =
            stream::cancel_amounts_with_plan(&env, &s, resolved.timestamp)?;
        // Resolved before the state write: the refund belongs to the claim that
        // backed the deposit, which only stays the same as `s.sender` until a
        // consented transfer or an amendment says otherwise.
        let refund_to = stream::refund_target(&env, &s);

        // Effects first (CEI): finalise state before moving tokens.
        s.status = StreamStatus::Cancelled;
        s.withdrawn = s
            .withdrawn
            .checked_add(recipient_amount)
            .ok_or_else(|| surface::reject(Branch::CancelSplitOverflow))?;
        stream::put_stream(&env, &s);

        #[cfg(test)]
        cei_trace::record("event StreamCancelled");
        StreamCancelled {
            stream_id,
            cancelled_by: caller,
            recipient_amount,
            sender_amount,
        }
        .publish(&env);

        // MUTANT-SUPPRESS: replace > with >= is acceptable because recipient_amount
        // is only 0 when cancel_amounts computes 0 (cancel before start). The test
        // cancel_at_exact_start_pays_sender_everything verifies correct behavior
        // without the transfer. The >= mutation would only add a no-op transfer of
        // 0 tokens, which is functionally equivalent but unnecessary.
        if recipient_amount > 0 || sender_amount > 0 {
            let current_contract = env.current_contract_address();
            if recipient_amount > 0 {
                let (net_recipient, intercept_lender, lender_opt) =
                    receivables::liquidate_on_cancellation(&env, stream_id, recipient_amount);
                if intercept_lender > 0 {
                    if let Some(lender) = lender_opt {
                        push_from(
                            &env,
                            &s.token,
                            &current_contract,
                            &stream::muxed(&lender),
                            intercept_lender,
                            Branch::RecipientPayoutFailed,
                        )?;
                    }
                }
                if net_recipient > 0 {
                    push_from(
                        &env,
                        &s.token,
                        &current_contract,
                        &stream::muxed(&s.recipient),
                        net_recipient,
                        Branch::RecipientPayoutFailed,
                    )?;
                }
            }
            if sender_amount > 0 {
                push_from(
                    &env,
                    &s.token,
                    &current_contract,
                    &stream::muxed(&refund_to),
                    sender_amount,
                    Branch::SenderRefundFailed,
                )?;
            }
        }

        hooks::dispatch_hook(&env, stream_id, HookEventClass::Cancel, recipient_amount)?;

        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Pauses an active stream (sender only), freezing accrual at the stream's"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " current clock. The recipient can still withdraw what accrued before the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " pause; nothing further accrues until [`Self::resume_stream`]. Pausing an"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " already-paused stream returns [`StreamError::InvalidPauseTransition`]."
    )]
    pub fn pause_stream(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError> {
        Self::set_paused(&env, caller, stream_id, true)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Resumes a paused stream (sender only). The stream window (and any rate"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " segments) shift forward by the paused length, so accrual continues from"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the frozen amount at the original rate and the full deposit still"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " streams. Resuming a stream that is not paused returns"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::InvalidPauseTransition`]."
    )]
    pub fn resume_stream(env: Env, caller: Address, stream_id: u64) -> Result<(), StreamError> {
        Self::set_paused(&env, caller, stream_id, false)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Adds funds to an existing active stream. The deposit grows and accrual"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " remains linear over the original window, so the recipient's accrued"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " amount increases pro-rata immediately (Sablier-v1 `increaseAmount`"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " semantics).")]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Top-ups are rejected on cancelled or depleted streams. Topping up a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " stream that has already passed `end_time` adds fully-accrued funds the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " recipient can withdraw immediately."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " A token-side failure to pull the funds returns"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::TopUpTransferFailed`] and leaves `deposit` unchanged."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Note: extending `end_time` is intentionally not supported in v1 —"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " retroactively re-baselining accrual is lossy for the recipient; see"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `docs/ARCHITECTURE.md` for the design considerations and roadmap."
    )]
    pub fn top_up(env: Env, stream_id: u64, amount: i128) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        if amount <= 0 {
            return Err(surface::reject(Branch::TopUpAmountNonPositive));
        }
        let mut s = stream::get_stream(&env, stream_id)?;
        if s.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        s.sender.require_auth();
        if dispute::get_dispute_opt(&env, stream_id).is_some() {
            return Err(surface::reject(Branch::TopUpDuringDispute));
        }

        let new_deposit = s
            .deposit
            .checked_add(amount)
            .ok_or_else(|| surface::reject(Branch::TopUpDepositOverflow))?;
        // A renegotiated stream prices each window on its own terms, so its
        // capacity check is per segment (`segments_after_topup`) and the added
        // funds grow the window being streamed. An unrenegotiated stream needs
        // the single-window check below instead.
        let segments = stream::get_rate_segments(&env, stream_id);
        let new_segments = if segments.is_empty() {
            stream::validate_capacity(new_deposit, s.duration())?;
            segments
        } else {
            stream::segments_after_topup(&segments, amount)?
        };

        let stream_policy = policy::get_stream_policy(&env, Some(s.token.clone()));
        policy::validate_top_up_args(stream_policy.as_ref(), new_deposit, s.duration())?;

        // Interaction: pull the added funds from the sender. A token-side
        // failure maps to a distinct code; the effects below never run, and
        // no partial state survives the `Err`.
        pull(
            &env,
            &s.token,
            &s.sender,
            amount,
            Branch::TopUpTransferFailed,
        )?;

        // Effects: record the new deposit and announce it.
        s.deposit = new_deposit;
        stream::put_stream(&env, &s);
        if !new_segments.is_empty() {
            stream::put_rate_segments(&env, stream_id, &new_segments);
        }
        // Reputation (#574): note the refill for the sender's refill-
        // reliability credit. Unscored on its own — it only counts if the
        // stream later completes (see reputation.rs).
        reputation::note_top_up(&env, stream_id);

        #[cfg(test)]
        cei_trace::record("event StreamToppedUp");
        StreamToppedUp {
            stream_id,
            sender: s.sender.clone(),
            amount,
            new_deposit,
        }
        .publish(&env);

        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Recipient-initiated dispute: flags this stream (wrong address,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " coerced creation) and freezes its cancel/top-up mutations until the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " sender calls [`StreamingPayments::resolve_dispute`] or the timelock"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " elapses and anyone calls [`StreamingPayments::expire_dispute`]."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Only the stream's recipient can raise it (their authorization is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " required), only on an active, undisputed stream. Anti-griefing: the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " recipient posts a bond ([`StreamingPayments::required_dispute_bond`],"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " a share of the deposit that escalates with every dispute round on"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the stream) via a prior token approval, held by the contract until"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " resolution. Accrual keeps running and accrued funds stay withdrawable"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " throughout — the freeze targets the stream's lifecycle, not the"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " recipient's earned balance.")]
    pub fn sender_history(env: Env, stream_id: u64) -> Result<SenderHistory, StreamError> {
        let s = stream::get_stream(&env, stream_id)?;
        Ok(stream::sender_history(&env, &s))
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The address that receives the refund of the unstreamed remainder when the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " stream is cancelled. Equal to the current sender unless a sender transfer"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " left the claim behind (or an amendment moved it on purpose)."
    )]
    pub fn refund_target(env: Env, stream_id: u64) -> Result<Address, StreamError> {
        let s = stream::get_stream(&env, stream_id)?;
        Ok(stream::refund_target(&env, &s))
    }

    // --------------------------------------------- rate renegotiation (#54) --
    //
    // The sender and the recipient can agree a new `amount_per_second` for the
    // rest of a running stream. Neither can impose it alone: the change needs
    // the counterparty's acceptance, and the funds movement it implies is
    // computed from the stored schedule at the moment of acceptance, never at
    // proposal time.

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Proposes a new streaming rate for `stream_id`. The change takes"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " effect only when the counterparty calls"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamingPayments::accept_rate_change`], and only from that moment"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " onward: everything accrued before it is untouched."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * Either party may propose; their authorization is required. A"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   stranger is rejected with [`StreamError::NotAuthorized`]."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * The stream must be `Active` and its window must not have elapsed:"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   a rate for a finished stream would be a no-op that still rebalances"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   funds, so it is rejected with [`StreamError::InvalidTimeRange`]."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * `amount_per_second` must be positive ([`StreamError::ZeroAmount`])."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " * At most one unexpired proposal exists per stream. Proposing again"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   while one is pending reverts with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = "   [`StreamError::RateProposalPending`]; an expired proposal is"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "   removed and replaced.")]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Governance policy for the *proposed* rate is checked at acceptance,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " not here: the ceilings that bind are the ones in force when the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " change becomes effective, and they can move during the acceptance"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " window. No tokens move and no accounting field changes at proposal"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " time; the offer is recorded under its own storage key with a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " seven-day acceptance window ([`RATE_PROPOSAL_TTL_SECONDS`])."
    )]
    pub fn rate_segments(env: Env, stream_id: u64) -> Vec<RateSegment> {
        stream::get_rate_segments(&env, stream_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Read-only view of a stream's full state."
    )]
    pub fn get_stream(env: Env, stream_id: u64) -> Result<Stream, StreamError> {
        stream::get_stream(&env, stream_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Read-only view of an address's non-transferable reputation"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " record plus its raw and inactivity-decayed scores (issue #574)."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Never reverts: an address with no settled history reads as a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " zero record with score 0. The completion half of the record is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " derived from the address's stream history (a bounded scan; see"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " reputation.rs for the cost model). There is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " deliberately no transfer/approval entrypoint — the score is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " bound to the address that earned it."
    )]
    pub fn get_reputation(env: Env, subject: Address) -> ReputationView {
        reputation::view(&env, &subject, env.ledger().timestamp())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The address's current (inactivity-decayed) reputation score in"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `0..=1000` — the cheap scalar read integrators gate access on."
    )]
    pub fn reputation_score(env: Env, subject: Address) -> u32 {
        reputation::decayed_score(
            &reputation::get_record(&env, &subject),
            env.ledger().timestamp(),
        )
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Read-only view of a stream's open dispute. Reverts with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::DisputeNotFound`] when the stream is undisputed"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (disputes exist only while open; resolution and expiry remove them)."
    )]
    pub fn get_dispute(env: Env, stream_id: u64) -> Result<Dispute, StreamError> {
        dispute::get_dispute(&env, stream_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The bond a recipient must post (and pre-approve) to raise the next"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " dispute on this stream: 5% of the deposit, multiplied by the number"
    )]
    pub fn available(env: Env, stream_id: u64) -> Result<i128, StreamError> {
        let s = stream::get_stream(&env, stream_id)?;
        if oracle::is_release_gated(&env, stream_id) {
            return Ok(0);
        }
        let resolved = oracle::resolve_stream_time(&env, stream_id, s.uses_oracle());
        stream::available_amount_with_plan(&env, &s, resolved.timestamp)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " A page of stream ids where `recipient` is the recipient, in creation"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " order (oldest first). `limit` is clamped to `MAX_PAGE_SIZE`; paginate"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " by advancing `offset`. Unknown addresses yield an empty page."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Discovery view only: it does not authorize anything and terminal"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (cancelled/depleted) streams keep their ids — read each stream's"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " `status` for lifecycle state.")]
    pub fn recipient_streams(env: Env, recipient: Address, offset: u32, limit: u32) -> Vec<u64> {
        stream::page_stream_ids(
            &env,
            &stream::DataKey::RecipientStreams(recipient),
            offset,
            limit,
        )
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " A page of stream ids created by `sender`, in creation order. Same"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " pagination and advisory semantics as [`StreamingPayments::recipient_streams`]."
    )]
    pub fn sender_streams(env: Env, sender: Address, offset: u32, limit: u32) -> Vec<u64> {
        stream::page_stream_ids(&env, &stream::DataKey::SenderStreams(sender), offset, limit)
    }

    // ------------------------------------------------------------ treasury --
    //
    // The optional protocol-fee layer: configuration (governor-gated),
    // governance withdrawal, and the open verification reads. Design and
    // invariants live in `treasury.rs`; the decision table for fees vs.
    // cancel refunds is in `docs/ARCHITECTURE.md`.

    /// The effect half of [`Self::set_fee_bps`], shared with the governance
    /// dispatcher so a timelocked proposal and a direct call cannot drift apart.
    fn apply_set_fee_bps(env: &Env, new_fee_bps: u32) -> Result<(), StreamError> {
        if new_fee_bps > MAX_FEE_BPS {
            return Err(surface::reject(Branch::SetFeeRateTooHigh));
        }
        treasury::set_fee_bps(env, new_fee_bps);
        env.storage()
            .instance()
            .extend_ttl(stream::TTL_THRESHOLD_LEDGERS, stream::TTL_EXTEND_LEDGERS);
        Ok(())
    }

    fn apply_nominate_governor(env: &Env, new_governor: Address) -> Result<(), StreamError> {
        env.storage()
            .instance()
            .set(&stream::DataKey::PendingGovernor, &new_governor);
        env.storage()
            .instance()
            .extend_ttl(stream::TTL_THRESHOLD_LEDGERS, stream::TTL_EXTEND_LEDGERS);
        Ok(())
    }

    /// The effect half of [`Self::accept_governor`], shared with the
    /// admin dispatcher.
    fn apply_accept_governor(env: &Env, actor: &Address) -> Result<(), StreamError> {
        let pending: Address = env
            .storage()
            .instance()
            .get(&stream::DataKey::PendingGovernor)
            .ok_or_else(|| surface::reject(Branch::AcceptGovernorNoPending))?;
        if pending != *actor {
            return Err(surface::reject(Branch::AcceptGovernorNotNominee));
        }
        actor.require_auth();
        env.storage()
            .instance()
            .set(&stream::DataKey::Governor, actor);
        env.storage()
            .instance()
            .remove(&stream::DataKey::PendingGovernor);
        env.storage()
            .instance()
            .extend_ttl(stream::TTL_THRESHOLD_LEDGERS, stream::TTL_EXTEND_LEDGERS);
        Ok(())
    }

    fn apply_withdraw_treasury(
        env: &Env,
        actor: &Address,
        token: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<(), StreamError> {
        if amount <= 0 {
            return Err(surface::reject(Branch::WithdrawTreasuryAmountNonPositive));
        }
        let mut t = treasury::get_treasury(env, &token);
        if amount > t.collectible()? {
            return Err(surface::reject(Branch::WithdrawTreasuryExceedsBalance));
        }

        // Effects (CEI): record the withdrawal and announce it before the
        // tokens move.
        t.withdrawn_total = t
            .withdrawn_total
            .checked_add(amount)
            .ok_or(StreamError::MathOverflow)?;
        treasury::put_treasury(env, &token, &t);

        #[cfg(test)]
        cei_trace::record("event FeeWithdrawn");
        FeeWithdrawn {
            token: token.clone(),
            governor: actor.clone(),
            recipient: recipient.clone(),
            amount,
            withdrawn_total: t.withdrawn_total,
        }
        .publish(env);

        // Interaction: a token-side failure maps to its own code and rolls
        // the recorded withdrawal and the `FeeWithdrawn` event back with it.
        push(
            env,
            &token,
            &stream::muxed(&recipient),
            amount,
            Branch::TreasuryPayoutFailed,
        )?;

        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " One-call treasury snapshot for `token`: governor, pending nominee,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " current fee configuration, and the fee ledger totals that must"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " reconcile with the `FeeCharged` / `FeeWithdrawn` event streams."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " Public, read-only, no auth.")]
    pub fn treasury_status(env: Env, token: Address) -> TreasuryStatus {
        let t = treasury::get_treasury(&env, &token);
        let collectible = t.collectible().unwrap_or(0);
        TreasuryStatus {
            token,
            governor: treasury::governor(&env),
            pending_governor: treasury::pending_governor(&env),
            fee_bps: treasury::current_fee_bps(&env),
            max_fee_bps: MAX_FEE_BPS,
            charged_total: t.charged_total,
            withdrawn_total: t.withdrawn_total,
            collectible,
        }
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The protocol fee charged for `stream_id` at creation, in smallest"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " token units. Zero for streams created while fees were disabled (or"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " whose fee rounded to zero). Reverts with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::StreamNotFound`] for unknown ids."
    )]
    pub fn stream_fee(env: Env, stream_id: u64) -> Result<i128, StreamError> {
        stream::get_stream(&env, stream_id)?;
        Ok(treasury::stream_fee(&env, stream_id))
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " One bounded page of the fee verification scan: sums stored"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " per-stream fees for `token` over a window of the stream-id space"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (`count` clamped to [`MAX_PAGE_SIZE`]). Page from id 1 until `done`"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " is true; the summed `fees_in_range` values must equal"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `treasury_status(token).charged_total` — and both must equal the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " amounts in the contract's `FeeCharged` events. That three-way"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " equality is the treasury invariant, verifiable by anyone from"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " public reads alone (see `scripts/verify-fees.ts`)."
    )]
    pub fn verify_treasury(env: Env, token: Address, start_id: u64, count: u32) -> FeeScan {
        treasury::scan_fees(&env, &token, start_id, count)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Number of streams ever created (ids are `1..=total_streams()`)."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Public convenience for verifiers to know the scan range."
    )]
    pub fn total_streams(env: Env) -> u64 {
        let next: u64 = env
            .storage()
            .persistent()
            .get(&stream::DataKey::NextStreamId)
            .unwrap_or(1);
        next.saturating_sub(1)
    }

    // ------------------------------------------------------------- policy --
    //
    // The optional asset allowlist and governance layer: restricts which assets
    // may be streamed while guaranteeing existing streams remain withdrawable
    // and refundable (anti-brick). Features a two-step admin handoff, a timelock
    // on all allowlist mutations, and permissionless execution once matured.

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Initializes the policy module with `admin`. Callable once only; panics"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " if called again. Admin authorization is required."
    )]
    pub fn policy_is_asset_allowed(env: Env, asset: Address) -> bool {
        policy::is_asset_allowed(&env, &asset)
    }

    pub fn get_stream_policy(env: Env, token: Option<Address>) -> Option<StreamPolicy> {
        policy::get_stream_policy(&env, token)
    }

    // --------------------------------------------- upgrade & migration --

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Returns the current schema version of stored contract state."
    )]
    pub fn schema_version(env: Env) -> u32 {
        stream::schema_version(&env)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Returns whether mutating contract operations are currently frozen."
    )]
    pub fn is_frozen(env: Env) -> bool {
        stream::is_frozen(&env)
    }

    fn apply_set_frozen(env: &Env, actor: &Address, frozen: bool) -> Result<(), StreamError> {
        stream::set_frozen(env, frozen);

        ContractFrozenStateChanged {
            frozen,
            changed_by: actor.clone(),
        }
        .publish(env);

        Ok(())
    }

    fn apply_propose_upgrade(
        env: &Env,
        actor: &Address,
        new_wasm_hash: BytesN<32>,
        delay_seconds: u64,
    ) -> Result<(), StreamError> {
        if delay_seconds < stream::MIN_UPGRADE_DELAY_SECONDS {
            return Err(surface::reject(Branch::UpgradeDelayTooShort));
        }
        let now = env.ledger().timestamp();
        let unlock_time = now
            .checked_add(delay_seconds)
            .ok_or(StreamError::MathOverflow)?;

        let pending = PendingUpgrade {
            new_wasm_hash: new_wasm_hash.clone(),
            unlock_time,
        };
        stream::set_pending_upgrade(env, &pending);

        UpgradeProposed {
            new_wasm_hash,
            unlock_time,
            proposer: actor.clone(),
        }
        .publish(env);

        Ok(())
    }

    /// The effect half of [`Self::cancel_upgrade`], shared with the
    /// admin dispatcher.
    fn apply_cancel_upgrade(env: &Env, actor: &Address) -> Result<(), StreamError> {
        let pending = stream::pending_upgrade(env)
            .ok_or_else(|| surface::reject(Branch::CancelUpgradeNoPending))?;
        stream::remove_pending_upgrade(env);

        UpgradeCancelled {
            new_wasm_hash: pending.new_wasm_hash,
            cancelled_by: actor.clone(),
        }
        .publish(env);

        Ok(())
    }

    fn apply_execute_upgrade(env: &Env, actor: &Address) -> Result<(), StreamError> {
        let pending = stream::pending_upgrade(env)
            .ok_or_else(|| surface::reject(Branch::ExecuteUpgradeNoPending))?;
        let now = env.ledger().timestamp();
        if now < pending.unlock_time {
            return Err(surface::reject(Branch::TimelockNotExpired));
        }

        env.deployer()
            .update_current_contract(soroban_sdk::ContractExecutable::Wasm(
                pending.new_wasm_hash.clone(),
            ));
        stream::remove_pending_upgrade(env);

        ContractUpgraded {
            new_wasm_hash: pending.new_wasm_hash,
            executed_by: actor.clone(),
        }
        .publish(env);

        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Read-only view of any pending upgrade proposal."
    )]
    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        stream::pending_upgrade(&env)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Migrates a batch of streams from schema v1 to schema v2. Governor-only."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Requires the contract to be frozen ([`StreamError::ContractNotFrozen`])."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `count` is clamped to [`MAX_MIGRATION_BATCH_SIZE`] (50 streams per call)."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " If `start_id == 0`, migration resumes from `migration_cursor + 1`."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " When the cursor reaches `total_streams`, the schema version is bumped to v2."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Calling this after migration is complete reverts with [`StreamError::AlreadyMigrated`]."
    )]
    pub fn migrate_storage(
        env: Env,
        caller: Address,
        start_id: u64,
        count: u32,
    ) -> Result<MigrationStatus, StreamError> {
        treasury::require_governor(&env, &caller)?;
        Self::require_direct_call(&env)?;
        Self::migrate_batch(env, start_id, count)
    }

    /// The migration itself, shared by the direct entry point and the governance
    /// dispatcher. Frozen-ness is a precondition of the *action*, not of the
    /// caller, so it lives here rather than in the wrapper.
    fn migrate_batch(env: Env, start_id: u64, count: u32) -> Result<MigrationStatus, StreamError> {
        if !stream::is_frozen(&env) {
            return Err(surface::reject(Branch::MigrationNotFrozen));
        }
        let current_version = stream::schema_version(&env);
        if current_version >= stream::TARGET_SCHEMA_VERSION {
            return Err(surface::reject(Branch::AlreadyMigrated));
        }

        let total = Self::total_streams(env.clone());
        let batch_size = count.clamp(1, stream::MAX_MIGRATION_BATCH_SIZE) as u64;

        if total == 0 {
            stream::set_schema_version(&env, stream::TARGET_SCHEMA_VERSION);
            stream::set_migration_cursor(&env, 0);

            StorageMigrated {
                from_version: current_version,
                to_version: stream::TARGET_SCHEMA_VERSION,
                start_id: 0,
                end_id: 0,
                is_complete: true,
            }
            .publish(&env);

            return Ok(MigrationStatus {
                current_version: stream::TARGET_SCHEMA_VERSION,
                target_version: stream::TARGET_SCHEMA_VERSION,
                cursor: 0,
                total_streams: 0,
                is_complete: true,
            });
        }

        let cursor = stream::migration_cursor(&env);
        let effective_start = if start_id == 0 {
            cursor.saturating_add(1)
        } else {
            start_id
        };
        let effective_start = effective_start.clamp(1, total);
        let end_id = (effective_start.saturating_add(batch_size).saturating_sub(1)).min(total);

        // Migrate each stream in the batch: read, backfill fields that were
        // added after the record was written, touch TTL, re-store.
        for id in effective_start..=end_id {
            if let Ok(mut s) = stream::get_stream(&env, id) {
                if s.use_oracle.is_none() {
                    s.use_oracle = Some(false);
                }
                stream::put_stream(&env, &s);
            }
        }

        let new_cursor = cursor.max(end_id);
        stream::set_migration_cursor(&env, new_cursor);
        let is_complete = new_cursor >= total;
        let new_version = if is_complete {
            stream::set_schema_version(&env, stream::TARGET_SCHEMA_VERSION);
            stream::TARGET_SCHEMA_VERSION
        } else {
            current_version
        };

        StorageMigrated {
            from_version: current_version,
            to_version: new_version,
            start_id: effective_start,
            end_id,
            is_complete,
        }
        .publish(&env);

        Ok(MigrationStatus {
            current_version: new_version,
            target_version: stream::TARGET_SCHEMA_VERSION,
            cursor: new_cursor,
            total_streams: total,
            is_complete,
        })
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Read-only snapshot of storage migration progress."
    )]
    pub fn migration_progress(env: Env) -> MigrationStatus {
        let current_version = stream::schema_version(&env);
        let cursor = stream::migration_cursor(&env);
        let total = Self::total_streams(env);
        let is_complete = current_version >= stream::TARGET_SCHEMA_VERSION;
        MigrationStatus {
            current_version,
            target_version: stream::TARGET_SCHEMA_VERSION,
            cursor,
            total_streams: total,
            is_complete,
        }
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The storage layout version of a single stream record."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `1` is the legacy untagged layout (a bare `Stream` map), `2` the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " version-tagged [`VersionedStream`] every current write produces. Auditors"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " use this to answer \"what still needs moving?\" per stream without"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " decoding the record itself; see `scripts/migrate_audit.ts` for the"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " off-chain walk.")]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Fails closed with [`StreamError::SchemaVersionUnsupported`] for a record"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " tagged with a layout this build does not understand, and with"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::StreamNotFound`] when no record exists."
    )]
    pub fn stream_record_version(env: Env, stream_id: u64) -> Result<u32, StreamError> {
        stream::stream_record_version(&env, stream_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Re-encodes one stream record under [`CURRENT_STREAM_RECORD_VERSION`]."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " **Idempotent: running it twice is a no-op.** A record that already"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " carries the current layout is reported with `migrated == false` and is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " not rewritten, so it emits no event and changes no storage byte. Repeat"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " calls are safe from any number of keepers racing on the same stream."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " **Permissionless**: unlike the governor-driven [`StreamingPayments::"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " migrate_storage`] batch, anyone may migrate a single record — it moves"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " no funds and touches no accounting field, only the encoding of a stream"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " whose decoded state is provably unchanged. It is also gas-bounded by"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " construction: exactly one stream record is read and (at most) one"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " rewritten per call, so callers never pay for somebody else's backlog."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Returns [`StreamError::StreamNotFound`] for an unknown id and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " [`StreamError::SchemaVersionUnsupported`] for a record this build cannot"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " decode (there is nothing to re-encode *from*, so refusing is the only"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " safe answer). Migration is refused while the contract is frozen, like"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " every other state-mutating entrypoint."
    )]
    pub fn migrate_stream_version(
        env: Env,
        stream_id: u64,
    ) -> Result<StreamVersionReport, StreamError> {
        Self::require_not_frozen(&env)?;
        let report = stream::migrate_stream_record(&env, stream_id)?;
        if report.migrated {
            #[cfg(test)]
            cei_trace::record("event StreamRecordMigrated");
            StreamRecordMigrated {
                stream_id,
                from_version: report.from_version,
                to_version: report.to_version,
            }
            .publish(&env);
        }
        Ok(report)
    }

    // ----------------------------------------------------------- oracle ----

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Configures the oracle publisher set, threshold, and staleness bound."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Authorized by the treasury governor."
    )]
    pub fn resolve_time(env: Env, stream_id: u64, use_oracle: bool) -> ResolvedTime {
        oracle::resolve_stream_time(&env, stream_id, use_oracle)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Reads current oracle configuration."
    )]
    pub fn oracle_config(env: Env) -> Option<OracleConfig> {
        oracle::get_oracle_config(&env)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Reads latest report from a publisher."
    )]
    pub fn oracle_report(env: Env, publisher: Address) -> Option<OracleReport> {
        oracle::get_oracle_report(&env, publisher)
    }

    // ------------------------------------------------- admin dispatch ---
    //
    // Issue #441: the admin surface moved to the `stream-admin` contract.
    // The governance orchestration (propose/sign/veto/execute) lives there;
    // this contract only exposes the privileged `admin_apply` entrypoint
    // that applies a single executed-proposal action, plus the one-time
    // `set_admin_contract` wiring step. The direct admin entry points below
    // stay on this contract until their own move, but once the admin
    // contract is wired `require_direct_call` closes them — the same
    // timelock-takeover semantics as `governance_bootstrap` used to give.
    //
    // The `apply_*` helpers serve both the direct entry points and
    // `admin_apply`, so a timelocked proposal and a direct call cannot
    // drift apart.

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Applies one admin action on behalf of the admin contract."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `admin` must be the wired `stream-admin` contract address;"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `actor` is the address the executed proposal records as its"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " proposer (used for the audit trail in the `apply_*` helpers)."
    )]
    pub fn admin_apply(
        env: Env,
        admin: Address,
        actor: Address,
        action: AdminAction,
    ) -> Result<(), StreamError> {
        // The admin contract is the only caller allowed to apply actions:
        // it authenticates itself through the default `__check_auth`, which
        // requires the caller to be the invoker of the call it initiated.
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        match &action {
            AdminAction::SetFeeBps(new_fee_bps) => Self::apply_set_fee_bps(&env, *new_fee_bps),
            AdminAction::SetStreamPolicy(token, new_policy) => {
                policy::set_stream_policy(&env, token.clone(), new_policy.clone())
            }
            AdminAction::SetFrozen(frozen) => Self::apply_set_frozen(&env, &actor, *frozen),
            AdminAction::WithdrawTreasury(token, recipient, amount) => {
                Self::apply_withdraw_treasury(
                    &env,
                    &actor,
                    token.clone(),
                    recipient.clone(),
                    *amount,
                )
            }
            AdminAction::NominateGovernor(next) => {
                Self::apply_nominate_governor(&env, next.clone())
            }
            AdminAction::ProposeUpgrade(new_wasm_hash, delay_seconds) => {
                Self::apply_propose_upgrade(&env, &actor, new_wasm_hash.clone(), *delay_seconds)
            }
            AdminAction::ExecuteUpgrade => Self::apply_execute_upgrade(&env, &actor),
            AdminAction::MigrateStorage(start_id, count) => {
                Self::migrate_batch(env.clone(), *start_id, *count).map(|_| ())
            }
            AdminAction::SetOracleConfig(publishers, threshold, max_stale_seconds) => {
                oracle::set_oracle_config(&env, publishers.clone(), *threshold, *max_stale_seconds)
            }
            AdminAction::BeginMigrationExport => {
                Self::apply_begin_migration_export(&env, &actor).map(|_| ())
            }
            AdminAction::BeginMigrationImport(source) => {
                Self::apply_begin_migration_import(&env, &actor, source).map(|_| ())
            }
            AdminAction::AcceptGovernor => Self::apply_accept_governor(&env, &actor),
            AdminAction::CancelUpgrade => Self::apply_cancel_upgrade(&env, &actor),
        }
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Wires the `stream-admin` contract address onto this instance."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Governor-only and one-time: after wiring, the direct admin"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " entry points are closed and admin actions must arrive as"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " executed proposals through `admin_apply`."
    )]
    pub fn set_admin_contract(
        env: Env,
        caller: Address,
        admin: Address,
    ) -> Result<(), StreamError> {
        treasury::require_governor(&env, &caller)?;
        if stream::is_admin_set(&env) {
            return Err(surface::reject(Branch::GovernanceAlreadyInitialized));
        }
        // Pairing check (issue #441 review): the wiring is one-shot and
        // irreversible, so refuse to wire an admin contract that was
        // constructed for a different core or a different governor —
        // a stale cached admin from another deployment must fail here,
        // loudly, instead of bricking the admin surface. A contract
        // that does not answer both views is not a stream-admin.
        let paired_core = env.try_invoke_contract::<Address, InvokeError>(
            &admin,
            &Symbol::new(&env, "core_contract"),
            Vec::new(&env),
        );
        let paired_governor = env.try_invoke_contract::<Address, InvokeError>(
            &admin,
            &Symbol::new(&env, "governor"),
            Vec::new(&env),
        );
        match (paired_core, paired_governor) {
            (Ok(Ok(core)), Ok(Ok(governor)))
                if core == env.current_contract_address()
                    && governor == treasury::governor(&env) => {}
            _ => return Err(surface::reject(Branch::AdminApplyNotAdmin)),
        }
        env.storage()
            .instance()
            .set(&stream::DataKey::AdminContract, &admin);
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Materializes one scheduled-intent occurrence as a stream. Only the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " wired admin contract may call it (it authenticates itself via"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `require_auth`). The escrow is already held by this contract; the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " keeper fee is paid from it. Mirrors the `persist_new_stream` call"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `execute_scheduled` used to make (no oracle, no fee)."
    )]
    #[allow(clippy::too_many_arguments)]
    pub fn admin_persist_stream(
        env: Env,
        admin: Address,
        sender: Address,
        recipient: Address,
        token: Address,
        deposit: i128,
        start_time: u64,
        end_time: u64,
        cancelable: bool,
        keeper: Address,
        fee_paid: i128,
    ) -> Result<u64, StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let stream_id = Self::persist_new_stream(
            &env,
            sender,
            recipient,
            token.clone(),
            deposit,
            start_time,
            end_time,
            cancelable,
            false,
            0,
            0,
        )?;
        if fee_paid > 0 {
            TokenClient::new(&env, &token).transfer(
                &env.current_contract_address(),
                stream::muxed(&keeper),
                &fee_paid,
            );
        }
        Ok(stream_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Sets the allowlist status of `asset` in this contract (the timelock"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " queue lives in the admin contract; this is the apply step, called by"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the admin contract after a queued change matures). Only the wired"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " admin contract may call it.")]
    pub fn admin_policy_apply_asset(
        env: Env,
        admin: Address,
        asset: Address,
        allowed: bool,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        policy::set_asset_allowed(&env, &asset, allowed);
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Number of disputes ever raised on a stream (drives the escalating"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " bond). View on core state, used by the admin contract."
    )]
    pub fn dispute_count(env: Env, stream_id: u64) -> u32 {
        dispute::dispute_count(&env, stream_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Raises a dispute on `stream_id`: pulls the `bond` from the recipient,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " opens the `dispute` record and bumps the round count. Only the wired"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " admin contract may call it. The admin contract already validated the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " stream is active, no dispute is open, and computed the bond; this"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " setter only applies the effects. Returns nothing; the admin contract"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " emits `DisputeRaised`.")]
    pub fn admin_dispute_raise(
        env: Env,
        admin: Address,
        stream_id: u64,
        bond: i128,
        dispute: Dispute,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let s = stream::get_stream(&env, stream_id)?;
        // Interaction: pull the bond from the recipient (a prior approval is
        // required, like `create_stream`'s deposit pull).
        TokenClient::new(&env, &s.token).transfer_from(
            &env.current_contract_address(),
            &s.recipient,
            &env.current_contract_address(),
            &bond,
        );
        // Effects: open the dispute and record the round (escalating bond).
        dispute::put_dispute(&env, &dispute);
        dispute::bump_dispute_count(&env, stream_id);
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Resolves the open dispute on `stream_id` as `caller` (must be the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " sender). Only the wired admin contract may call it. Returns the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " resolved dispute; the admin contract emits `DisputeResolved` (the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `StreamCancelled` event, if the stream is unwound, is emitted here"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " because it is a core lifecycle event)."
    )]
    pub fn admin_dispute_resolve(
        env: Env,
        admin: Address,
        caller: Address,
        stream_id: u64,
        accept: bool,
    ) -> Result<Dispute, StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let mut s = stream::get_stream(&env, stream_id)?;
        let d = dispute::get_dispute(&env, stream_id)?;
        if caller != s.sender {
            return Err(surface::reject(Branch::ResolveCallerNotSender));
        }
        // Effects: close the dispute, then optionally unwind the stream.
        dispute::delete_dispute(&env, stream_id);
        let (recipient_settlement, sender_settlement) =
            if accept && s.status == StreamStatus::Active {
                let amounts = stream::cancel_amounts(&env, &s)?;
                s.status = StreamStatus::Cancelled;
                s.withdrawn = s
                    .withdrawn
                    .checked_add(amounts.0)
                    .ok_or(StreamError::MathOverflow)?;
                stream::put_stream(&env, &s);
                StreamCancelled {
                    stream_id,
                    cancelled_by: caller.clone(),
                    recipient_amount: amounts.0,
                    sender_amount: amounts.1,
                }
                .publish(&env);
                amounts
            } else {
                (0, 0)
            };
        // Reputation (#574): a resolved dispute is a scored outcome.
        reputation::record_dispute_resolution(&env, &s, accept, env.ledger().timestamp());
        // Interactions last (CEI): bond refund/slash plus settlement.
        let token = TokenClient::new(&env, &s.token);
        let bond_to_recipient = if accept { d.bond } else { 0 };
        let bond_to_sender = if accept { 0 } else { d.bond };
        if bond_to_recipient + recipient_settlement > 0 {
            token.transfer(
                &env.current_contract_address(),
                stream::muxed(&s.recipient),
                &(bond_to_recipient + recipient_settlement),
            );
        }
        if bond_to_sender + sender_settlement > 0 {
            token.transfer(
                &env.current_contract_address(),
                stream::muxed(&s.sender),
                &(bond_to_sender + sender_settlement),
            );
        }
        Ok(d)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Expires the open dispute on `stream_id` (timelock elapsed): deletes"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the dispute record and splits the bond (sender gets `sender_share`,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " recipient gets `recipient_share`). Only the wired admin contract may"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " call it. The admin contract already validated the timelock elapsed"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " and computed the shares; this setter only applies the effects."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " Returns the expired dispute.")]
    pub fn admin_dispute_expire(
        env: Env,
        admin: Address,
        stream_id: u64,
        sender_share: i128,
        recipient_share: i128,
    ) -> Result<Dispute, StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let s = stream::get_stream(&env, stream_id)?;
        let d = dispute::get_dispute(&env, stream_id)?;
        // Effects: close the dispute; the stream entry was never touched.
        dispute::delete_dispute(&env, stream_id);
        // Interactions last (CEI).
        let token = TokenClient::new(&env, &s.token);
        if recipient_share > 0 {
            token.transfer(
                &env.current_contract_address(),
                stream::muxed(&s.recipient),
                &recipient_share,
            );
        }
        if sender_share > 0 {
            token.transfer(
                &env.current_contract_address(),
                stream::muxed(&s.sender),
                &sender_share,
            );
        }
        Ok(d)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Applies an accepted ownership transfer: moves the `role` on"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `stream_id` to `new_owner` and re-points the discovery index. Only"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the wired admin contract may call it (the proposal validation and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the proposer's authorization already happened in the admin contract)."
    )]
    pub fn admin_apply_ownership_transfer(
        env: Env,
        admin: Address,
        stream_id: u64,
        role: OwnershipRole,
        new_owner: Address,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let mut s = stream::get_stream(&env, stream_id)?;
        let previous_owner = match role {
            OwnershipRole::Sender => {
                let prev = s.sender.clone();
                s.sender = new_owner.clone();
                prev
            }
            OwnershipRole::Recipient => {
                let prev = s.recipient.clone();
                s.recipient = new_owner.clone();
                prev
            }
        };
        stream::put_stream(&env, &s);
        match role {
            OwnershipRole::Sender => stream::index_sender(&env, &new_owner, stream_id),
            OwnershipRole::Recipient => stream::index_recipient(&env, &new_owner, stream_id),
        }
        let _ = previous_owner;
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Applies an accepted sender transfer: moves the sender role, re-points"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the discovery index, pins the refund target and appends the hop to"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the sender history. Only the wired admin contract may call it (the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " proposal validation and the recipient's consent already happened in"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " the admin contract).")]
    pub fn admin_apply_sender_transfer(
        env: Env,
        admin: Address,
        stream_id: u64,
        pending: PendingSenderTransfer,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let s = stream::get_stream(&env, stream_id)?;
        stream::apply_sender_transfer(&env, &s, &pending)?;
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Sets/clears the pending-transfer flag for `stream_id` (the admin"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " contract owns the proposals; the flag lets the sweep encumbrance"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " check see them without reading admin storage). Only the wired admin"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " contract may call it.")]
    pub fn admin_set_transfer_pending(
        env: Env,
        admin: Address,
        stream_id: u64,
        pending: bool,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        stream::set_transfer_pending(&env, stream_id, pending);
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Records an authorized external time feed report. Only the wired"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " admin contract may call it (the publisher's authorization happens in"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the admin contract). The oracle state itself stays in core: the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " withdraw hot path reads it via `is_release_gated`."
    )]
    pub fn admin_submit_oracle_time(
        env: Env,
        admin: Address,
        publisher: Address,
        timestamp: u64,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        Self::require_not_frozen(&env)?;
        oracle::submit_oracle_time(&env, publisher, timestamp)
    }
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " window at the proposed rate, rebalancing the deposit atomically"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " (top-up pulled from the sender, or the freed remainder refunded)."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Only the wired admin contract may call it (the proposal lookup,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the counterparty check and the expiry check already happened in the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " admin contract). Returns the settlement figures so the admin"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " contract can emit `RateChangeAccepted`."
    )]
    pub fn admin_apply_rate_change(
        env: Env,
        admin: Address,
        caller: Address,
        stream_id: u64,
        pending: PendingRateChange,
    ) -> Result<RateChangeResult, StreamError> {
        Self::require_not_frozen(&env)?;
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let mut s = stream::get_stream(&env, stream_id)?;
        if s.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        // The recorded pair must still be exactly the stream's parties, in
        // the same roles. A transfer of either role invalidates the offer
        // rather than letting a change negotiated with an ex-party bind
        // their successor's funds.
        let still_negotiating = (caller == s.sender && pending.proposed_by == s.recipient)
            || (caller == s.recipient && pending.proposed_by == s.sender);
        if !still_negotiating {
            return Err(surface::reject(Branch::RateAcceptStaleParties));
        }
        // The boundary is the stream's own clock (oracle-resolved like every
        // other accrual read), clamped into the window.
        let resolved = oracle::resolve_stream_time(&env, stream_id, s.uses_oracle());
        let boundary = stream::accrual_now(&env, stream_id, resolved.timestamp).max(s.start_time);
        if boundary >= s.end_time {
            return Err(surface::reject(Branch::RateProposalWindowElapsed));
        }
        let remaining = (s.end_time - boundary) as i128;
        policy::validate_rate_args(
            policy::get_stream_policy(&env, Some(s.token.clone())).as_ref(),
            pending.amount_per_second,
        )?;
        let segments = stream::get_rate_segments(&env, stream_id);
        let owed = stream::streamed_amount_at_segments(&s, boundary, &segments)?;
        // Exact by construction: the new segment's basis is its own window
        // length, so `reserved` is what it streams, to the token.
        let reserved = pending
            .amount_per_second
            .checked_mul(remaining)
            .ok_or_else(|| surface::reject(Branch::RateReserveOverflow))?;
        let headroom = s
            .deposit
            .checked_sub(owed)
            .ok_or_else(|| surface::reject(Branch::RateHeadroomUnderflow))?;
        let adjustment = reserved
            .checked_sub(headroom)
            .ok_or_else(|| surface::reject(Branch::RateReserveOverflow))?;
        let new_deposit = s
            .deposit
            .checked_add(adjustment)
            .ok_or_else(|| surface::reject(Branch::RateReserveOverflow))?;
        stream::validate_capacity(reserved, remaining as u64)?;
        let new_segments = stream::segments_after_change(&env, &s, &segments, boundary, reserved)?;
        if adjustment > 0 {
            // A recipient accepting an increase takes funds from the sender,
            // who has not signed this call — so their authorization is
            // required too.
            s.sender.require_auth();
            pull(
                &env,
                &s.token,
                &s.sender,
                adjustment,
                Branch::RateTopUpTransferFailed,
            )?;
        }
        // Effects: install the schedule, then the deposit it sums to, then
        // clear the offer. `withdrawn` never moves, so nothing already
        // claimed is re-priced or re-claimable.
        s.deposit = new_deposit;
        stream::put_stream(&env, &s);
        stream::put_rate_segments(&env, stream_id, &new_segments);
        if adjustment < 0 {
            let refund = -adjustment;
            push(
                &env,
                &s.token,
                &stream::muxed(&s.sender),
                refund,
                Branch::RateRefundFailed,
            )?;
        }
        Ok(RateChangeResult {
            owed,
            reserved,
            adjustment,
            deposit: new_deposit,
            effective_from: boundary,
        })
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Installs pre-validated rate segments on an active stream (used by stream-admin"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " when instantiating vesting schedule templates). Only the wired admin contract may call it."
    )]
    pub fn admin_set_rate_segments(
        env: Env,
        admin: Address,
        stream_id: u64,
        segments: Vec<RateSegment>,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        let wired = stream::admin_contract(&env).ok_or(StreamError::NotAuthorized)?;
        if admin != wired {
            return Err(StreamError::NotAuthorized);
        }
        admin.require_auth();

        let s = stream::get_stream(&env, stream_id)?;
        if s.status != StreamStatus::Active || s.withdrawn != 0 {
            return Err(StreamError::StreamNotActive);
        }
        if segments.is_empty() || segments.len() > streampay_types::MAX_RATE_SEGMENTS {
            return Err(StreamError::TooManyRateSegments);
        }
        let mut total: i128 = 0;
        let mut i: u32 = 0;
        while i < segments.len() {
            let seg = segments.get(i).ok_or(StreamError::MathOverflow)?;
            if seg.allocation < 0
                || seg.basis_seconds == 0
                || seg.end_time <= seg.start_time
                || seg.start_time < s.start_time
                || seg.end_time > s.end_time
            {
                return Err(StreamError::TemplateValidationFailed);
            }
            total = total
                .checked_add(seg.allocation)
                .ok_or(StreamError::MathOverflow)?;
            i += 1;
        }
        if total != s.deposit {
            return Err(StreamError::TemplateValidationFailed);
        }
        stream::put_rate_segments(&env, stream_id, &segments);
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Refunds `amount` of `token` from this contract's escrow to"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `recipient` (a scheduled-intent cancellation / expiry refund). Only"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the wired admin contract may call it."
    )]
    pub fn admin_refund_intent(
        env: Env,
        admin: Address,
        token: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        if amount > 0 {
            TokenClient::new(&env, &token).transfer(
                &env.current_contract_address(),
                stream::muxed(&recipient),
                &amount,
            );
        }
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Consumes a pre-split scheduled-intent record from core storage"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " and returns it to the wired admin contract for import (issue"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " #441 migration). Only the wired admin contract may call it."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The escrow stays in this contract; the record is deleted as it"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " is handed over, so an intent can be imported at most once and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " only while it is still `Pending`."
    )]
    pub fn admin_consume_legacy_intent(
        env: Env,
        admin: Address,
        intent_id: u64,
    ) -> Result<ScheduledIntent, StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let key = stream::DataKey::Intent(intent_id);
        let intent: ScheduledIntent = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or_else(|| surface::reject(Branch::IntentNotFound))?;
        if intent.status != IntentStatus::Pending {
            return Err(surface::reject(Branch::IntentNotPending));
        }
        env.storage().persistent().remove(&key);
        Ok(intent)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Pays `amount` of a stream's accrued balance to its recipient, on"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " behalf of a sponsor. Only the wired admin contract may call it (the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " sponsor-side validation — config, keys, nonce, budget, signatures —"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " already happened in the admin contract). Mirrors the stream half of"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the old `sponsored_withdraw`: the stream must be active, use the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " expected token, and pay the expected recipient, and the amount must"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " not exceed the oracle-resolved available balance."
    )]
    pub fn admin_sponsored_withdraw(
        env: Env,
        admin: Address,
        stream_id: u64,
        token: Address,
        recipient: Address,
        amount: i128,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let mut s = stream::get_stream(&env, stream_id)?;
        if s.status != StreamStatus::Active || s.token != token || recipient != s.recipient {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        if amount <= 0 {
            return Err(surface::reject(Branch::SponsoredWithdrawAmountNonPositive));
        }
        let resolved = oracle::resolve_stream_time(&env, stream_id, s.uses_oracle());
        let available = stream::available_amount_with_plan(&env, &s, resolved.timestamp)?;
        if amount > available {
            return Err(surface::reject(
                Branch::SponsoredWithdrawAmountExceedsAvailable,
            ));
        }
        s.withdrawn = s
            .withdrawn
            .checked_add(amount)
            .ok_or_else(|| surface::reject(Branch::PayoutOverflow))?;
        if s.withdrawn == s.deposit {
            s.status = StreamStatus::Depleted;
        }
        stream::put_stream(&env, &s);
        TokenClient::new(&env, &token).transfer(
            &env.current_contract_address(),
            stream::muxed(&s.recipient),
            &amount,
        );
        Ok(())
    }

    /// Closes the direct admin path once the admin contract is wired.
    /// Before wiring, the governor calls admin entry points directly
    /// (the pre-timelock behavior); after wiring, admin actions must
    /// arrive as executed proposals through `admin_apply`.
    fn require_direct_call(env: &Env) -> Result<(), StreamError> {
        if stream::is_admin_set(env) {
            return Err(surface::reject(Branch::GovernanceTimelockRequired));
        }
        Ok(())
    }

    // ------------------------------------------- emergency state migration
    // Issue #569: governed break-glass migration of all state to a fresh
    // contract instance, with Merkleized export/import proofs. See
    // `migration.rs` for the protocol. Authorization mirrors the rest of
    // the admin surface: once the two-key timelock (#119) is bootstrapped,
    // beginning an export or import is only possible as an executed
    // `GovernanceAction::BeginMigrationExport` /
    // `GovernanceAction::BeginMigrationImport` proposal; before bootstrap
    // the governor may begin directly, exactly like the other pre-timelock
    // admin paths.

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Begins an emergency migration export on this instance: opens"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the export session, writes page zero (the globals record) and"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " freezes the contract, so the snapshot is taken against still"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " state. Returns the export nonce.")]
    pub fn migration_begin_export(env: Env, caller: Address) -> Result<u64, StreamError> {
        if stream::is_admin_set(&env) {
            return Err(surface::reject(Branch::GovernanceTimelockRequired));
        }
        treasury::require_governor(&env, &caller)?;
        Self::apply_begin_migration_export(&env, &caller)
    }

    /// Shared body of the direct entry point and the governance dispatch:
    /// the session opens first, then the freeze lands through the same
    /// helper `set_frozen` uses, keeping one freeze audit trail.
    fn apply_begin_migration_export(env: &Env, actor: &Address) -> Result<u64, StreamError> {
        let nonce = migration::begin_export(env, actor)?;
        Self::apply_set_frozen(env, actor, true)?;
        Ok(nonce)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Appends one page of records to the open export. Permissionless:"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " every record is verified against this instance's own storage"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " before it is hashed in, so the caller transports state but"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " cannot author it. Returns the page index."
    )]
    pub fn migration_export_page(
        env: Env,
        records: Vec<MigrationRecord>,
    ) -> Result<u32, StreamError> {
        migration::export_page(&env, &records)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Finalizes the export and publishes its Merkle root on-chain."
    )]
    pub fn migration_finalize_export(env: Env) -> Result<BytesN<32>, StreamError> {
        migration::finalize_export(&env)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The export session published by this instance, if any. This is"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " the view a target instance reads cross-contract when it"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " begins an import.")]
    pub fn migration_export(env: Env) -> Option<ExportSession> {
        migration::export_session(&env)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The Merkle root of one exported page, if that page exists."
    )]
    pub fn migration_page_root(env: Env, page: u32) -> Option<BytesN<32>> {
        migration::page_root(&env, page)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The globals record (governor, fee rate, schema version, id"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " counters) as it stands now — the record an export carries as"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " page zero, exposed so an importing operator can assemble page"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " zero's import call.")]
    pub fn migration_globals(env: Env) -> MigrationGlobals {
        migration::current_globals(&env)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Begins a migration import into this (fresh) instance from"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " `source`: reads the source's published export cross-contract,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " commits this instance to its root and consumes that root"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " immediately, so it can never be replayed here. Returns the"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " committed root.")]
    pub fn migration_begin_import(
        env: Env,
        caller: Address,
        source: Address,
    ) -> Result<BytesN<32>, StreamError> {
        if stream::is_admin_set(&env) {
            return Err(surface::reject(Branch::GovernanceTimelockRequired));
        }
        treasury::require_governor(&env, &caller)?;
        Self::apply_begin_migration_import(&env, &caller, &source)
    }

    /// Shared body of the direct entry point and the governance dispatch:
    /// the session opens first, then the freeze lands through the same
    /// helper `set_frozen` uses. A frozen target cannot interleave its own
    /// activity with the import, and it stays frozen after finalization
    /// until governance unfreezes it for service.
    fn apply_begin_migration_import(
        env: &Env,
        actor: &Address,
        source: &Address,
    ) -> Result<BytesN<32>, StreamError> {
        let root = migration::begin_import(env, actor, source)?;
        Self::apply_set_frozen(env, actor, true)?;
        Ok(root)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Imports one page of a begun migration: the page root must bind"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " into the committed root and match the source's published page"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " root, and every record must prove against that page root,"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " before any record is written.")]
    pub fn migration_import_page(
        env: Env,
        page: u32,
        page_siblings: Vec<BytesN<32>>,
        records: Vec<MigrationRecord>,
        proofs: Vec<MigrationProof>,
    ) -> Result<(), StreamError> {
        migration::import_page(&env, page, &page_siblings, &records, &proofs)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Finalizes the import: asserts page, record and value"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " conservation against the exported snapshot and closes the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " migration. The instance stays frozen until governance"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " unfreezes it.")]
    pub fn migration_finalize_import(env: Env) -> Result<(), StreamError> {
        migration::finalize_import(&env)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " The import session on this instance, if any, with its progress"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " against the committed export.")]
    pub fn migration_import(env: Env) -> Option<ImportSession> {
        migration::import_session(&env)
    }

    // ----------------------------------------------------------- receivables
    pub fn set_receivables_config(
        env: Env,
        caller: Address,
        max_ltv_bps: u32,
        fee_bps: u32,
    ) -> Result<(), StreamError> {
        treasury::require_governor(&env, &caller)?;
        receivables::set_receivables_config(&env, max_ltv_bps, fee_bps)
    }

    pub fn get_receivables_config(env: Env) -> ReceivablesConfig {
        receivables::get_receivables_config(&env)
    }

    pub fn draw_advance(
        env: Env,
        stream_id: u64,
        lender: Address,
        amount: i128,
        repayment_bps: u32,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        receivables::draw_advance(&env, stream_id, lender, amount, repayment_bps)
    }

    pub fn repay_advance(
        env: Env,
        caller: Address,
        stream_id: u64,
        amount: i128,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        receivables::repay_advance(&env, caller, stream_id, amount)
    }

    pub fn get_advance(env: Env, stream_id: u64) -> Option<Advance> {
        receivables::get_advance(&env, stream_id)
    }

    // --------------------------------------------------- conditional streams
    // `register_condition` / `attest_condition` live in the admin contract
    // (issue #441). The admin validates the caller, the threshold, the
    // timeout and the quorum against these views, then applies the effect
    // through the setters below; the admin contract publishes the
    // `ConditionRegistered` / `ConditionMet` / `ConditionExpired` events.
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Applies a condition the admin contract validated: allocates a"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " condition id, stores the `Pending` condition and returns the id."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Only the wired admin contract may call this."
    )]
    pub fn admin_register_condition(
        env: Env,
        admin: Address,
        stream_id: u64,
        predicate: ConditionPredicate,
        publishers: Vec<Address>,
        threshold: u32,
        timeout: u64,
    ) -> Result<u64, StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        // The stream must exist; caller, threshold and timeout were validated
        // by the admin contract in this same invocation.
        let _s = stream::get_stream(&env, stream_id)?;
        if oracle::get_condition(&env, stream_id).is_some() {
            return Err(surface::reject(Branch::ConditionAlreadyRegistered));
        }
        if timeout <= env.ledger().timestamp() {
            return Err(surface::reject(Branch::ConditionExpired));
        }
        let condition_id = oracle::next_condition_id(&env);
        let condition = StreamCondition {
            condition_id,
            stream_id,
            predicate,
            publishers,
            threshold,
            timeout,
            status: ConditionStatus::Pending,
        };
        oracle::put_condition(&env, &condition);
        Ok(condition_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Applies an attestation the admin contract validated: stores the"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " publisher's attestation and sets the condition status the admin"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " computed (`Pending`, `Met` or `Expired`). Only the wired admin"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " contract may call this.")]
    pub fn admin_record_attestation(
        env: Env,
        admin: Address,
        stream_id: u64,
        publisher: Address,
        attestation: ConditionPredicate,
        new_status: ConditionStatus,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let mut condition = oracle::get_condition(&env, stream_id)
            .ok_or_else(|| surface::reject(Branch::ConditionNotFound))?;
        oracle::put_attestation(&env, stream_id, &publisher, &attestation);
        condition.status = new_status;
        oracle::put_condition(&env, &condition);
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Marks a stream's condition `Expired` (its timeout passed while an"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " attestation was attempted). Only the wired admin contract may call"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " this.")]
    pub fn admin_expire_condition(
        env: Env,
        admin: Address,
        stream_id: u64,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let mut condition = oracle::get_condition(&env, stream_id)
            .ok_or_else(|| surface::reject(Branch::ConditionNotFound))?;
        condition.status = ConditionStatus::Expired;
        oracle::put_condition(&env, &condition);
        Ok(())
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " One publisher's attestation for a stream's condition, if recorded."
    )]
    pub fn get_condition_attestation(
        env: Env,
        stream_id: u64,
        publisher: Address,
    ) -> Option<ConditionAttestation> {
        oracle::get_condition_attestation(&env, stream_id, publisher)
    }

    pub fn get_condition(env: Env, stream_id: u64) -> Option<StreamCondition> {
        oracle::get_condition(&env, stream_id)
    }

    pub fn is_release_gated(env: Env, stream_id: u64) -> bool {
        oracle::is_release_gated(&env, stream_id)
    }

    // ------------------------------------------------------ stream templates
    pub fn approve_template(
        env: Env,
        caller: Address,
        template_id: u32,
        version: u32,
        template: StreamTemplate,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        templates::approve_template(&env, caller, template_id, version, template)
    }

    pub fn instantiate_template(
        env: Env,
        template_id: u32,
        version: u32,
        sender: Address,
        recipient: Address,
        deposit: i128,
        start_time: u64,
    ) -> Result<u64, StreamError> {
        Self::require_not_frozen(&env)?;
        let template = templates::get_template(&env, template_id, version)
            .ok_or_else(|| surface::reject(Branch::TemplateNotFound))?;
        if templates::is_template_deprecated(&env, template_id, version) {
            return Err(surface::reject(Branch::TemplateValidationFailed));
        }

        if deposit < template.min_deposit || deposit > template.max_deposit {
            return Err(surface::reject(Branch::TemplateValidationFailed));
        }

        let now = env.ledger().timestamp();
        let effective_start = if start_time == 0 { now } else { start_time };
        let end_time = effective_start
            .checked_add(template.duration)
            .ok_or_else(|| surface::reject(Branch::CreateDurationTooLong))?;

        let stream_id = Self::create_stream_with_oracle(
            env.clone(),
            sender.clone(),
            recipient.clone(),
            template.token.clone(),
            deposit,
            effective_start,
            end_time,
            template.cancelable,
            template.use_oracle,
        )?;

        templates::record_lineage(&env, stream_id, template_id, version);

        #[cfg(test)]
        cei_trace::record("event TemplateInstantiated");
        TemplateInstantiated {
            template_id,
            version,
            stream_id,
            sender,
            recipient,
            deposit,
        }
        .publish(&env);

        Ok(stream_id)
    }

    pub fn get_template(env: Env, template_id: u32, version: u32) -> Option<StreamTemplate> {
        templates::get_template(&env, template_id, version)
    }

    pub fn get_stream_lineage(env: Env, stream_id: u64) -> Option<TemplateLineage> {
        templates::get_stream_lineage(&env, stream_id)
    }

    // --------------------------------------------------------- stream rate swaps
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Proposes a two-party stream rate swap linking `leg_a_id` and `leg_b_id`."
    )]
    pub fn propose_swap(
        env: Env,
        caller: Address,
        leg_a_id: u64,
        leg_b_id: u64,
    ) -> Result<u64, StreamError> {
        Self::require_not_frozen(&env)?;
        swaps::propose_swap(&env, &caller, leg_a_id, leg_b_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Counterparty accepts and executes a proposed stream rate swap."
    )]
    pub fn accept_swap(env: Env, caller: Address, swap_id: u64) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        swaps::accept_swap(&env, &caller, swap_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Cancels a pending stream rate swap proposal."
    )]
    pub fn cancel_swap_proposal(
        env: Env,
        caller: Address,
        swap_id: u64,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        swaps::cancel_swap_proposal(&env, &caller, swap_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Net-settles the accrued difference between the two swap legs."
    )]
    pub fn settle_swap(
        env: Env,
        caller: Address,
        swap_id: u64,
    ) -> Result<(i128, i128), StreamError> {
        Self::require_not_frozen(&env)?;
        swaps::settle_swap(&env, &caller, swap_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Unwinds a stream rate swap and restores original routing."
    )]
    pub fn unwind_swap(env: Env, caller: Address, swap_id: u64) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        swaps::unwind_swap(&env, &caller, swap_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Reads a stream rate swap record by id."
    )]
    pub fn get_swap(env: Env, swap_id: u64) -> Option<streampay_types::StreamSwap> {
        swaps::get_swap(&env, swap_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Returns the swap id linked to `stream_id`, if any."
    )]
    pub fn get_stream_swap_id(env: Env, stream_id: u64) -> Option<u64> {
        swaps::get_stream_swap_id(&env, stream_id)
    }

    pub fn is_template_deprecated(env: Env, template_id: u32, version: u32) -> bool {
        templates::is_template_deprecated(&env, template_id, version)
    }

    pub fn admin_set_template_deprecated(
        env: Env,
        admin: Address,
        template_id: u32,
        version: u32,
        deprecated: bool,
    ) -> Result<(), StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        templates::set_template_deprecated(&env, template_id, version, deprecated);
        Ok(())
    }

    // ------------------------------------------------------ integrator hooks
    pub fn register_hook(
        env: Env,
        caller: Address,
        stream_id: u64,
        event_class: HookEventClass,
        callback_contract: Address,
        selector: Symbol,
        failure_policy: HookFailurePolicy,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        hooks::register_hook(
            &env,
            caller,
            stream_id,
            event_class,
            callback_contract,
            selector,
            failure_policy,
        )
    }

    pub fn unregister_hook(
        env: Env,
        caller: Address,
        stream_id: u64,
        event_class: HookEventClass,
    ) -> Result<(), StreamError> {
        Self::require_not_frozen(&env)?;
        hooks::unregister_hook(&env, caller, stream_id, event_class)
    }

    pub fn get_hook(env: Env, stream_id: u64, event_class: HookEventClass) -> Option<StreamHook> {
        hooks::get_hook(&env, stream_id, event_class)
    }
    // ------------------------------------------------- dust economics (#78)
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Permissionlessly removes a finished stream's storage (#78)."
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = "")]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Anyone may call it; no authorization is required and no tokens move. It"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " succeeds only when the stream is `Depleted` or `Cancelled`, the ledger"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " clock is at or past `end_time + SWEEP_GRACE_SECONDS`, and nothing"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " encumbers it; otherwise it returns [`StreamError::StreamNotSweepable`]."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Returns the number of persistent entries deleted and emits [`StreamSwept`]."
    )]
    pub fn sweep_stream(env: Env, stream_id: u64) -> Result<u32, StreamError> {
        Self::require_not_frozen(&env)?;
        let s = stream::get_stream(&env, stream_id)?;
        if let Some(branch) = dust::sweep_blocker(&env, &s, env.ledger().timestamp()) {
            return Err(surface::reject(branch));
        }
        let refund_target = stream::refund_target(&env, &s);
        // Reputation (#574): before the stream's record and index entries
        // disappear, fold its completion contribution (if any) into the
        // parties' stored records so the score survives reclamation.
        reputation::archive_completion(&env, &s);
        let entries_removed = dust::remove_footprint(&env, &s);

        #[cfg(test)]
        cei_trace::record("event StreamSwept");
        StreamSwept {
            stream_id,
            refund_target,
            depleted: s.status == StreamStatus::Depleted,
            entries_removed,
        }
        .publish(&env);
        Ok(entries_removed)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Whether [`Self::sweep_stream`] would succeed for `stream_id` right now."
    )]
    pub fn is_sweepable(env: Env, stream_id: u64) -> bool {
        stream::get_stream(&env, stream_id)
            .is_ok_and(|s| dust::sweep_blocker(&env, &s, env.ledger().timestamp()).is_none())
    }

    // ------------------------------------------------------------ stream lineage
    // `split_stream` / `merge_streams` live in the admin contract
    // (issue #441). The admin reads the stream through `lineage_input`,
    // plans the split/merge with the lineage math (now in stream-admin),
    // authorizes the caller, then applies the effect through the setters
    // below; the admin contract publishes the `SplitStream` / `MergeStream`
    // events.
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Everything the admin contract needs to plan a split or a merge of"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " one stream: the stream, its rate schedule, the oracle-resolved"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " boundary (clamped to the stream's start) and the next stream id."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Refuses anything that is not a plain, active, unencumbered stream."
    )]
    pub fn lineage_input(env: Env, stream_id: u64) -> Result<LineageInput, StreamError> {
        if hooks::is_stream_locked(&env, stream_id) {
            return Err(surface::reject(Branch::HookReentrancyBlocked));
        }
        let s = stream::get_stream(&env, stream_id)?;
        if s.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        let encumbered = stream::get_paused_at(&env, stream_id).is_some()
            || dispute::get_dispute_opt(&env, stream_id).is_some()
            || stream::is_transfer_pending(&env, stream_id)
            || receivables::get_advance(&env, stream_id).is_some_and(|a| a.repaid < a.total_owed)
            || oracle::is_release_gated(&env, stream_id)
            || [
                HookEventClass::Withdraw,
                HookEventClass::Cancel,
                HookEventClass::Complete,
            ]
            .into_iter()
            .any(|class| hooks::get_hook(&env, stream_id, class).is_some());
        if encumbered {
            return Err(surface::reject(Branch::LineageStreamEncumbered));
        }
        let segments = stream::get_rate_segments(&env, stream_id);
        let resolved = oracle::resolve_stream_time(&env, stream_id, s.uses_oracle()).timestamp;
        let resolved_now = resolved.max(s.start_time);
        let next_stream_id = stream::peek_stream_id(&env);
        Ok(LineageInput {
            stream: s,
            segments,
            resolved_now,
            next_stream_id,
        })
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Applies a split the admin contract planned: reserves two stream ids,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " retires the parent (`Cancelled`, no payout) and persists the two"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " children with the reserved ids (the ids carried in the children are"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " ignored on apply). Returns `[first_child_id, second_child_id]`."
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Only the wired admin contract may call this."
    )]
    pub fn admin_apply_lineage_split(
        env: Env,
        admin: Address,
        parent_id: u64,
        first: LineageChild,
        second: LineageChild,
    ) -> Result<Vec<u64>, StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let parent = stream::get_stream(&env, parent_id)?;
        if parent.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        let first_id = stream::reserve_stream_ids(&env, 2)?;
        let second_id = first_id.checked_add(1).ok_or(StreamError::MathOverflow)?;
        let mut first_stream = first.stream;
        first_stream.id = first_id;
        let mut second_stream = second.stream;
        second_stream.id = second_id;
        let first = lineage::Planned {
            stream: first_stream,
            segments: first.segments,
        };
        let second = lineage::Planned {
            stream: second_stream,
            segments: second.segments,
        };
        Self::retire_lineage_parent(&env, &parent);
        Self::persist_lineage_child(&env, &first, &parent);
        Self::persist_lineage_child(&env, &second, &parent);
        lineage::record_lineage(&env, &[parent_id], &[first_id, second_id]);
        Ok(soroban_sdk::vec![&env, first_id, second_id])
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Applies a merge the admin contract planned: reserves one stream id,"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " retires both parents (`Cancelled`, no payout) and persists the merged"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " child with the reserved id (the id carried in the child is ignored on"
    )]
    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " apply). Returns the merged stream id. Only the wired admin contract"
    )]
    #[cfg_attr(not(target_family = "wasm"), doc = " may call this.")]
    pub fn admin_apply_lineage_merge(
        env: Env,
        admin: Address,
        first_id: u64,
        second_id: u64,
        merged: LineageChild,
    ) -> Result<u64, StreamError> {
        let wired = stream::admin_contract(&env)
            .ok_or_else(|| surface::reject(Branch::AdminApplyNotAdmin))?;
        if admin != wired {
            return Err(surface::reject(Branch::AdminApplyNotAdmin));
        }
        admin.require_auth();
        let first = stream::get_stream(&env, first_id)?;
        let second = stream::get_stream(&env, second_id)?;
        if first.status != StreamStatus::Active || second.status != StreamStatus::Active {
            return Err(surface::reject(Branch::StreamNotActive));
        }
        let merged_id = stream::reserve_stream_ids(&env, 1)?;
        let mut merged_stream = merged.stream;
        merged_stream.id = merged_id;
        let merged = lineage::Planned {
            stream: merged_stream,
            segments: merged.segments,
        };
        Self::retire_lineage_parent(&env, &first);
        Self::retire_lineage_parent(&env, &second);
        Self::persist_lineage_child(&env, &merged, &first);
        lineage::record_lineage(&env, &[first_id, second_id], &[merged_id]);
        Ok(merged_id)
    }

    #[cfg_attr(
        not(target_family = "wasm"),
        doc = " Split/merge lineage of a stream, if it was ever split, merged or created by one."
    )]
    pub fn split_merge_lineage(env: Env, stream_id: u64) -> Option<StreamLineage> {
        lineage::get_lineage(&env, stream_id)
    }

    /// Ends a parent: `Cancelled`, with no payout (its value moved to children).
    fn retire_lineage_parent(env: &Env, parent: &Stream) {
        let mut retired = parent.clone();
        retired.status = StreamStatus::Cancelled;
        stream::put_stream(env, &retired);
    }

    /// Persists a lineage child, its schedule, refund target and index entries.
    fn persist_lineage_child(env: &Env, child: &lineage::Planned, parent: &Stream) {
        stream::put_stream(env, &child.stream);
        stream::put_rate_segments(env, child.stream.id, &child.segments);
        let target = stream::refund_target(env, parent);
        if target != child.stream.sender {
            stream::put_refund_target(env, child.stream.id, &target);
        }
        stream::index_stream(env, &child.stream);
    }
}
