# Spec changelog

Historical output of `sdks/generator/spec_changelog.py` between consecutive
revisions of `sdks/spec/streampay.spec.json`, newest first. Each entry shows
the exact Markdown the tool emits for that revision pair.

Initial spec revision: `14d875bc` (2026-10-17).

## 2026-12-15 — `50b10cfd` (from `1b9cf616`)

Split the streaming-payments contract into core + stream-admin (#767)

```markdown
# Spec changelog

## Methods

### Added

- `admin_apply` — additive: method added
- `admin_apply_lineage_merge` — additive: method added
- `admin_apply_lineage_split` — additive: method added
- `admin_apply_ownership_transfer` — additive: method added
- `admin_apply_rate_change` — additive: method added
- `admin_apply_sender_transfer` — additive: method added
- `admin_consume_legacy_intent` — additive: method added
- `admin_dispute_expire` — additive: method added
- `admin_dispute_raise` — additive: method added
- `admin_dispute_resolve` — additive: method added
- `admin_expire_condition` — additive: method added
- `admin_persist_stream` — additive: method added
- `admin_policy_apply_asset` — additive: method added
- `admin_record_attestation` — additive: method added
- `admin_refund_intent` — additive: method added
- `admin_register_condition` — additive: method added
- `admin_set_transfer_pending` — additive: method added
- `admin_sponsored_withdraw` — additive: method added
- `admin_submit_oracle_time` — additive: method added
- `admin_withdraw_one` — additive: method added
- `core_contract` — additive: method added
- `dispute_count` — additive: method added
- `get_condition_attestation` — additive: method added
- `governor` — additive: method added
- `import_legacy_intent` — additive: method added
- `lineage_input` — additive: method added
- `set_admin_contract` — additive: method added

### Removed

- `withdraw_all` — breaking: method removed

### Changed

- `get_condition` — breaking: mutating flag changed from True to False
- `is_release_gated` — breaking: mutating flag changed from True to False
- `policy_init` — breaking: argument added: admin
- `set_stream_policy` — breaking: argument 2 renamed from policy to new_policy

## Types

### Added

- `AdminAction` — additive: union added
- `ConditionAttestation` — additive: struct added
- `LineageChild` — additive: struct added
- `LineageInput` — additive: struct added
- `RateChangeResult` — additive: struct added

### Removed

- `AssetTransfer` — breaking: struct removed
- `ClaimFailure` — breaking: struct removed
- `PageBounds` — breaking: struct removed
- `WithdrawAllResult` — breaking: struct removed

## Constants

### Added

- `MIN_STREAM_DEPOSIT` — additive: constant added
- `TTL_EXTEND_LEDGERS` — additive: constant added
- `TTL_THRESHOLD_LEDGERS` — additive: constant added
```

## 2026-11-28 — `1b9cf616` (from `8e74f4a1`)

fix(sdks): refresh generated artifacts for batch stream events

```markdown
# Spec changelog

No changes.
```

## 2026-11-28 — `8e74f4a1` (from `7903f505`)

feat(contract): emergency state migration to a new contract instance

```markdown
# Spec changelog

## Methods

### Added

- `migration_begin_export` — additive: method added
- `migration_begin_import` — additive: method added
- `migration_export` — additive: method added
- `migration_export_page` — additive: method added
- `migration_finalize_export` — additive: method added
- `migration_finalize_import` — additive: method added
- `migration_globals` — additive: method added
- `migration_import` — additive: method added
- `migration_import_page` — additive: method added
- `migration_page_root` — additive: method added

## Types

### Added

- `ExportPhase` — additive: enum added
- `ExportSession` — additive: struct added
- `ImportPhase` — additive: enum added
- `ImportSession` — additive: struct added
- `MigrationGlobals` — additive: struct added
- `MigrationProof` — additive: struct added
- `MigrationRecord` — additive: union added
- `StreamFeeRecord` — additive: struct added
- `Treasury` — additive: struct added

### Changed

- `GovernanceAction` — additive: union case BeginMigrationExport added to GovernanceAction
- `GovernanceAction` — additive: union case BeginMigrationImport added to GovernanceAction

## Events

### Added

- `MigrationExported` — additive: event added
- `MigrationFinalized` — additive: event added
- `MigrationImported` — additive: event added

## Constants

### Added

- `MAX_MIGRATION_PAGE_RECORDS` — additive: constant added
```

## 2026-11-28 — `7903f505` (from `c3447452`)

feat(contract): on-chain stream reputation score

```markdown
# Spec changelog

## Methods

### Added

- `get_reputation` — additive: method added
- `reputation_score` — additive: method added

## Types

### Added

- `ReputationRecord` — additive: struct added
- `ReputationView` — additive: struct added

## Events

### Added

- `ReputationUpdated` — additive: event added

## Constants

### Added

- `COMPLETION_POINTS_CAP` — additive: constant added
- `DECAY_WINDOW_SECONDS` — additive: constant added
- `DISPUTE_WON_POINTS_CAP` — additive: constant added
- `MAX_DERIVATION_SCAN` — additive: constant added
- `MAX_SCORE` — additive: constant added
- `POINTS_PER_COMPLETION` — additive: constant added
- `POINTS_PER_DISPUTE_LOST` — additive: constant added
- `POINTS_PER_DISPUTE_WON` — additive: constant added
- `POINTS_PER_REFILLED_COMPLETION` — additive: constant added
- `REFILL_POINTS_CAP` — additive: constant added
```

## 2026-11-28 — `c3447452` (from `3b411cf1`)

feat(contract): atomic stream creation + NFT mint (part 2)

```markdown
# Spec changelog

## Methods

### Added

- `create_stream_with_nft` — additive: method added
- `stream_nft_link` — additive: method added

## Events

### Added

- `StreamNftLinkFailed` — additive: event added
- `StreamNftMinted` — additive: event added
```

## 2026-11-26 — `3b411cf1` (from `abf1b7a7`)

Merge origin/main into feat/split-merge-streams

```markdown
# Spec changelog

## Methods

### Added

- `merge_streams` — additive: method added
- `split_merge_lineage` — additive: method added
- `split_stream` — additive: method added

## Types

### Added

- `StreamLineage` — additive: struct added

## Events

### Added

- `MergeStream` — additive: event added
- `SplitStream` — additive: event added
```

## 2026-11-26 — `abf1b7a7` (from `ada7f910`)

fix: regenerate SDK spec, clients and vectors for the dust-economics surface

```markdown
# Spec changelog

## Methods

### Added

- `is_sweepable` — additive: method added
- `sweep_stream` — additive: method added

## Events

### Added

- `StreamSwept` — additive: event added

## Constants

### Added

- `MIN_CLAIM_AMOUNT` — additive: constant added
- `SWEEP_GRACE_SECONDS` — additive: constant added
```

## 2026-11-24 — `ada7f910` (from `fa37c898`)

fix(contract): drop the session-key and commit-reveal surfaces that overflow the code limit

```markdown
# Spec changelog

## Methods

### Removed

- `agent_status` — breaking: method removed
- `authorize_agent` — breaking: method removed
- `commit_claim` — breaking: method removed
- `expire_reveal` — breaking: method removed
- `get_claim_commitment` — breaking: method removed
- `reveal_claim` — breaking: method removed
- `revoke_agent` — breaking: method removed
- `withdraw_delegated` — breaking: method removed

## Types

### Removed

- `AgentCapState` — breaking: struct removed
- `AgentConfig` — breaking: struct removed
- `AgentStatus` — breaking: struct removed
- `ClaimCommitment` — breaking: struct removed

## Events

### Removed

- `AgentAuthorized` — breaking: event removed
- `AgentRevoked` — breaking: event removed
- `ClaimCommitted` — breaking: event removed
- `ClaimExpired` — breaking: event removed
- `ClaimRevealed` — breaking: event removed
```

## 2026-11-24 — `fa37c898` (from `95d6efe1`)

chore(regen): refresh every derived artifact from the repaired tree

```markdown
# Spec changelog

## Methods

### Removed

- `get_session_policy` — breaking: method removed

### Changed

- `agent_status` — breaking: mutating flag changed from True to False
- `authorize_agent` — breaking: argument 0 renamed from recipient to stream_id
- `revoke_agent` — breaking: argument 0 renamed from recipient to stream_id
- `withdraw_delegated` — breaking: argument 0 renamed from agent to stream_id

## Types

### Removed

- `SessionKeyPolicy` — breaking: struct removed

## Events

### Added

- `ClaimCommitted` — additive: event added
- `ClaimExpired` — additive: event added
- `ClaimRevealed` — additive: event added
```

## 2026-11-23 — `95d6efe1` (from `94538ce0`)

Merge branch 'main' into feat/bilal-wave-92-89-65-56

```markdown
# Spec changelog

## Methods

### Added

- `agent_status` — additive: method added

## Types

### Added

- `AgentCapState` — additive: struct added
- `AgentConfig` — additive: struct added
- `AgentStatus` — additive: struct added

## Events

### Added

- `AgentAuthorized` — additive: event added
- `AgentRevoked` — additive: event added
```

## 2026-11-23 — `94538ce0` (from `ccd2391f`)

style(contracts,sdks): format rust code and sync contract spec surface (#92, #89, #65, #56)

```markdown
# Spec changelog

## Methods

### Added

- `commit_claim` — additive: method added
- `expire_reveal` — additive: method added
- `get_claim_commitment` — additive: method added
- `get_session_policy` — additive: method added
- `reveal_claim` — additive: method added

### Removed

- `agent_status` — breaking: method removed

### Changed

- `authorize_agent` — breaking: argument 0 renamed from stream_id to recipient
- `revoke_agent` — breaking: argument 0 renamed from stream_id to recipient
- `withdraw_delegated` — breaking: argument 0 renamed from stream_id to agent

## Types

### Added

- `ClaimCommitment` — additive: struct added
- `SessionKeyPolicy` — additive: struct added

### Removed

- `AgentCapState` — breaking: struct removed
- `AgentConfig` — breaking: struct removed
- `AgentStatus` — breaking: struct removed

## Events

### Removed

- `AgentAuthorized` — breaking: event removed
- `AgentRevoked` — breaking: event removed
```

## 2026-11-22 — `ccd2391f` (from `2fc178c2`)

chore(regen): refresh generated surface, catalog, events and SDK artifacts

```markdown
# Spec changelog

## Methods

### Added

- `agent_status` — additive: method added
- `authorize_agent` — additive: method added
- `revoke_agent` — additive: method added
- `withdraw_delegated` — additive: method added

## Types

### Added

- `AgentCapState` — additive: struct added
- `AgentConfig` — additive: struct added
- `AgentStatus` — additive: struct added

## Events

### Added

- `AgentAuthorized` — additive: event added
- `AgentRevoked` — additive: event added
```

## 2026-11-20 — `2fc178c2` (from `8f7059df`)

chore(ci): regenerate derived artifacts and set wasm gates for #620

```markdown
# Spec changelog

## Methods

### Added

- `approve_template` — additive: method added
- `attest_condition` — additive: method added
- `draw_advance` — additive: method added
- `get_advance` — additive: method added
- `get_condition` — additive: method added
- `get_hook` — additive: method added
- `get_receivables_config` — additive: method added
- `get_stream_lineage` — additive: method added
- `get_template` — additive: method added
- `instantiate_template` — additive: method added
- `is_release_gated` — additive: method added
- `register_condition` — additive: method added
- `register_hook` — additive: method added
- `repay_advance` — additive: method added
- `set_receivables_config` — additive: method added
- `unregister_hook` — additive: method added

## Types

### Added

- `Advance` — additive: struct added
- `ConditionPredicate` — additive: union added
- `ConditionStatus` — additive: enum added
- `HookEventClass` — additive: enum added
- `HookFailurePolicy` — additive: enum added
- `ReceivablesConfig` — additive: struct added
- `StreamCondition` — additive: struct added
- `StreamHook` — additive: struct added
- `StreamTemplate` — additive: struct added
- `TemplateLineage` — additive: struct added

## Events

### Added

- `AdvanceDrawn` — additive: event added
- `AdvanceLiquidated` — additive: event added
- `AdvanceRepaid` — additive: event added
- `ConditionExpired` — additive: event added
- `ConditionMet` — additive: event added
- `ConditionRegistered` — additive: event added
- `HookFailed` — additive: event added
- `HookInvoked` — additive: event added
- `HookRegistered` — additive: event added
- `TemplateApproved` — additive: event added
- `TemplateInstantiated` — additive: event added

## Constants

### Added

- `DEFAULT_MAX_LTV_BPS` — additive: constant added
```

## 2026-10-27 — `8f7059df` (from `b0039b23`)

chore(sdks): regenerate spec, clients and conformance vectors for withdraw_all

```markdown
# Spec changelog

## Methods

### Added

- `withdraw_all` — additive: method added

## Types

### Added

- `AssetTransfer` — additive: struct added
- `ClaimFailure` — additive: struct added
- `PageBounds` — additive: struct added
- `WithdrawAllResult` — additive: struct added
```

## 2026-10-26 — `b0039b23` (from `e934e505`)

fix(sdks): model data-carrying enums and re-derive the spec for current main

```markdown
# Spec changelog

## Methods

### Added

- `accept_rate_change` — additive: method added
- `accept_sender_transfer` — additive: method added
- `cancel_rate_change` — additive: method added
- `create_stream_with_refund` — additive: method added
- `expire_dispute` — additive: method added
- `expire_sender_transfer` — additive: method added
- `get_dispute` — additive: method added
- `governance_bootstrap` — additive: method added
- `governance_execute` — additive: method added
- `governance_is_initialized` — additive: method added
- `governance_proposal` — additive: method added
- `governance_proposal_count` — additive: method added
- `governance_propose` — additive: method added
- `governance_sign` — additive: method added
- `governance_signers` — additive: method added
- `governance_veto` — additive: method added
- `governance_veto_window` — additive: method added
- `migrate_stream_version` — additive: method added
- `pause_stream` — additive: method added
- `pending_rate_change` — additive: method added
- `pending_sender_transfer` — additive: method added
- `propose_rate_change` — additive: method added
- `propose_sender_transfer` — additive: method added
- `raise_dispute` — additive: method added
- `rate_segments` — additive: method added
- `refund_target` — additive: method added
- `required_dispute_bond` — additive: method added
- `resolve_dispute` — additive: method added
- `resume_stream` — additive: method added
- `sender_history` — additive: method added
- `set_refund_target` — additive: method added
- `stream_record_version` — additive: method added
- `withdraw_many` — additive: method added

## Types

### Added

- `Dispute` — additive: struct added
- `GovernanceAction` — additive: union added
- `PendingRateChange` — additive: struct added
- `PendingSenderTransfer` — additive: struct added
- `Proposal` — additive: struct added
- `RateSegment` — additive: struct added
- `SenderHistory` — additive: struct added
- `SenderTransferRecord` — additive: struct added
- `StreamVersionReport` — additive: struct added
- `WithdrawEntry` — additive: struct added
- `WithdrawOutcome` — additive: struct added

### Changed

- `IntentStatus` — breaking: enum encoding changed from None to symbol
- `IntentStatus` — breaking: enum case Cancelled value changed in IntentStatus
- `IntentStatus` — breaking: enum case Executed value changed in IntentStatus
- `IntentStatus` — breaking: enum case Expired value changed in IntentStatus
- `IntentStatus` — breaking: enum case Pending value changed in IntentStatus
- `OwnershipRole` — breaking: enum encoding changed from None to symbol
- `OwnershipRole` — breaking: enum case Recipient value changed in OwnershipRole
- `OwnershipRole` — breaking: enum case Sender value changed in OwnershipRole
- `StreamStatus` — breaking: enum encoding changed from None to symbol
- `StreamStatus` — breaking: enum case Active value changed in StreamStatus
- `StreamStatus` — breaking: enum case Cancelled value changed in StreamStatus
- `StreamStatus` — breaking: enum case Depleted value changed in StreamStatus

## Fields

### Changed

- `Stream.use_oracle` — breaking: field Stream.use_oracle type changed from bool to {'option': 'bool'}

## Events

### Added

- `BatchWithdrawSummary` — additive: event added
- `DisputeExpired` — additive: event added
- `DisputeRaised` — additive: event added
- `DisputeResolved` — additive: event added
- `GovernanceActionExecuted` — additive: event added
- `GovernanceActionProposed` — additive: event added
- `GovernanceActionSigned` — additive: event added
- `GovernanceActionVetoed` — additive: event added
- `GovernanceSignersSet` — additive: event added
- `RateChangeAccepted` — additive: event added
- `RateChangeProposed` — additive: event added
- `SenderTransferExpired` — additive: event added
- `SenderTransferProposed` — additive: event added
- `SenderTransferred` — additive: event added
- `StreamPaused` — additive: event added
- `StreamRecordMigrated` — additive: event added
- `StreamRefundTargetChanged` — additive: event added
- `StreamResumed` — additive: event added

## Constants

### Added

- `DEFAULT_VETO_WINDOW_SECONDS` — additive: constant added
- `DISPUTE_TIMEOUT_SECONDS` — additive: constant added
- `MAX_RATE_SEGMENTS` — additive: constant added
- `MAX_SIGNERS` — additive: constant added
- `MAX_WITHDRAW_BATCH` — additive: constant added
- `MIN_DISPUTE_BOND` — additive: constant added
- `MIN_VETO_WINDOW_SECONDS` — additive: constant added
- `RATE_PROPOSAL_TTL_SECONDS` — additive: constant added
- `REQUIRED_SIGNATURES` — additive: constant added
- `ROTATION_WINDOW_MULTIPLIER` — additive: constant added
- `STREAM_RECORD_VERSION_V1` — additive: constant added
- `STREAM_RECORD_VERSION_V2` — additive: constant added
```

## 2026-10-22 — `e934e505` (from `14d875bc`)

refactor(sdks): derive the contract spec from the contract surface

```markdown
# Spec changelog

## Methods

### Added

- `accept_governor` — additive: method added
- `accept_ownership_transfer` — additive: method added
- `beneficiary_spend` — additive: method added
- `cancel_ownership_transfer` — additive: method added
- `cancel_scheduled` — additive: method added
- `cancel_upgrade` — additive: method added
- `create_stream_with_oracle` — additive: method added
- `create_streams` — additive: method added
- `create_streams_batch` — additive: method added
- `enroll_beneficiary` — additive: method added
- `execute_scheduled` — additive: method added
- `execute_upgrade` — additive: method added
- `get_beneficiary_public_key` — additive: method added
- `get_intent` — additive: method added
- `get_sponsor` — additive: method added
- `get_stream_policy` — additive: method added
- `is_frozen` — additive: method added
- `migrate_storage` — additive: method added
- `migration_progress` — additive: method added
- `nominate_governor` — additive: method added
- `oracle_config` — additive: method added
- `oracle_report` — additive: method added
- `pending_ownership_transfer` — additive: method added
- `pending_upgrade` — additive: method added
- `policy_accept_handoff` — additive: method added
- `policy_admin` — additive: method added
- `policy_cancel_handoff` — additive: method added
- `policy_execute_asset` — additive: method added
- `policy_get_queued_asset` — additive: method added
- `policy_init` — additive: method added
- `policy_is_asset_allowed` — additive: method added
- `policy_pending_admin` — additive: method added
- `policy_propose_asset` — additive: method added
- `policy_propose_handoff` — additive: method added
- `policy_set_timelock_delay` — additive: method added
- `policy_timelock_delay` — additive: method added
- `propose_ownership_transfer` — additive: method added
- `propose_upgrade` — additive: method added
- `reclaim_expired` — additive: method added
- `register_sponsor` — additive: method added
- `resolve_time` — additive: method added
- `rotate_operator_key` — additive: method added
- `schedule_stream` — additive: method added
- `schema_version` — additive: method added
- `sender_intents` — additive: method added
- `set_fee_bps` — additive: method added
- `set_frozen` — additive: method added
- `set_oracle_config` — additive: method added
- `set_sponsor_active` — additive: method added
- `set_stream_policy` — additive: method added
- `sponsor_period_spend` — additive: method added
- `sponsored_withdraw` — additive: method added
- `stream_fee` — additive: method added
- `submit_oracle_time` — additive: method added
- `total_streams` — additive: method added
- `treasury_status` — additive: method added
- `verify_treasury` — additive: method added
- `withdraw_treasury` — additive: method added

## Types

### Added

- `BatchEntry` — additive: struct added
- `FeeScan` — additive: struct added
- `IntentStatus` — additive: enum added
- `MigrationStatus` — additive: struct added
- `OracleConfig` — additive: struct added
- `OracleReport` — additive: struct added
- `OwnershipRole` — additive: enum added
- `PendingOwnership` — additive: struct added
- `PendingUpgrade` — additive: struct added
- `PeriodSpend` — additive: struct added
- `QueuedAssetChange` — additive: struct added
- `ResolvedTime` — additive: struct added
- `ScheduledIntent` — additive: struct added
- `SponsorConfig` — additive: struct added
- `StreamInput` — additive: struct added
- `StreamPolicy` — additive: struct added
- `TreasuryStatus` — additive: struct added

### Changed

- `StreamStatus` — breaking: enum changed

## Fields

### Added

- `Stream.use_oracle` — breaking: required field added to Stream

## Events

### Added

- `BeneficiaryEnrolled` — additive: event added
- `ContractFrozenStateChanged` — additive: event added
- `ContractUpgraded` — additive: event added
- `FeeCharged` — additive: event added
- `FeeWithdrawn` — additive: event added
- `OperatorKeyRotated` — additive: event added
- `OracleConfigUpdated` — additive: event added
- `OracleStaleFallback` — additive: event added
- `OracleTimeReported` — additive: event added
- `OwnershipAccepted` — additive: event added
- `OwnershipProposed` — additive: event added
- `PolicyAssetExecuted` — additive: event added
- `PolicyAssetQueued` — additive: event added
- `PolicyHandoffAccepted` — additive: event added
- `PolicyHandoffCancelled` — additive: event added
- `PolicyHandoffProposed` — additive: event added
- `PolicyInitialized` — additive: event added
- `ScheduledIntentCancelled` — additive: event added
- `ScheduledIntentExpired` — additive: event added
- `ScheduledStreamExecuted` — additive: event added
- `SponsorActiveSet` — additive: event added
- `SponsorClaim` — additive: event added
- `SponsorRegistered` — additive: event added
- `StorageMigrated` — additive: event added
- `StreamPolicySet` — additive: event added
- `StreamScheduled` — additive: event added
- `StreamsCreated` — additive: event added
- `UpgradeCancelled` — additive: event added
- `UpgradeProposed` — additive: event added

## Constants

### Added

- `BPS_DENOMINATOR` — additive: constant added
- `DEFAULT_MAX_STALE_SECONDS` — additive: constant added
- `DEFAULT_TIMELOCK_DELAY` — additive: constant added
- `INITIAL_SCHEMA_VERSION` — additive: constant added
- `MAX_BATCH` — additive: constant added
- `MAX_FEE_BPS` — additive: constant added
- `MAX_MIGRATION_BATCH_SIZE` — additive: constant added
- `MAX_OCCURRENCES` — additive: constant added
- `MIN_BATCH` — additive: constant added
- `MIN_UPGRADE_DELAY_SECONDS` — additive: constant added
- `MIN_WINDOW_SECONDS` — additive: constant added
- `OWNERSHIP_PROPOSAL_TTL_SECONDS` — additive: constant added
- `TARGET_SCHEMA_VERSION` — additive: constant added

## Error codes

### Removed

- `10: AmountExceedsAvailable` — breaking: error code removed
- `11: MathOverflow` — breaking: error code removed
- `12: NotAuthorized` — breaking: error code removed
- `13: NothingToWithdraw` — breaking: error code removed
- `1: StreamNotFound` — breaking: error code removed
- `2: NotStreamSender` — breaking: error code removed
- `3: NotStreamRecipient` — breaking: error code removed
- `4: StreamNotCancellable` — breaking: error code removed
- `5: StreamNotActive` — breaking: error code removed
- `6: StartTimeInPast` — breaking: error code removed
- `7: InvalidTimeRange` — breaking: error code removed
- `8: DurationTooLong` — breaking: error code removed
- `9: ZeroAmount` — breaking: error code removed
```
