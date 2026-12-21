/**
 * Multi-sig payroll release using the reference `contracts/multisig` account (#787).
 *
 * Bridges off-chain payroll runs (`payroll-approvals.ts`) with the on-chain
 * K-of-N custom account contract (`contracts/multisig/src/lib.rs`) without
 * modifying `contracts/streaming-payments` or `contracts/multisig`.
 *
 * All monetary amounts use integer smallest-units (`bigint`) end to end.
 */

import { StrKey } from "@stellar/stellar-sdk";
import { isContractAddress } from "./multisig";
import { hashPayrollRun, type PayrollRun } from "./payroll-approvals";

/** Matches `MAX_CALLS` in `contracts/multisig/src/lib.rs`. */
export const MULTISIG_MAX_CALLS = 8;

/** Matches `MAX_PROPOSAL_TTL` (30 days) in `contracts/multisig/src/lib.rs`. */
export const MULTISIG_MAX_PROPOSAL_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Matches `DOMAIN_TAG` in `contracts/multisig/src/lib.rs`. */
export const MULTISIG_DOMAIN_TAG = "streampay.multisig.v1";

export type SenderMultisigKind =
  | "contract-multisig"
  | "classic-multisig"
  | "single-signer";

export interface SenderMultisigClassification {
  kind: SenderMultisigKind;
  title: string;
  explanation: string;
  supportsOnChainProposals: boolean;
  supportsPerFunctionPolicies: boolean;
}

/**
 * Classifies a payroll sender address so the UI distinguishes the reference
 * `contracts/multisig` (`C…`) from classic Stellar weighted-signer multisig
 * (`G…`) instead of pretending identical UX.
 */
export function classifySenderMultisig(
  senderAddress: string,
  options?: { classicSignerCount?: number; classicMedThreshold?: number }
): SenderMultisigClassification {
  const trimmed = senderAddress.trim();
  if (isContractAddress(trimmed)) {
    return {
      kind: "contract-multisig",
      title: "Reference Contract Multisig (C…)",
      explanation:
        "Uses on-chain propose/approve/revoke/execute workflow with per-function thresholds, domain-separated Ed25519 signatures, and permissionless execution once K approvals are collected.",
      supportsOnChainProposals: true,
      supportsPerFunctionPolicies: true,
    };
  }
  const signerCount = options?.classicSignerCount ?? 1;
  const medThreshold = options?.classicMedThreshold ?? 1;
  if (
    StrKey.isValidEd25519PublicKey(trimmed) &&
    (signerCount > 1 || medThreshold > 1)
  ) {
    return {
      kind: "classic-multisig",
      title: "Classic Stellar Multisig (G… weighted signers)",
      explanation:
        "Classic G… multisig coordinates signatures off-chain over a single transaction XDR (bound to one sequence number) and does not support on-chain proposal storage or per-function thresholds. See docs/MULTISIG.md for trade-offs.",
      supportsOnChainProposals: false,
      supportsPerFunctionPolicies: false,
    };
  }
  return {
    kind: "single-signer",
    title: "Single-Signer Account",
    explanation:
      "Standard single-signer account; executes directly without multisig proposal coordination.",
    supportsOnChainProposals: false,
    supportsPerFunctionPolicies: false,
  };
}

/** Mirrors `FnPolicy` in `contracts/multisig/src/lib.rs`. */
export interface MultisigFnPolicy {
  contract: string;
  func: string;
  threshold: number;
}

/** Mirrors `Config` in `contracts/multisig/src/lib.rs`. */
export interface MultisigContractConfig {
  address: string;
  signers: string[];
  threshold: number;
  epoch: number;
  policies: MultisigFnPolicy[];
}

export interface PayrollInvokeCall {
  contract: string;
  func: "create_stream";
  recipient: string;
  asset: string;
  amount: bigint;
  durationSeconds: bigint;
  cancelable: boolean;
  label?: string;
}

export type MultisigProposalStatus = "Pending" | "Executed" | "Revoked";

export interface PayrollMultisigProposal {
  proposalId: bigint;
  multisigAddress: string;
  proposer: string;
  runId: string;
  runHash: string;
  chunkIndex: number;
  totalChunks: number;
  calls: PayrollInvokeCall[];
  approvals: string[];
  epoch: number;
  expiresAt: number;
  status: MultisigProposalStatus;
}

export interface EncodedProposalChunk {
  chunkIndex: number;
  totalChunks: number;
  runId: string;
  runHash: string;
  calls: PayrollInvokeCall[];
}

export interface PayrollProposalEncodingPlan {
  runId: string;
  runHash: string;
  chunks: EncodedProposalChunk[];
  totalsByAsset: Record<string, bigint>;
  exceedsSingleProposalLimit: boolean;
  limitsMessage?: string;
}

/**
 * Encodes an approved {@link PayrollRun} into one or more `Action::Invoke`
 * call chunks respecting `contracts/multisig`'s `MAX_CALLS` (8) limit.
 * Every chunk is bound to `hashPayrollRun(run)`.
 */
export function encodePayrollMultisigProposals(
  run: PayrollRun,
  streamingContractId: string
): PayrollProposalEncodingPlan {
  if (run.lineItems.length === 0) {
    throw new Error("Cannot encode a multisig proposal for an empty payroll run.");
  }

  const runHash = hashPayrollRun(run);
  const allCalls: PayrollInvokeCall[] = run.lineItems.map((item) => {
    if (item.amount <= 0n) {
      throw new Error(
        `Payroll line item for ${item.recipient} has non-positive amount.`
      );
    }
    return {
      contract: streamingContractId,
      func: "create_stream",
      recipient: item.recipient,
      asset: run.asset,
      amount: item.amount,
      durationSeconds: item.durationSeconds,
      cancelable: run.cancelable ?? true,
      ...(item.label !== undefined ? { label: item.label } : {}),
    };
  });

  const totalsByAsset: Record<string, bigint> = {};
  for (const call of allCalls) {
    totalsByAsset[call.asset] = (totalsByAsset[call.asset] ?? 0n) + call.amount;
  }

  const totalChunks = Math.ceil(allCalls.length / MULTISIG_MAX_CALLS);
  const chunks: EncodedProposalChunk[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    chunks.push({
      chunkIndex: i,
      totalChunks,
      runId: run.id,
      runHash,
      calls: allCalls.slice(
        i * MULTISIG_MAX_CALLS,
        (i + 1) * MULTISIG_MAX_CALLS
      ),
    });
  }

  const exceedsSingleProposalLimit = totalChunks > 1;
  return {
    runId: run.id,
    runHash,
    chunks,
    totalsByAsset,
    exceedsSingleProposalLimit,
    ...(exceedsSingleProposalLimit
      ? {
          limitsMessage: `Run has ${allCalls.length} streams, exceeding the multisig contract's ${MULTISIG_MAX_CALLS}-call per-proposal limit. Split into ${totalChunks} sequential proposals.`,
        }
      : {}),
  };
}

/**
 * Computes required approvals for a proposal's `Action::Invoke` calls,
 * matching `contracts/multisig/src/lib.rs::required_approvals` (maximum
 * matching per-function policy threshold, or default `config.threshold`).
 */
export function requiredApprovalsForProposal(
  config: MultisigContractConfig,
  calls: readonly PayrollInvokeCall[]
): number {
  let required = config.threshold;
  for (const call of calls) {
    const policy = config.policies.find(
      (p) => p.contract === call.contract && p.func === call.func
    );
    if (policy && policy.threshold > required) {
      required = policy.threshold;
    }
  }
  return required;
}

export interface DecodedPayrollProposal {
  proposalId: bigint;
  runId: string;
  chunkIndex: number;
  totalChunks: number;
  streamCount: number;
  recipients: string[];
  items: ReadonlyArray<{
    recipient: string;
    asset: string;
    amount: bigint;
    durationSeconds: bigint;
    label?: string;
  }>;
  totalsByAsset: Record<string, bigint>;
  proposalRunHash: string;
  currentRunHash: string;
  runHashMatches: boolean;
  signingBlocked: boolean;
  signingBlockedReason?: string;
}

/**
 * Decodes a multisig proposal into human-readable payroll terms (recipients,
 * amounts, totals per asset — never raw XDR) and verifies its content hash
 * against the current payroll run.
 */
export function decodePayrollProposal(
  proposal: PayrollMultisigProposal,
  currentRun: PayrollRun
): DecodedPayrollProposal {
  const currentRunHash = hashPayrollRun(currentRun);
  const runHashMatches = proposal.runHash === currentRunHash;
  const totalsByAsset: Record<string, bigint> = {};
  const items = proposal.calls.map((c) => {
    totalsByAsset[c.asset] = (totalsByAsset[c.asset] ?? 0n) + c.amount;
    return {
      recipient: c.recipient,
      asset: c.asset,
      amount: c.amount,
      durationSeconds: c.durationSeconds,
      ...(c.label !== undefined ? { label: c.label } : {}),
    };
  });

  return {
    proposalId: proposal.proposalId,
    runId: proposal.runId,
    chunkIndex: proposal.chunkIndex,
    totalChunks: proposal.totalChunks,
    streamCount: items.length,
    recipients: items.map((i) => i.recipient),
    items,
    totalsByAsset,
    proposalRunHash: proposal.runHash,
    currentRunHash,
    runHashMatches,
    signingBlocked: !runHashMatches,
    ...(!runHashMatches
      ? {
          signingBlockedReason:
            "Proposal payload hash does not match the current payroll run (run was edited after proposal). Re-propose before signing.",
        }
      : {}),
  };
}

export interface MultisigProposalEvaluation {
  requiredApprovals: number;
  validApprovals: string[];
  droppedApprovals: string[];
  approvalCount: number;
  thresholdMet: boolean;
  thresholdUnreachable: boolean;
  isExpired: boolean;
  isStaleEpoch: boolean;
  isStaleRunHash: boolean;
  canApprove: (signer: string) => { allowed: boolean; reason?: string };
  canExecute: boolean;
  blockReasons: string[];
}

export interface EvaluateMultisigProposalOptions {
  proposal: PayrollMultisigProposal;
  config: MultisigContractConfig;
  currentRun: PayrollRun;
  runApproved: boolean;
  nowSeconds: number;
  /** Multisig balances by asset (`bigint` smallest units). */
  multisigBalances?: Record<string, bigint>;
  /**
   * Maker-checker interaction: whether the payroll run's maker is allowed to
   * count as a multisig approver. Defaults to `false` (enforces separation).
   */
  allowMakerApproval?: boolean;
}

/**
 * Evaluates proposal readiness, signer-set rotation semantics, expiry,
 * maker-checker policy, hash binding, and multisig balance sufficiency.
 */
export function evaluateMultisigProposal(
  opts: EvaluateMultisigProposalOptions
): MultisigProposalEvaluation {
  const { proposal, config, currentRun, runApproved, nowSeconds } = opts;
  const requiredApprovals = requiredApprovalsForProposal(config, proposal.calls);
  const currentRunHash = hashPayrollRun(currentRun);
  const isStaleRunHash = proposal.runHash !== currentRunHash;
  const isStaleEpoch = proposal.epoch !== config.epoch;
  const isExpired = nowSeconds >= proposal.expiresAt;

  const signerSet = new Set(config.signers);
  const uniqueApprovals = [...new Set(proposal.approvals)];
  const validApprovals = isStaleEpoch
    ? []
    : uniqueApprovals.filter(
        (s) => signerSet.has(s) && (opts.allowMakerApproval || s !== currentRun.maker)
      );
  const droppedApprovals = isStaleEpoch
    ? [...uniqueApprovals]
    : uniqueApprovals.filter((s) => !validApprovals.includes(s));

  const approvalCount = validApprovals.length;
  const thresholdMet = !isStaleEpoch && approvalCount >= requiredApprovals;
  const thresholdUnreachable =
    isStaleEpoch || config.signers.length < requiredApprovals;

  const blockReasons: string[] = [];
  try {
    const expected = encodePayrollMultisigProposals(currentRun, proposal.calls[0]?.contract ?? "");
    const norm = (calls: readonly PayrollInvokeCall[]) => JSON.stringify(calls.map(c=>[c.contract,c.func,c.recipient,c.asset,c.amount.toString(),c.durationSeconds.toString(),c.cancelable,c.label]));
    if (!expected.chunks.some((chunk) => norm(chunk.calls) === norm(proposal.calls))) {
      blockReasons.push("Proposal calls do not match any chunk of the current payroll run.");
    }
  } catch { blockReasons.push("Proposal calls could not be verified against the current payroll run."); }
  if (!runApproved) {
    blockReasons.push("Payroll run is not in approved state.");
  }
  if (proposal.status === "Executed") {
    blockReasons.push("Proposal has already been executed on-chain.");
  } else if (proposal.status === "Revoked") {
    blockReasons.push("Proposal was revoked by its proposer.");
  }
  if (isStaleRunHash) {
    blockReasons.push(
      "Proposal is stale: payroll run was modified after the proposal was created. Create a new proposal."
    );
  }
  if (isStaleEpoch) {
    blockReasons.push(
      `Signer set rotated (proposal epoch ${proposal.epoch}, current epoch ${config.epoch}). Prior approvals are invalid per contract semantics; re-propose under the current signer set.`
    );
  }
  if (isExpired) {
    blockReasons.push("Proposal has expired.");
  }
  if (!thresholdMet && !isStaleEpoch) {
    blockReasons.push(
      `Requires ${requiredApprovals} approval(s); currently has ${approvalCount}.`
    );
  }

  // Balance check in bigint smallest units
  if (opts.multisigBalances) {
    const requiredByAsset: Record<string, bigint> = {};
    for (const call of proposal.calls) {
      requiredByAsset[call.asset] =
        (requiredByAsset[call.asset] ?? 0n) + call.amount;
    }
    for (const [asset, needed] of Object.entries(requiredByAsset)) {
      const available = opts.multisigBalances[asset] ?? 0n;
      if (available < needed) {
        blockReasons.push(
          `Insufficient multisig balance for ${asset}: needs ${needed.toString()}, available ${available.toString()}.`
        );
      }
    }
  }

  const canApprove = (signer: string): { allowed: boolean; reason?: string } => {
    if (proposal.status !== "Pending") {
      return { allowed: false, reason: `Proposal is ${proposal.status}.` };
    }
    if (isStaleRunHash) {
      return {
        allowed: false,
        reason: "Proposal hash mismatches current payroll run.",
      };
    }
    if (isStaleEpoch) {
      return {
        allowed: false,
        reason: "Signer set rotated; proposal must be re-proposed.",
      };
    }
    if (isExpired) {
      return { allowed: false, reason: "Proposal has expired." };
    }
    if (!signerSet.has(signer)) {
      return {
        allowed: false,
        reason: "Account is not a configured multisig signer.",
      };
    }
    if (!opts.allowMakerApproval && signer === currentRun.maker) {
      return {
        allowed: false,
        reason:
          "Maker-checker policy prevents the payroll run maker from approving their own multisig proposal.",
      };
    }
    if (validApprovals.includes(signer)) {
      return {
        allowed: false,
        reason: "Signer has already approved this proposal.",
      };
    }
    return { allowed: true };
  };

  return {
    requiredApprovals,
    validApprovals,
    droppedApprovals,
    approvalCount,
    thresholdMet,
    thresholdUnreachable,
    isExpired,
    isStaleEpoch,
    isStaleRunHash,
    canApprove,
    canExecute: blockReasons.length === 0,
    blockReasons,
  };
}

export type ReconciledRunStatus =
  | "pending-approvals"
  | "ready-to-execute"
  | "executed"
  | "action-required";

export interface MultisigRunReconciliation {
  status: ReconciledRunStatus;
  executedByThirdParty: boolean;
  reason?: string;
}

/**
 * Reconciles a local payroll run status against the on-chain multisig
 * proposal state — preventing silent divergence when a third party executes
 * the proposal or when execution fails / signer set rotates.
 */
export function reconcilePayrollRunWithProposal(params: {
  localRunExecuted: boolean;
  proposal: PayrollMultisigProposal;
  evaluation: MultisigProposalEvaluation;
}): MultisigRunReconciliation {
  const { localRunExecuted, proposal, evaluation } = params;

  if (proposal.status === "Executed") {
    return {
      status: "executed",
      executedByThirdParty: !localRunExecuted,
      ...(!localRunExecuted
        ? {
            reason:
              "Proposal was executed on-chain by another party; local run state reconciled to executed.",
          }
        : {}),
    };
  }

  if (
    proposal.status === "Revoked" ||
    evaluation.isExpired ||
    evaluation.isStaleEpoch ||
    evaluation.isStaleRunHash ||
    evaluation.thresholdUnreachable
  ) {
    return {
      status: "action-required",
      executedByThirdParty: false,
      reason: evaluation.blockReasons.join(" "),
    };
  }

  if (evaluation.canExecute) {
    return {
      status: "ready-to-execute",
      executedByThirdParty: false,
    };
  }

  return {
    status: "pending-approvals",
    executedByThirdParty: false,
    ...(evaluation.blockReasons.length > 0
      ? { reason: evaluation.blockReasons.join(" ") }
      : {}),
  };
}

/** Injectable adapter over `contracts/multisig` RPC calls. */
export interface MultisigContractAdapter {
  getConfig(multisigAddress: string): Promise<MultisigContractConfig>;
  getProposal(
    multisigAddress: string,
    proposalId: bigint
  ): Promise<PayrollMultisigProposal | null>;
  getBalances(multisigAddress: string): Promise<Record<string, bigint>>;
  propose(params: {
    multisigAddress: string;
    proposer: string;
    chunk: EncodedProposalChunk;
    expiresAt: number;
  }): Promise<PayrollMultisigProposal>;
  approve(params: {
    multisigAddress: string;
    proposalId: bigint;
    signer: string;
  }): Promise<PayrollMultisigProposal>;
  revoke(params: {
    multisigAddress: string;
    proposalId: bigint;
    proposer: string;
  }): Promise<PayrollMultisigProposal>;
  execute(params: {
    multisigAddress: string;
    proposalId: bigint;
  }): Promise<{
    proposal: PayrollMultisigProposal;
    createdStreamIds: bigint[];
    partialFailure?: string;
  }>;
}

/**
 * High-level coordinator for multi-sig payroll release (propose -> approve ->
 * execute -> reconcile), enforcing pre-execution re-validation and surfacing
 * partial failures or third-party execution cleanly.
 */
export class MultisigPayrollReleaseService {
  private readonly createdByChunk = new Map<string, PayrollMultisigProposal>();
  private inFlightCreate: Promise<{plan: PayrollProposalEncodingPlan; proposals: PayrollMultisigProposal[]}> | null = null;
  constructor(
    private readonly adapter: MultisigContractAdapter,
    private readonly streamingContractId: string,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  async createProposals(params: {
    multisigAddress: string;
    proposer: string;
    run: PayrollRun;
    ttlSeconds?: number;
  }): Promise<{
    plan: PayrollProposalEncodingPlan;
    proposals: PayrollMultisigProposal[];
  }> {
    if (this.inFlightCreate) return this.inFlightCreate;
    const run = this.createProposalsOnce(params);
    this.inFlightCreate = run;
    try { return await run; } finally { if (this.inFlightCreate === run) this.inFlightCreate = null; }
  }
  private async createProposalsOnce(params: {
    multisigAddress: string;
    proposer: string;
    run: PayrollRun;
    ttlSeconds?: number;
  }): Promise<{
    plan: PayrollProposalEncodingPlan;
    proposals: PayrollMultisigProposal[];
  }> {
    const ttl = Math.min(
      params.ttlSeconds ?? 7 * 24 * 60 * 60,
      MULTISIG_MAX_PROPOSAL_TTL_SECONDS
    );
    const plan = encodePayrollMultisigProposals(
      params.run,
      this.streamingContractId
    );
    const expiresAt = this.now() + ttl;
    const proposals: PayrollMultisigProposal[] = [];
    for (const chunk of plan.chunks) {
      const key = `${params.multisigAddress}:${plan.runHash}:${chunk.chunkIndex}`;
      const existing = this.createdByChunk.get(key);
      if (existing) { proposals.push(existing); continue; }
      const p = await this.adapter.propose({
        multisigAddress: params.multisigAddress,
        proposer: params.proposer,
        chunk,
        expiresAt,
      });
      this.createdByChunk.set(key, p);
      proposals.push(p);
    }
    return { plan, proposals };
  }

  async approveProposal(params: {
    multisigAddress: string;
    proposalId: bigint;
    signer: string;
    currentRun: PayrollRun;
    runApproved: boolean;
    allowMakerApproval?: boolean;
  }): Promise<PayrollMultisigProposal> {
    const [config, proposal] = await Promise.all([
      this.adapter.getConfig(params.multisigAddress),
      this.adapter.getProposal(params.multisigAddress, params.proposalId),
    ]);
    if (!proposal) {
      throw new Error(`Proposal ${params.proposalId.toString()} not found.`);
    }
    const evalResult = evaluateMultisigProposal({
      proposal,
      config,
      currentRun: params.currentRun,
      runApproved: params.runApproved,
      nowSeconds: this.now(),
      ...(params.allowMakerApproval !== undefined
        ? { allowMakerApproval: params.allowMakerApproval }
        : {}),
    });
    const decision = evalResult.canApprove(params.signer);
    if (!decision.allowed) {
      throw new Error(decision.reason ?? "Approval blocked.");
    }
    return this.adapter.approve({
      multisigAddress: params.multisigAddress,
      proposalId: params.proposalId,
      signer: params.signer,
    });
  }

  async executeProposal(params: {
    multisigAddress: string;
    proposalId: bigint;
    currentRun: PayrollRun;
    runApproved: boolean;
  }): Promise<{
    executed: boolean;
    createdStreamIds: bigint[];
    reconciliation: MultisigRunReconciliation;
  }> {
    const [config, proposal, balances] = await Promise.all([
      this.adapter.getConfig(params.multisigAddress),
      this.adapter.getProposal(params.multisigAddress, params.proposalId),
      this.adapter.getBalances(params.multisigAddress),
    ]);
    if (!proposal) {
      throw new Error(`Proposal ${params.proposalId.toString()} not found.`);
    }
    const evaluation = evaluateMultisigProposal({
      proposal,
      config,
      currentRun: params.currentRun,
      runApproved: params.runApproved,
      nowSeconds: this.now(),
      multisigBalances: balances,
    });

    if (proposal.status === "Executed") {
      return {
        executed: true,
        createdStreamIds: [],
        reconciliation: reconcilePayrollRunWithProposal({
          localRunExecuted: false,
          proposal,
          evaluation,
        }),
      };
    }

    if (!evaluation.canExecute) {
      return {
        executed: false,
        createdStreamIds: [],
        reconciliation: {
          status: "action-required",
          executedByThirdParty: false,
          reason: evaluation.blockReasons.join(" "),
        },
      };
    }

    const res = await this.adapter.execute({
      multisigAddress: params.multisigAddress,
      proposalId: params.proposalId,
    });

    if (res.partialFailure) {
      return {
        executed: false,
        createdStreamIds: res.createdStreamIds,
        reconciliation: {
          status: "action-required",
          executedByThirdParty: false,
          reason: `Partial execution failure: ${res.partialFailure}`,
        },
      };
    }

    return {
      executed: true,
      createdStreamIds: res.createdStreamIds,
      reconciliation: {
        status: "executed",
        executedByThirdParty: false,
      },
    };
  }
}

