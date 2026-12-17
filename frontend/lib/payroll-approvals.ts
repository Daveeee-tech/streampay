/**
 * Maker-checker approvals for payroll runs (issue #780).
 *
 * Payroll needs separation of duties: the person who prepares a run should
 * not be the only person who can release it. This module is the off-chain
 * approval layer over payroll runs — policy, request/approve/reject flow,
 * content-hash binding, wallet-signature attestation, audit log, run diffs
 * and the approver inbox — as pure functions with no I/O, so the UI, an
 * indexer-side checker, or a test can all evaluate the same rules.
 *
 * Trust model (read this before relying on it)
 * --------------------------------------------
 * Approvals are stored off-chain with the run data and gate the
 * UI/execution path only. They are NOT on-chain enforcement: nothing here
 * stops a maker who controls the sending account from submitting the
 * payroll transaction directly, bypassing this layer entirely. What the
 * layer does guarantee, for runs released through it:
 *
 *  - an approval attests the exact run content (line items, asset, maker,
 *    revision) via a SHA-256 content hash, signed by the approver's
 *    Stellar key — editing any line item changes the hash and invalidates
 *    every prior approval;
 *  - the maker cannot approve their own run (unless a policy explicitly
 *    opts out), and execution stays blocked until the configured quorum
 *    of distinct, currently-authorised approvers has approved;
 *  - every decision lands in an append-only audit log that exports with
 *    the run report, including decisions that later stopped counting
 *    (expired, superseded by an edit, approver removed).
 *
 * This complements — does not replace — milestone escrow approvals (#45)
 * and on-chain multisig (#50). A contract (`C…`) approver address cannot
 * produce an Ed25519 attestation, so contract/multisig approvers are
 * rejected here with an explicit error rather than silently trusted;
 * route those through the multisig account itself.
 *
 * Amounts are `bigint` smallest token units end to end.
 */

import { Keypair, StrKey, hash } from "@stellar/stellar-sdk";

/** Domain separator for run hashes and attestation payloads. */
export const PAYROLL_APPROVAL_DOMAIN = "StreamPayPayrollApproval:v1";

/**
 * SEP-53 prefix Freighter prepends before hashing a `signMessage` payload:
 * the wallet signs `sha256("Stellar Signed Message:\n" + message)`, never
 * the raw message or a bare digest of it.
 */
export const SEP53_MESSAGE_PREFIX = "Stellar Signed Message:\n";

/**
 * How far a decision timestamp may drift from the recording clock.
 * Decisions are only accepted when recorded within this window of `now`,
 * so a checker cannot future-date an approval (counting now, expiring
 * far later) or backdate one into a delegation window that has ended.
 */
export const DECISION_TIME_WINDOW_SECONDS = 300;

/** One payroll line: a stream to `recipient` depositing `amount`. */
export interface PayrollLineItem {
  recipient: string;
  /** Deposit in smallest token units. */
  amount: bigint;
  /** Stream duration in seconds. */
  durationSeconds: bigint;
  /** Optional human label (employee name / cost centre); part of the hash. */
  label?: string;
}

/** A payroll run prepared by `maker`, awaiting checker approval. */
export interface PayrollRun {
  id: string;
  /** Stellar address of the sender/organisation preparing the run. */
  maker: string;
  /** Token contract id, or "native" for XLM. */
  asset: string;
  lineItems: PayrollLineItem[];
  /** Unix seconds. */
  createdAt: number;
  /**
   * Bumped on every edit/resubmission and bound into the content hash, so
   * approvals from an earlier round can never count again — even if a
   * rejected run is resubmitted with identical line items.
   */
  revision: number;
  /**
   * Per-release nonce distinguishing otherwise identical runs. Bound into
   * the content hash, so approvals for one payroll instance can never be
   * replayed for an identical future payroll: each release needs its own
   * run instance and its own quorum. Absent only on runs persisted before
   * instance ids existed.
   */
  instanceId?: string;
  /**
   * Whether recipients may cancel the released streams. Part of the
   * approved content: flipping it after quorum changes the hash and
   * invalidates prior approvals. Absent only on legacy persisted runs.
   */
  cancelable?: boolean;
  note?: string;
}

/** Time-boxed authority for `to` to approve on behalf of approver `from`. */
export interface ApproverDelegation {
  from: string;
  to: string;
  /** Unix seconds; the delegation is inactive at and after this time. */
  expiresAt: number;
}

/**
 * Per-sender/organisation approval policy, stored off-chain with the run
 * data. See the module header for what this does and does not enforce.
 */
export interface PayrollApprovalPolicy {
  /** Stellar addresses authorised to approve. */
  approvers: string[];
  /** Distinct approvals required to unlock execution. */
  requiredApprovals: number;
  /** Approval is mandatory only when the run total is above this. */
  thresholdAmount: bigint;
  /** Seconds an approval stays valid after it is recorded. */
  approvalTtlSeconds: number;
  delegations?: ApproverDelegation[];
  /**
   * Defaults to false: the maker may not approve their own run, even when
   * listed in `approvers`. Only set true for single-operator orgs that
   * consciously accept losing separation of duties.
   */
  allowSelfApproval?: boolean;
}

export type ApprovalDecision = "approve" | "reject";

/** One checker's decision, bound to the exact run content they saw. */
export interface PayrollApproval {
  approver: string;
  decision: ApprovalDecision;
  /** Required for rejections; optional for approvals. */
  comment?: string;
  /** Content hash of the run revision this decision attests. */
  runHash: string;
  /**
   * Base64 Ed25519 signature over the attestation payload (see
   * `buildAttestationPayload`), produced by the approver's wallet.
   * Approvals without a valid attestation never count.
   */
  attestation?: string;
  /** Network passphrase the attestation was signed for (bound in payload). */
  network: string;
  /** Unix seconds. */
  decidedAt: number;
  /** Set when a delegate decided on behalf of this approver. */
  onBehalfOf?: string;
}

export type PayrollRunStatus =
  | "not_required"
  | "pending"
  | "approved"
  | "rejected";

export type ApprovalInvalidReason =
  | "hash_mismatch"
  | "not_approver"
  | "self_approval"
  | "expired"
  | "duplicate"
  | "missing_attestation"
  | "bad_attestation"
  | "decision_time_out_of_window"
  | "contract_approver"
  | "wrong_network";

export interface InvalidApproval {
  approval: PayrollApproval;
  reason: ApprovalInvalidReason;
}

export interface RunEvaluation {
  status: PayrollRunStatus;
  runHash: string;
  totalAmount: bigint;
  /** Approvals needed to unlock execution (0 when not required). */
  requiredApprovals: number;
  /** Valid approvals that currently count toward quorum. */
  countedApprovals: PayrollApproval[];
  /** The valid rejection that rejected the run, when status is rejected. */
  rejectedBy?: PayrollApproval;
  /** Further approvals still needed; 0 once approved/not required. */
  remainingApprovals: number;
  /** Addresses that could still record a counting decision right now. */
  eligibleApprovers: string[];
  /** Decisions that no longer count, with why. Kept for the audit trail. */
  invalidApprovals: InvalidApproval[];
}

export type ApprovalErrorCode =
  | "invalid_policy"
  | "invalid_run"
  | "not_approver"
  | "self_approval"
  | "duplicate_decision"
  | "already_decided"
  | "comment_required"
  | "contract_approver"
  | "bad_attestation"
  | "decision_time_out_of_window"
  | "wrong_network"
  | "not_approved";

export type ApprovalResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ApprovalErrorCode; message: string };

function fail<T>(error: ApprovalErrorCode, message: string): ApprovalResult<T> {
  return { ok: false, error, message };
}

/** Deterministic JSON: keys sorted at every level, no whitespace. */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalJsonStringify(
          (value as Record<string, unknown>)[key],
        )}`,
    );
  return `{${entries.join(",")}}`;
}

const textEncoder = new TextEncoder();

function sha256Hex(text: string): string {
  const digest = hash(textEncoder.encode(text));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64ToBytes(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function totalRunAmount(run: PayrollRun): bigint {
  return run.lineItems.reduce((sum, item) => sum + item.amount, 0n);
}

/** True when the run total is above the policy threshold. */
export function approvalRequired(
  policy: PayrollApprovalPolicy,
  run: PayrollRun,
): boolean {
  return totalRunAmount(run) > policy.thresholdAmount;
}

/**
 * The exact payload an approval attests. Line-item order is significant —
 * reordering a payroll is a different payroll — and amounts serialise as
 * decimal strings so bigint precision survives JSON.
 */
export function canonicalRunPayload(run: PayrollRun): Record<string, unknown> {
  return {
    domain: PAYROLL_APPROVAL_DOMAIN,
    runId: run.id,
    revision: run.revision,
    ...(run.instanceId !== undefined ? { instanceId: run.instanceId } : {}),
    ...(run.cancelable !== undefined ? { cancelable: run.cancelable } : {}),
    maker: run.maker,
    asset: run.asset,
    lineItems: run.lineItems.map((item) => ({
      recipient: item.recipient,
      amount: item.amount.toString(),
      durationSeconds: item.durationSeconds.toString(),
      ...(item.label !== undefined ? { label: item.label } : {}),
    })),
  };
}

/** SHA-256 content hash (hex) binding approvals to this run revision. */
export function hashPayrollRun(run: PayrollRun): string {
  return sha256Hex(canonicalJsonStringify(canonicalRunPayload(run)));
}

/** Structural problems with a policy, as human-readable strings. */
export function validatePolicy(
  policy: PayrollApprovalPolicy,
  maker?: string,
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const approver of policy.approvers) {
    if (StrKey.isValidContract(approver)) {
      problems.push(
        `Approver ${approver} is a contract (C…) address and cannot attest off-chain; use an account (G…) approver or route through multisig.`,
      );
    } else if (!StrKey.isValidEd25519PublicKey(approver)) {
      problems.push(`Approver ${approver} is not a valid Stellar address.`);
    }
    if (seen.has(approver)) {
      problems.push(`Approver ${approver} is listed more than once.`);
    }
    seen.add(approver);
  }
  if (
    !Number.isInteger(policy.requiredApprovals) ||
    policy.requiredApprovals < 1
  ) {
    problems.push("requiredApprovals must be a positive integer.");
  } else if (policy.requiredApprovals > seen.size) {
    problems.push(
      `requiredApprovals (${policy.requiredApprovals}) exceeds the approver count (${seen.size}); quorum could never be reached.`,
    );
  }
  if (policy.thresholdAmount < 0n) {
    problems.push("thresholdAmount must not be negative.");
  }
  if (
    !Number.isFinite(policy.approvalTtlSeconds) ||
    policy.approvalTtlSeconds <= 0
  ) {
    problems.push("approvalTtlSeconds must be positive.");
  }
  for (const delegation of policy.delegations ?? []) {
    if (!seen.has(delegation.from)) {
      problems.push(
        `Delegation from ${delegation.from} is not from a listed approver.`,
      );
    }
    if (!StrKey.isValidEd25519PublicKey(delegation.to)) {
      problems.push(
        `Delegate ${delegation.to} must be an account (G…) address; contract delegates cannot attest.`,
      );
    }
    if (delegation.from === delegation.to) {
      problems.push(`Approver ${delegation.from} delegates to themselves.`);
    }
  }
  if (
    maker !== undefined &&
    !policy.allowSelfApproval &&
    seen.size > 0 &&
    [...seen].every((approver) => approver === maker)
  ) {
    problems.push(
      "The maker is the only approver and self-approval is prohibited; quorum could never be reached.",
    );
  }
  return problems;
}

/** Structural problems with a run, as human-readable strings. */
export function validateRun(run: PayrollRun): string[] {
  const problems: string[] = [];
  if (!run.id.trim()) problems.push("Run id must not be empty.");
  if (
    !StrKey.isValidEd25519PublicKey(run.maker) &&
    !StrKey.isValidContract(run.maker)
  ) {
    problems.push(`Maker ${run.maker} is not a valid Stellar address.`);
  }
  if (run.lineItems.length === 0) {
    problems.push("A payroll run needs at least one line item.");
  }
  run.lineItems.forEach((item, index) => {
    if (
      !StrKey.isValidEd25519PublicKey(item.recipient) &&
      !StrKey.isValidContract(item.recipient)
    ) {
      problems.push(
        `Line item ${index + 1}: recipient ${item.recipient} is not a valid Stellar address.`,
      );
    }
    if (item.amount <= 0n) {
      problems.push(`Line item ${index + 1}: amount must be positive.`);
    }
    if (item.durationSeconds <= 0n) {
      problems.push(`Line item ${index + 1}: duration must be positive.`);
    }
  });
  return problems;
}

/**
 * Who may decide at `now`, mapped to the approver they act for. Base
 * approvers act for themselves; a delegate acts for the delegating
 * approver while the delegation is unexpired. A delegate who is also a
 * base approver keeps their own seat (one person, one counted decision).
 */
export function effectiveApprovers(
  policy: PayrollApprovalPolicy,
  now: number,
): Map<string, string> {
  const seats = new Map<string, string>();
  for (const approver of policy.approvers) {
    seats.set(approver, approver);
  }
  for (const delegation of policy.delegations ?? []) {
    if (delegation.expiresAt <= now) continue;
    if (!policy.approvers.includes(delegation.from)) continue;
    if (!seats.has(delegation.to)) {
      seats.set(delegation.to, delegation.from);
    }
  }
  return seats;
}

/**
 * Authority check for a recorded decision. Base membership is judged at
 * evaluation time — removing an approver mid-approval stops their pending
 * decision counting, which is the safe reading when removal may mean
 * compromise. Delegation authority is judged at decision time: a delegate
 * who acted inside their window acted with authority, and the scheduled
 * expiry of the delegation does not retroactively void it.
 */
function decisionSeat(
  policy: PayrollApprovalPolicy,
  approval: PayrollApproval,
): string | null {
  if (policy.approvers.includes(approval.approver)) {
    return approval.approver;
  }
  for (const delegation of policy.delegations ?? []) {
    if (
      delegation.to === approval.approver &&
      policy.approvers.includes(delegation.from) &&
      delegation.expiresAt > approval.decidedAt
    ) {
      return delegation.from;
    }
  }
  return null;
}

/** The canonical payload a checker's wallet signs to attest a decision. */
export function buildAttestationPayload(params: {
  run: PayrollRun;
  approver: string;
  decision: ApprovalDecision;
  comment?: string;
  decidedAt: number;
  onBehalfOf?: string;
  /** Network passphrase (testnet/mainnet), bound into the signed payload. */
  network: string;
}): Record<string, unknown> {
  return {
    domain: PAYROLL_APPROVAL_DOMAIN,
    action: "PAYROLL_RUN_DECISION",
    network: params.network,
    runId: params.run.id,
    revision: params.run.revision,
    runHash: hashPayrollRun(params.run),
    approver: params.approver,
    decision: params.decision,
    decidedAt: params.decidedAt,
    ...(params.comment !== undefined ? { comment: params.comment } : {}),
    ...(params.onBehalfOf !== undefined
      ? { onBehalfOf: params.onBehalfOf }
      : {}),
  };
}

/** SEP-53 digest Freighter signs for a message: sha256(prefix + message). */
export function sep53Digest(message: string): Uint8Array {
  return hash(textEncoder.encode(SEP53_MESSAGE_PREFIX + message));
}

export type AttestationCheck =
  | { valid: true }
  | { valid: false; reason: ApprovalInvalidReason; message: string };

/**
 * Verifies a decision's wallet attestation against the run it claims to
 * attest, exactly as Freighter `signMessage` produces it (SEP-53): the
 * signature is over `sha256("Stellar Signed Message:\n" + message)` where
 * the message is the canonical payload, network passphrase included.
 */
export function verifyApprovalAttestation(
  run: PayrollRun,
  approval: PayrollApproval,
  expectedNetwork?: string,
): AttestationCheck {
  if (expectedNetwork !== undefined && approval.network !== expectedNetwork) {
    return {
      valid: false,
      reason: "wrong_network",
      message: `Approval was signed for network "${approval.network}", not the expected "${expectedNetwork}"; cross-network approvals never count.`,
    };
  }
  if (StrKey.isValidContract(approval.approver)) {
    return {
      valid: false,
      reason: "contract_approver",
      message:
        "Contract (C…) approvers cannot produce an Ed25519 attestation; route this approval through the multisig account instead.",
    };
  }
  if (!approval.attestation) {
    return {
      valid: false,
      reason: "missing_attestation",
      message: "Decision carries no wallet attestation.",
    };
  }
  if (!StrKey.isValidEd25519PublicKey(approval.approver)) {
    return {
      valid: false,
      reason: "bad_attestation",
      message: `Approver ${approval.approver} is not a valid account address.`,
    };
  }
  const payload = buildAttestationPayload({
    run,
    approver: approval.approver,
    decision: approval.decision,
    comment: approval.comment,
    decidedAt: approval.decidedAt,
    onBehalfOf: approval.onBehalfOf,
    network: approval.network,
  });
  const canonical = canonicalJsonStringify(payload);
  const signature = base64ToBytes(approval.attestation);
  if (signature === null) {
    return {
      valid: false,
      reason: "bad_attestation",
      message: "Attestation is not valid base64.",
    };
  }
  if (signature.length !== 64) {
    return {
      valid: false,
      reason: "bad_attestation",
      message: "Attestation is not a 64-byte Ed25519 signature.",
    };
  }
  const keypair = Keypair.fromPublicKey(approval.approver);
  if (keypair.verify(sep53Digest(canonical), signature)) {
    return { valid: true };
  }
  return {
    valid: false,
    reason: "bad_attestation",
    message: "Attestation does not verify for this run and decision.",
  };
}

/**
 * Evaluates where a run stands. Pure: same inputs, same verdict, whoever
 * calls it. A single valid rejection rejects the run (checker veto);
 * execution unlocks only at quorum. Decisions are considered in
 * `decidedAt` order, so concurrent approvers racing the same seat count
 * once and later duplicates are reported, not double-counted.
 */
export function evaluateRun(
  policy: PayrollApprovalPolicy,
  run: PayrollRun,
  approvals: PayrollApproval[],
  now: number,
  expectedNetwork?: string,
): RunEvaluation {
  const runHash = hashPayrollRun(run);
  const totalAmount = totalRunAmount(run);
  const invalidApprovals: InvalidApproval[] = [];
  const countedApprovals: PayrollApproval[] = [];
  let rejectedBy: PayrollApproval | undefined;

  if (!approvalRequired(policy, run)) {
    return {
      status: "not_required",
      runHash,
      totalAmount,
      requiredApprovals: 0,
      countedApprovals,
      remainingApprovals: 0,
      eligibleApprovers: [],
      invalidApprovals: [],
    };
  }

  const countedSeats = new Set<string>();
  const ordered = [...approvals].sort((a, b) => a.decidedAt - b.decidedAt);
  for (const approval of ordered) {
    const reject = (reason: ApprovalInvalidReason) =>
      invalidApprovals.push({ approval, reason });

    if (approval.runHash !== runHash) {
      reject("hash_mismatch");
      continue;
    }
    if (
      !Number.isFinite(approval.decidedAt) ||
      approval.decidedAt > now + DECISION_TIME_WINDOW_SECONDS ||
      approval.decidedAt < run.createdAt - DECISION_TIME_WINDOW_SECONDS
    ) {
      // Future-dated decisions must not count now (and stay valid for an
      // age); decisions predating the run are backdated fabrications.
      reject("decision_time_out_of_window");
      continue;
    }
    if (StrKey.isValidContract(approval.approver)) {
      reject("contract_approver");
      continue;
    }
    const seat = decisionSeat(policy, approval);
    if (seat === null) {
      reject("not_approver");
      continue;
    }
    if (
      !policy.allowSelfApproval &&
      (approval.approver === run.maker || seat === run.maker)
    ) {
      reject("self_approval");
      continue;
    }
    if (approval.decidedAt + policy.approvalTtlSeconds <= now) {
      reject("expired");
      continue;
    }
    if (countedSeats.has(seat)) {
      reject("duplicate");
      continue;
    }
    const attestation = verifyApprovalAttestation(run, approval, expectedNetwork);
    if (!attestation.valid) {
      reject(attestation.reason);
      continue;
    }
    countedSeats.add(seat);
    if (approval.decision === "reject") {
      rejectedBy ??= approval;
    } else {
      countedApprovals.push(approval);
    }
  }

  const status: PayrollRunStatus = rejectedBy
    ? "rejected"
    : countedApprovals.length >= policy.requiredApprovals
      ? "approved"
      : "pending";

  const eligibleApprovers =
    status === "pending"
      ? [...effectiveApprovers(policy, now).entries()]
          .filter(
            ([address, seat]) =>
              !countedSeats.has(seat) &&
              (policy.allowSelfApproval ||
                (address !== run.maker && seat !== run.maker)),
          )
          .map(([address]) => address)
      : [];

  return {
    status,
    runHash,
    totalAmount,
    requiredApprovals: policy.requiredApprovals,
    countedApprovals,
    ...(rejectedBy ? { rejectedBy } : {}),
    remainingApprovals:
      status === "pending"
        ? policy.requiredApprovals - countedApprovals.length
        : 0,
    eligibleApprovers,
    invalidApprovals,
  };
}

/** Whether execution may proceed, and if not, why not — for blocked UI. */
export function canExecute(
  policy: PayrollApprovalPolicy,
  run: PayrollRun,
  approvals: PayrollApproval[],
  now: number,
  expectedNetwork?: string,
): { allowed: boolean; message: string } {
  // Fail safe: a malformed policy/run never unlocks execution. In
  // particular requiredApprovals: 0 must not read as "approved".
  const problems = [
    ...validatePolicy(policy, run.maker),
    ...validateRun(run),
  ];
  if (problems.length > 0) {
    return {
      allowed: false,
      message: `Approval policy/run is invalid, execution blocked: ${problems.join(" ")}`,
    };
  }
  const evaluation = evaluateRun(policy, run, approvals, now, expectedNetwork);
  switch (evaluation.status) {
    case "not_required":
      return {
        allowed: true,
        message:
          "Run total is at or below the approval threshold; no checker approval required.",
      };
    case "approved":
      return {
        allowed: true,
        message: `Quorum reached (${evaluation.countedApprovals.length} of ${evaluation.requiredApprovals} approvals); execution unlocked.`,
      };
    case "rejected":
      return {
        allowed: false,
        message: `Rejected by ${evaluation.rejectedBy?.approver}${
          evaluation.rejectedBy?.comment
            ? `: ${evaluation.rejectedBy.comment}`
            : ""
        }. Edit and resubmit to request approval again.`,
      };
    case "pending":
      return {
        allowed: false,
        message: `Waiting on ${evaluation.remainingApprovals} more approval${
          evaluation.remainingApprovals === 1 ? "" : "s"
        } (${evaluation.countedApprovals.length} of ${evaluation.requiredApprovals}). The maker cannot release this run alone.`,
      };
  }
}

export type PayrollAuditAction =
  | "run_created"
  | "approval_requested"
  | "approved"
  | "rejected"
  | "approvals_invalidated"
  | "resubmitted"
  | "executed";

/** One append-only audit record. Entries are never edited or removed. */
export interface PayrollAuditEntry {
  seq: number;
  /** Unix seconds. */
  at: number;
  actor: string;
  action: PayrollAuditAction;
  runId: string;
  runHash: string;
  decision?: ApprovalDecision;
  comment?: string;
  detail?: string;
}

/** Appends an entry, assigning the next sequence number. Pure. */
export function appendAuditEntry(
  entries: PayrollAuditEntry[],
  entry: Omit<PayrollAuditEntry, "seq">,
): PayrollAuditEntry[] {
  const seq = entries.reduce((max, e) => Math.max(max, e.seq), 0) + 1;
  return [...entries, { ...entry, seq }];
}

export interface RecordDecisionInput {
  approver: string;
  decision: ApprovalDecision;
  comment?: string;
  attestation?: string;
  decidedAt: number;
  /** Network passphrase the attestation was signed for. */
  network: string;
}

/**
 * Records a checker's decision after enforcing every guard: policy/run
 * validity, run still pending, approver authorised (directly or by live
 * delegation), no self-approval, no duplicate seat, comment on rejection,
 * and a verifying wallet attestation. Returns the new approvals list and
 * the audit entry to append; the caller persists both.
 */
export function recordDecision(
  policy: PayrollApprovalPolicy,
  run: PayrollRun,
  approvals: PayrollApproval[],
  input: RecordDecisionInput,
  now: number,
  expectedNetwork?: string,
): ApprovalResult<{
  approvals: PayrollApproval[];
  approval: PayrollApproval;
  audit: Omit<PayrollAuditEntry, "seq">;
  evaluation: RunEvaluation;
}> {
  const policyProblems = validatePolicy(policy, run.maker);
  if (policyProblems.length > 0) {
    return fail("invalid_policy", policyProblems.join(" "));
  }
  const runProblems = validateRun(run);
  if (runProblems.length > 0) {
    return fail("invalid_run", runProblems.join(" "));
  }
  if (!approvalRequired(policy, run)) {
    return fail(
      "already_decided",
      "This run is at or below the approval threshold and needs no checker decision.",
    );
  }
  if (expectedNetwork !== undefined && input.network !== expectedNetwork) {
    return fail(
      "wrong_network",
      `Decision was signed for network "${input.network}", not the expected "${expectedNetwork}"; cross-network approvals never count.`,
    );
  }
  const before = evaluateRun(policy, run, approvals, now, expectedNetwork);
  if (before.status !== "pending") {
    return fail(
      "already_decided",
      `Run is already ${before.status}; no further decisions are accepted on this revision.`,
    );
  }
  if (
    !Number.isFinite(input.decidedAt) ||
    Math.abs(input.decidedAt - now) > DECISION_TIME_WINDOW_SECONDS
  ) {
    return fail(
      "decision_time_out_of_window",
      `Decision time must be within ${DECISION_TIME_WINDOW_SECONDS} seconds of the current time; future- or backdated decisions are rejected.`,
    );
  }
  if (StrKey.isValidContract(input.approver)) {
    return fail(
      "contract_approver",
      "Contract (C…) approvers cannot attest off-chain; route this approval through the multisig account instead.",
    );
  }
  const seat = effectiveApprovers(policy, now).get(input.approver);
  if (seat === undefined) {
    return fail(
      "not_approver",
      `${input.approver} is not an authorised approver for this run.`,
    );
  }
  if (
    !policy.allowSelfApproval &&
    (input.approver === run.maker || seat === run.maker)
  ) {
    return fail(
      "self_approval",
      "The maker cannot approve their own payroll run.",
    );
  }
  if (input.decision === "reject" && !input.comment?.trim()) {
    return fail(
      "comment_required",
      "A rejection must carry a comment so the maker knows what to fix.",
    );
  }
  const approval: PayrollApproval = {
    approver: input.approver,
    decision: input.decision,
    ...(input.comment?.trim() ? { comment: input.comment.trim() } : {}),
    runHash: before.runHash,
    ...(input.attestation ? { attestation: input.attestation } : {}),
    network: input.network,
    decidedAt: input.decidedAt,
    ...(seat !== input.approver ? { onBehalfOf: seat } : {}),
  };
  const attestation = verifyApprovalAttestation(run, approval, expectedNetwork);
  if (!attestation.valid) {
    return fail("bad_attestation", attestation.message);
  }
  const next = [...approvals, approval];
  const evaluation = evaluateRun(policy, run, next, now, expectedNetwork);
  const counted =
    evaluation.countedApprovals.includes(approval) ||
    evaluation.rejectedBy === approval;
  if (!counted) {
    const invalid = evaluation.invalidApprovals.find(
      (entry) => entry.approval === approval,
    );
    return fail(
      invalid?.reason === "duplicate"
        ? "duplicate_decision"
        : "not_approver",
      invalid?.reason === "duplicate"
        ? "This approver seat has already decided on this revision."
        : "Decision would not count toward quorum.",
    );
  }
  return {
    ok: true,
    value: {
      approvals: next,
      approval,
      audit: {
        at: input.decidedAt,
        actor: input.approver,
        action: input.decision === "approve" ? "approved" : "rejected",
        runId: run.id,
        runHash: before.runHash,
        decision: input.decision,
        ...(approval.comment ? { comment: approval.comment } : {}),
        ...(seat !== input.approver
          ? { detail: `On behalf of ${seat}` }
          : {}),
      },
      evaluation,
    },
  };
}

/**
 * Applies a maker's edit. Any content change bumps the revision, changes
 * the hash, and invalidates prior approvals (they stay in the audit log
 * and in the returned `invalidated` list, but no longer count). An edit
 * that changes nothing returns the run untouched.
 */
export function editRun(
  run: PayrollRun,
  lineItems: PayrollLineItem[],
  approvals: PayrollApproval[],
  now: number,
): {
  run: PayrollRun;
  invalidated: PayrollApproval[];
  audit?: Omit<PayrollAuditEntry, "seq">;
} {
  const candidate: PayrollRun = { ...run, lineItems };
  if (hashPayrollRun(candidate) === hashPayrollRun(run)) {
    return { run, invalidated: [] };
  }
  const edited: PayrollRun = { ...candidate, revision: run.revision + 1 };
  const invalidated = approvals.filter(
    (approval) => approval.runHash === hashPayrollRun(run),
  );
  return {
    run: edited,
    invalidated,
    audit: {
      at: now,
      actor: run.maker,
      action: "approvals_invalidated",
      runId: run.id,
      runHash: hashPayrollRun(edited),
      detail: `Line items edited; ${invalidated.length} prior decision(s) invalidated. Revision ${run.revision} → ${edited.revision}.`,
    },
  };
}

/**
 * Resubmits a rejected (or edited) run for a fresh round of approval.
 * Bumping the revision changes the hash, so decisions from earlier rounds
 * — including the rejection — remain in the audit history but can never
 * count again.
 */
export function resubmitRun(
  run: PayrollRun,
  now: number,
): { run: PayrollRun; audit: Omit<PayrollAuditEntry, "seq"> } {
  const resubmitted: PayrollRun = { ...run, revision: run.revision + 1 };
  return {
    run: resubmitted,
    audit: {
      at: now,
      actor: run.maker,
      action: "resubmitted",
      runId: run.id,
      runHash: hashPayrollRun(resubmitted),
      detail: `Resubmitted as revision ${resubmitted.revision}.`,
    },
  };
}

export interface PayrollRunDiff {
  added: PayrollLineItem[];
  removed: PayrollLineItem[];
  /** Per-recipient aggregate changes for recipients present in both. */
  changed: {
    recipient: string;
    amountBefore: bigint;
    amountAfter: bigint;
    itemsBefore: number;
    itemsAfter: number;
  }[];
  totalBefore: bigint;
  totalAfter: bigint;
}

function itemKey(item: PayrollLineItem): string {
  return canonicalJsonStringify({
    recipient: item.recipient,
    amount: item.amount.toString(),
    durationSeconds: item.durationSeconds.toString(),
    label: item.label ?? null,
  });
}

/** What changed between two revisions — the approver's diff view. */
export function diffPayrollRuns(
  before: PayrollRun,
  after: PayrollRun,
): PayrollRunDiff {
  const remaining = new Map<string, PayrollLineItem[]>();
  for (const item of before.lineItems) {
    const key = itemKey(item);
    remaining.set(key, [...(remaining.get(key) ?? []), item]);
  }
  const added: PayrollLineItem[] = [];
  for (const item of after.lineItems) {
    const bucket = remaining.get(itemKey(item));
    if (bucket && bucket.length > 0) {
      bucket.shift();
    } else {
      added.push(item);
    }
  }
  const removed = [...remaining.values()].flat();

  const aggregate = (run: PayrollRun) => {
    const byRecipient = new Map<string, { amount: bigint; items: number }>();
    for (const item of run.lineItems) {
      const entry = byRecipient.get(item.recipient) ?? { amount: 0n, items: 0 };
      entry.amount += item.amount;
      entry.items += 1;
      byRecipient.set(item.recipient, entry);
    }
    return byRecipient;
  };
  const beforeAgg = aggregate(before);
  const afterAgg = aggregate(after);
  const changed: PayrollRunDiff["changed"] = [];
  for (const [recipient, b] of beforeAgg) {
    const a = afterAgg.get(recipient);
    if (a && (a.amount !== b.amount || a.items !== b.items)) {
      changed.push({
        recipient,
        amountBefore: b.amount,
        amountAfter: a.amount,
        itemsBefore: b.items,
        itemsAfter: a.items,
      });
    }
  }

  return {
    added,
    removed,
    changed,
    totalBefore: totalRunAmount(before),
    totalAfter: totalRunAmount(after),
  };
}

export interface InboxRun {
  run: PayrollRun;
  approvals: PayrollApproval[];
  evaluation: RunEvaluation;
}

/** Runs awaiting a decision from `address` — the approver inbox. */
export function approverInbox(
  policy: PayrollApprovalPolicy,
  runs: { run: PayrollRun; approvals: PayrollApproval[] }[],
  address: string,
  now: number,
  expectedNetwork?: string,
): InboxRun[] {
  return runs
    .map(({ run, approvals }) => ({
      run,
      approvals,
      evaluation: evaluateRun(policy, run, approvals, now, expectedNetwork),
    }))
    .filter(
      ({ evaluation }) =>
        evaluation.status === "pending" &&
        evaluation.eligibleApprovers.includes(address),
    );
}

export type ApprovalNotificationKind =
  | "approval_requested"
  | "approved"
  | "rejected"
  | "approvals_invalidated";

export interface ApprovalNotificationIntent {
  to: string;
  kind: ApprovalNotificationKind;
  runId: string;
  runHash: string;
}

/**
 * Who should hear about an approval event. The actor never notifies
 * themselves.
 *
 * FUTURE WORK (not yet wired): external delivery via `lib/notifications/`.
 * That dispatcher is server-side and stream-event-shaped (subscriptions,
 * webhook/email/telegram channels); payroll approvals currently persist
 * client-side, so there is no server endpoint to hand intents to. Until
 * approvals move server-side, intents are surfaced in-app only (panel +
 * toast in the payroll form) and this function owns recipient logic for
 * whichever dispatcher lands later.
 */
export function approvalNotificationIntents(params: {
  kind: ApprovalNotificationKind;
  policy: PayrollApprovalPolicy;
  run: PayrollRun;
  actor: string;
  now: number;
}): ApprovalNotificationIntent[] {
  const runHash = hashPayrollRun(params.run);
  const recipients =
    params.kind === "approved" || params.kind === "rejected"
      ? [params.run.maker]
      : [...effectiveApprovers(params.policy, params.now).keys()];
  return [...new Set(recipients)]
    .filter((to) => to !== params.actor)
    .map((to) => ({ to, kind: params.kind, runId: params.run.id, runHash }));
}

/**
 * The exportable run report: run, policy summary, evaluation, every
 * decision (counted and invalidated) and the full audit log, with
 * bigints serialised as decimal strings. Attach it to the payroll record
 * so an auditor can replay exactly who approved what, and when.
 */
export function buildRunReport(
  policy: PayrollApprovalPolicy,
  run: PayrollRun,
  approvals: PayrollApproval[],
  auditLog: PayrollAuditEntry[],
  now: number,
  expectedNetwork?: string,
): Record<string, unknown> {
  const evaluation = evaluateRun(policy, run, approvals, now, expectedNetwork);
  return {
    domain: PAYROLL_APPROVAL_DOMAIN,
    exportedAt: now,
    trustModel:
      "Off-chain maker-checker approval. Gates the StreamPay execution path only; not on-chain enforcement. See docs/PAYROLL_APPROVALS.md.",
    run: {
      id: run.id,
      maker: run.maker,
      asset: run.asset,
      revision: run.revision,
      ...(run.instanceId !== undefined ? { instanceId: run.instanceId } : {}),
      ...(run.cancelable !== undefined ? { cancelable: run.cancelable } : {}),
      createdAt: run.createdAt,
      ...(run.note ? { note: run.note } : {}),
      totalAmount: evaluation.totalAmount.toString(),
      runHash: evaluation.runHash,
      lineItems: run.lineItems.map((item) => ({
        recipient: item.recipient,
        amount: item.amount.toString(),
        durationSeconds: item.durationSeconds.toString(),
        ...(item.label ? { label: item.label } : {}),
      })),
    },
    policy: {
      approvers: policy.approvers,
      requiredApprovals: policy.requiredApprovals,
      thresholdAmount: policy.thresholdAmount.toString(),
      approvalTtlSeconds: policy.approvalTtlSeconds,
      allowSelfApproval: policy.allowSelfApproval ?? false,
      delegations: policy.delegations ?? [],
    },
    evaluation: {
      status: evaluation.status,
      countedApprovals: evaluation.countedApprovals.length,
      remainingApprovals: evaluation.remainingApprovals,
      invalidApprovals: evaluation.invalidApprovals.map(
        ({ approval, reason }) => ({
          approver: approval.approver,
          decision: approval.decision,
          decidedAt: approval.decidedAt,
          reason,
        }),
      ),
    },
    decisions: approvals.map((approval) => ({
      approver: approval.approver,
      decision: approval.decision,
      ...(approval.comment ? { comment: approval.comment } : {}),
      runHash: approval.runHash,
      decidedAt: approval.decidedAt,
      network: approval.network,
      ...(approval.onBehalfOf ? { onBehalfOf: approval.onBehalfOf } : {}),
      attested: Boolean(approval.attestation),
      // Actual signature, so an auditor can verify it offline against
      // the canonical payload (SEP-53 digest, network included).
      ...(approval.attestation
        ? { attestation: approval.attestation }
        : {}),
    })),
    auditLog,
  };
}

export function serializeRunReport(
  policy: PayrollApprovalPolicy,
  run: PayrollRun,
  approvals: PayrollApproval[],
  auditLog: PayrollAuditEntry[],
  now: number,
  expectedNetwork?: string,
): string {
  return JSON.stringify(
    buildRunReport(policy, run, approvals, auditLog, now, expectedNetwork),
    null,
    2,
  );
}
