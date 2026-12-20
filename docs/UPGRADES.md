# StreamPay Contract Upgrade & Storage Migration Guide

This document defines the architectural specification, operational procedures, rollback strategies, binary verification matrix, and failure-mode analysis for upgrading the StreamPay smart contract on Stellar (Soroban).

> **Split contracts (#441).** StreamPay is now two deployed contracts —
> core (`streaming-payments`) and admin (`stream-admin`) — plus the shared
> `stream-types` crate; see `docs/SPLIT_DESIGN.md`. Governance entrypoints
> (`propose_upgrade`, `execute_upgrade`, `set_frozen`, `governance_*`) live
> on the **admin** contract and dispatch to core; `migrate_storage`,
> `pending_upgrade`, `schema_version`, and `migration_progress` remain on
> **core**. Where this guide says `<CONTRACT_ID>`, use the admin id for
> governance calls and the core id for storage-migration calls. Upgrading
> a pre-split instance additionally requires deploying the admin contract,
> the one-time `set_admin_contract` wiring (pairing verified on-chain),
> importing pending scheduled intents (`import_legacy_intent`), and
> re-bootstrapping governance/policy/sponsor state — the full sequence is
> in `docs/SPLIT_DESIGN.md`. The admin contract has no self-upgrade
> entrypoint in this release; replacing it means a governance-gated core
> upgrade or a fresh pair plus emergency migration. No live/mainnet
> instance is documented; pre-v1 deployments are testnet-only.

---

## 1. Architectural Decision Record (ADR)

### ADR-001: Upgrade Architecture & Storage Evolution for StreamPay on Soroban

* **Status**: Accepted
* **Context**:
  In Ethereum (EVM), upgradeable contracts commonly rely on the proxy pattern via the `DELEGATECALL` opcode, which executes logic from an implementation contract while reading and writing storage in the proxy context.

  In Stellar's Soroban runtime, **there is no EVM-style `DELEGATECALL`**. Contracts execute in strictly isolated execution environments. Cross-contract calls made via `invoke_contract` switch execution and storage context to the target contract.

  To provide upgradeability for StreamPay while guaranteeing balance conservation and data integrity, we evaluate the two viable architectural options available on Soroban.

### Evaluated Options

#### Option A: Custom Proxy Dispatch (Router / Wrapper Pattern)
A dedicated Proxy contract forwards all incoming invocations to a deployed Implementation contract using `env.invoke_contract(...)`.

* **Trade-offs**:
  * ❌ **CPU & Gas Overhead**: Incurs invocation overhead and cross-contract call footprint on every payment stream interaction (`create_stream`, `withdraw`, `cancel_stream`, `top_up`).
  * ❌ **Authorization Complexity**: Complicates Soroban's declarative `require_auth` tree across contract invocation boundaries.
  * ❌ **State Fragmentation**: Because target execution context owns its own storage, the proxy must either hold raw untyped storage and pass it across call boundaries, or user data must be migrated to the new contract address, breaking external integrations.

#### Option B: Native In-Place Code Upgrade (`update_current_contract`) + Freeze-and-Migrate Pattern (Selected)
Soroban natively provides the `env.deployer().update_current_contract(ContractExecutable::Wasm(new_wasm_hash))` capability. This allows an authorized governance address to update the Wasm bytecode of the contract *in place* without changing the contract address, while preserving all existing ledger storage entries and authorization semantics.

* **Trade-offs**:
  * ✅ **Zero Runtime Overhead**: No proxy indirection or forwarding penalty on hot streaming payment paths.
  * ✅ **Unbroken Integration**: The contract address, token allowances, and external references remain permanent and identical across upgrades.
  * ✅ **Storage Versioning & Safety**: Paired with an explicit `schema_version` key, timelocked governance, and a chunked, resumable `migrate_storage` entrypoint, state migrations can be safely orchestrated on-chain.

### Decision Outcome
We adopted **Option B**: Native in-place upgrade gated by a 24-hour timelock, guarded by contract freeze controls, and orchestrated via an idempotent, resumable storage migration protocol.

---

## 2. Upgrade Lifecycle & Operational Procedure

```mermaid
flowchart TD
    A[1. Attest Wasm Digest] --> B[2. Propose Upgrade Timelock]
    B --> C[3. Freeze Contract Mutations]
    C --> D[4. Resumable Storage Migration]
    D --> E{Migration Complete?}
    E -- No --> D
    E -- Yes --> F[5. Execute Upgrade Post-Timelock]
    F --> G[6. Unfreeze & Verify State]
```

### Phase 1: Wasm Digest Verification
Before proposing an upgrade on-chain, operators must independently build and verify the bytecode hash:
```bash
cd contracts/streaming-payments
stellar contract build
sha256sum target/wasm32v1-none/release/streampay_contract.wasm
```
Confirm the resulting SHA-256 digest matches the published GitHub Release `UPGRADE_DIGESTS.txt`.

### Phase 2: Proposing Upgrade with Timelock
The governor proposes the upgrade with an enforced delay:
* **Entrypoint**: `propose_upgrade(caller, new_wasm_hash, delay_seconds)`
* **Guard**: `delay_seconds >= MIN_UPGRADE_DELAY_SECONDS` (86,400 seconds / 24 hours).
* **Storage**: Sets `PendingUpgrade { new_wasm_hash, unlock_time }`.
* **Event**: Emits `UpgradeProposed`.

```bash
stellar contract invoke \
  --id <CONTRACT_ID> \
  --source-account <GOVERNOR_SECRET> \
  -- \
  propose_upgrade \
  --caller <GOVERNOR_ADDRESS> \
  --new_wasm_hash <HEX_32_BYTE_WASM_HASH> \
  --delay_seconds 86400
```

### Phase 3: Freezing Contract Mutations
To prevent concurrent state transitions during storage migration, the governor freezes mutating actions:
* **Entrypoint**: `set_frozen(caller, true)`
* **Effect**:
  * Mutating functions (`create_stream`, `withdraw`, `withdraw_max`, `cancel_stream`, `top_up`) immediately revert with `StreamError::ContractFrozen` (code 18).
  * Read-only views (`get_stream`, `available`, `recipient_streams`, `sender_streams`, `treasury_status`, `migration_progress`, `schema_version`) remain fully operational.
* **Event**: Emits `ContractFrozenStateChanged`.

### Phase 4: Executing Resumable Storage Migration
Storage migration is executed in bounded batches to stay well within Soroban CPU and footprint resource limits:
* **Entrypoint**: `migrate_storage(caller, start_id, count)`
* **Batch Size**: `count` is clamped up to `MAX_MIGRATION_BATCH_SIZE = 50`.
* **Resumption**: Passing `start_id = 0` automatically resumes from `migration_cursor + 1`.
* **Idempotency**: Rerunning over an already-processed range is deterministic and safe.
* **Completion**: When `cursor >= total_streams`, `schema_version` is bumped from `1` to `2`.
* **Event**: Emits `StorageMigrated` per batch.

Automated migration loop example:
```bash
while true; do
  STATUS=$(stellar contract invoke --id <CONTRACT_ID> --source-account <GOVERNOR_SECRET> -- migrate_storage --caller <GOVERNOR_ADDRESS> --start_id 0 --count 50)
  echo "Batch migrated: $STATUS"
  if echo "$STATUS" | grep -q '"is_complete":true'; then
    echo "Storage migration fully completed."
    break
  fi
done
```

### Phase 4b: Per-record layout tags and `migrate_stream_version`
`schema_version` is the *contract-wide* epoch; it cannot tell you what layout a
single stream record is stored in. Each record therefore carries its own
explicit tag: `put_stream` writes a `VersionedStream { version, stream }`
envelope rather than a bare `Stream`, and reads decode the tag instead of
inferring a shape from the bytes.

* **Views**: `stream_record_version(stream_id)` returns the tag a record
  currently carries (`StreamError::StreamNotFound` if absent).
* **Entrypoint**: `migrate_stream_version(stream_id)` — permissionless (any
  account, no governor), gas-bounded to one record, and **idempotent**: a
  record already on the current layout is neither rewritten nor re-emitted, so
  running the call twice is a no-op. A record tagged with a layout this build
  does not understand is refused with `StreamError::SchemaVersionUnsupported`
  (#64) rather than guessed at — the same code every read path returns, so a
  future layout fails closed everywhere at once.
* **Event**: `StreamRecordMigrated { stream_id, from_version, to_version }`,
  emitted only when a rewrite actually happened.
* **Legacy reads**: an untagged record still reads correctly (it is interpreted
  as v1) precisely so that a deployment can be upgraded without a stop-the-world
  migration; the tag is what makes the *unknown* case distinguishable.
* **Planning the work off-chain**: `bash scripts/migrate_audit.sh --contract
  <C...> --owner <address>` walks the discovery indexes and prints which streams
  are legacy, current, or blocked. The committed example report is
  [docs/MIGRATION_AUDIT.md](MIGRATION_AUDIT.md), regenerated and diffed in CI by
  `bash scripts/migrate_audit.sh --check`.

### Phase 5: Executing Code Upgrade
Once the timelock duration has elapsed (`ledger.timestamp >= pending.unlock_time`), the governor triggers execution:
* **Entrypoint**: `execute_upgrade(caller)`
* **Guards**:
  * Verifies `pending_upgrade` exists (`StreamError::NoPendingUpgrade`).
  * Verifies timelock has expired (`StreamError::TimelockNotExpired`).
* **Effect**:
  * Calls `env.deployer().update_current_contract(ContractExecutable::Wasm(pending.new_wasm_hash))`.
  * Clears `PendingUpgrade`.
* **Event**: Emits `ContractUpgraded`.

### Phase 6: Post-Upgrade Verification and Unfreezing
1. Verify contract views and check migration progress:
   ```bash
   stellar contract invoke --id <CONTRACT_ID> -- schema_version
   # Expected: 2
   ```
2. Unfreeze the contract:
   ```bash
   stellar contract invoke --id <CONTRACT_ID> --source-account <GOVERNOR_SECRET> -- set_frozen --caller <GOVERNOR_ADDRESS> --frozen false
   ```

### Phases 2-6 After Governance Bootstrap

`governance_bootstrap` installs the two-key signer set (issue #119). Once it has
run, the *direct* form of every upgrade step above reverts with
`StreamError::GovernanceTimelockRequired` (code 79) — each step becomes a
proposal that must clear its veto window and collect two distinct signer
signatures. The actions themselves, their events and their guards are
unchanged; only the path to invoking them changes.

| Phase | Direct entry point | Governance action arm |
| --- | --- | --- |
| 2. Propose upgrade | `propose_upgrade` | `GovernanceAction::ProposeUpgrade(hash, delay_seconds)` |
| 3. Freeze | `set_frozen(true)` | *not gated* — see below |
| 4. Migrate storage | `migrate_storage` | `GovernanceAction::MigrateStorage(start_id, count)` |
| 5. Execute upgrade | `execute_upgrade` | `GovernanceAction::ExecuteUpgrade` |
| 6. Unfreeze | `set_frozen(false)` | `GovernanceAction::SetFrozen(false)` |

```bash
# One proposal per step, signed by both keys, executed after the veto window.
stellar contract invoke --id <CONTRACT_ID> --source-account <SIGNER_A> -- \
  governance_propose --caller <SIGNER_A> --action '{"set_frozen":true}'
# -> proposal id 1; then sign, wait out the window, execute.
```

Two carve-outs survive bootstrap because they are risk-*reducing*:

* **`set_frozen(true)` stays immediate.** A timelock on the break-glass is worse
  than no break-glass, so freezing needs only the governor's signature.
  Unfreezing reopens the contract to activity and is therefore proposed.
* **`cancel_upgrade` stays immediate.** Aborting a pending upgrade removes
  authority; the governor calls it directly.

Note that the two clocks are independent and both must expire: a
`ProposeUpgrade` waits out the governance veto window (default 172,800 s)
*and* the wasm hash stays locked until `delay_seconds` after the proposal
executes.

Storage migration is the expensive one under governance: each executed proposal
applies a single batch of at most `MAX_MIGRATION_BATCH_SIZE` (50) streams, and an
executed proposal cannot be replayed, so a 1,000-stream migration is 20
proposals, each with its own veto window. Bootstrap governance *after* the v1→v2
migration for exactly this reason; a contract that still has streams to migrate
and has already bootstrapped should expect the multi-proposal schedule.

---

## 3. Rollback Plan

### Scenario A: Rollback Before Upgrade Execution
If an issue is detected during the 24-hour timelock delay, the governor cancels the pending upgrade:
```bash
stellar contract invoke \
  --id <CONTRACT_ID> \
  --source-account <GOVERNOR_SECRET> \
  -- \
  cancel_upgrade \
  --caller <GOVERNOR_ADDRESS>
```
* **Effect**: Removes `PendingUpgrade` from storage and emits `UpgradeCancelled`.
* **Recovery**: Unfreeze the contract (`set_frozen(false)`) to restore normal operations.

### Scenario B: Rollback During Storage Migration Failure
If a batch migration fails (e.g. node RPC timeout or network interruption):
* Each batch transaction is atomic on Stellar; previously committed batches remain intact.
* Contract remains frozen.
* Operators can inspect `migration_progress` to check the current cursor.
* Once the node/network issue is resolved, resume migration by invoking `migrate_storage(start_id: 0, count: 50)`.

### Scenario C: Post-Execution Rollback (Emergency Revert)
If a critical defect is discovered after `execute_upgrade`:
1. Immediately freeze the contract (`set_frozen(true)`).
2. The governor proposes the previous known-good Wasm hash (`propose_upgrade`).
3. Execute rollback once timelock criteria are satisfied, or through an emergency multisig procedure if configured.

---

## 4. Wasm Digest Verification Matrix

The release pipeline generates reproducible builds and publishes `UPGRADE_DIGESTS.txt` with SHA-256 hashes for both the old and new binaries.

### Verifying Release Artifacts
```bash
# 1. Download released wasm and SHA256SUMS
curl -sSL -O https://github.com/Neziahtech/streampay/releases/download/<TAG>/streampay_contract.wasm
curl -sSL -O https://github.com/Neziahtech/streampay/releases/download/<TAG>/SHA256SUMS

# 2. Check sha256 checksum
sha256sum -c SHA256SUMS

# 3. Compare with on-chain proposal
stellar contract invoke \
  --id <CONTRACT_ID> \
  -- \
  pending_upgrade
```
The `new_wasm_hash` returned by `pending_upgrade` must match byte-for-byte.

---

## 5. Failure-Mode Analysis

| Failure Mode | Trigger / Condition | Contract Behavior & Mitigation |
| :--- | :--- | :--- |
| **Migration Interrupted Mid-Write** | Network partition, gas limit exhaustion, or node timeout during `migrate_storage`. | **Resumable & Atomic**: Stellar transactions are atomic per batch. The `MigrationCursor` accurately records the highest migrated id. Operators simply re-call `migrate_storage(start_id: 0, count: 50)` to resume. |
| **Unfrozen Mutation Attempt During Maintenance** | User calls `create_stream`, `withdraw`, `cancel_stream`, or `top_up` during upgrade. | **Deterministic Rejection**: Entrypoint rejects immediately with `StreamError::ContractFrozen` (#18). Zero balance changes or side effects occur. |
| **Premature Upgrade Attempt** | Governor invokes `execute_upgrade` before the 24h timelock has elapsed. | **Enforced Timelock**: Reverts with `StreamError::TimelockNotExpired` (#21). Proposal remains pending until timestamp condition is met. |
| **Unauthorized Upgrade Proposal** | Non-governor account calls `propose_upgrade`, `execute_upgrade`, `cancel_upgrade`, `set_frozen`, or `migrate_storage`. | **Governance Auth Guard**: Reverts with `StreamError::NotGovernor` (#15). |
| **Double Migration Attempt** | Calling `migrate_storage` after `schema_version >= TARGET_SCHEMA_VERSION`. | **Idempotency Guard**: Reverts with `StreamError::AlreadyMigrated` (#23). Prevents redundant storage rewrites. |
| **Migration Attempt on Unfrozen Contract** | Governor calls `migrate_storage` while contract is still unfrozen. | **State Precondition Guard**: Reverts with `StreamError::ContractNotFrozen` (#19). Enforces that mutations must be halted first. |

---

## 6. Template & Lineage Migration on Upgrade (#794)

Stream templates and `stream_id -> (template_id, version)` lineage pointers live in `contracts/stream-admin` (`templates.rs`), keeping `contracts/streaming-payments` untouched (zero core Wasm growth).

### Procedure
1. **Enumerate pre-upgrade state:** Export all `(template_id, version)` records, deprecation flags, and `StreamTemplateLineage(stream_id)` entries before entering the upgrade window.
2. **Freeze mutations:** Call `set_frozen(governor, true)`. `approve_template` and `instantiate_template` reject while frozen, while `migrate_templates` remains callable by the governor during the maintenance window.
3. **Run explicit, resumable migration batches:** Invoke `migrate_templates(governor, entries, stream_ids)` on `stream-admin` with explicit `TemplateVersionMap { old_id, old_version, new_id, new_version }` entries (no silent renumbering; version gaps are preserved by advancing `LatestTemplateVersion` to `max(latest, new_version)`).
   - **Idempotent & resumable:** Re-running an interrupted batch skips already-migrated templates and lineage pointers (`templates_skipped`, `lineage_skipped`) and converges to the identical final state.
   - **No overwrites:** If a target `(new_id, new_version)` already exists (e.g., approved during a migration window), it is never overwritten. Conflicting remaps of an existing `(old_id, old_version)` fail deterministically with `TemplateVersionMismatch`.
4. **Verify counts & lineage:** Call `resolve_template_mapping(old_id, old_version)` for every source version and `verify_template_lineage(stream_ids)` across all migrated streams before unfreezing (`set_frozen(governor, false)`).

### Abort / Rollback Criteria
- **Abort before unfreezing** if `verify_template_lineage` returns `false`, any expected mapping is missing, or any batch fails with `TemplateVersionMismatch` or `TemplateNotFound`.
- Because `migrate_templates` is atomic per batch and never overwrites existing approved templates or core stream records, operators can keep the contract frozen, correct the batch input, and re-run safely — or roll back the upgrade proposal via `cancel_upgrade` without losing pre-upgrade stream withdraw/cancel capability.
