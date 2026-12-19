/**
 * Off-Cycle Payroll Payments, Duplicate Protection & Advance Recovery (Issue #785)
 *
 * All monetary amounts are integer smallest-units (`bigint`) end-to-end.
 */

import type { PayrollActualEntry } from "./department-budgets.ts";

export type OffCycleReasonCode = "bonus" | "correction" | "advance" | "termination" | "other";

export type OffCyclePaymentStatus = "draft" | "approved" | "executed" | "failed";

export type DuplicatePolicyMode = "warn" | "block";

export type TerminationFinalAccrualRule = "cancel_immediately" | "run_to_end";

export interface AdvanceRecoveryScheduleItem {
  period: string;
  scheduledAmount: bigint;
  recoveredAmount: bigint;
  status: "pending" | "applied" | "rolled_forward";
}

export interface OffCyclePayment {
  id: string;
  idempotencyKey: string;
  fingerprint: string;
  recipient: string;
  departmentId?: string;
  asset: string;
  amount: bigint;
  reasonCode: OffCycleReasonCode;
  note?: string;
  /** Mandatory related period (YYYY-MM). */
  relatedPeriod: string;
  relatedRunId?: string;
  requestedBy: string;
  approvedBy?: string;
  status: OffCyclePaymentStatus;
  createdAtMs: number;
  executedAtMs?: number;
  txHash?: string;
  /** Flagged when a correction targets a period already reported/exported. */
  isRestatement: boolean;
  /** Required for termination payouts when a stream is still accruing. */
  finalAccrualRule?: TerminationFinalAccrualRule;
  /** Present when reasonCode === "advance". */
  recoverySchedule?: AdvanceRecoveryScheduleItem[];
  duplicateOverride?: {
    approver: string;
    comment: string;
    timestampMs: number;
  };
}

export interface CreateOffCycleInput {
  id: string;
  idempotencyKey: string;
  recipient: string;
  departmentId?: string;
  asset: string;
  amount: bigint;
  reasonCode: OffCycleReasonCode;
  note?: string;
  relatedPeriod: string;
  relatedRunId?: string;
  requestedBy: string;
  reportedPeriods?: readonly string[];
  finalAccrualRule?: TerminationFinalAccrualRule;
  /** Future periods (YYYY-MM) over which an advance will be recovered. */
  recoveryPeriods?: readonly string[];
  duplicatePolicy?: {
    mode: DuplicatePolicyMode;
    windowMs: number;
  };
  duplicateOverride?: {
    approver: string;
    comment: string;
  };
  nowMs?: number;
}

export interface DuplicateCheckResult {
  isDuplicate: boolean;
  fingerprint: string;
  matchingIds: string[];
  blocked: boolean;
  warning?: string;
}

/**
 * Computes a deterministic duplicate-detection fingerprint over
 * (recipient + asset + amount + reasonCode + relatedPeriod).
 */
export function computeOffCycleFingerprint(params: {
  recipient: string;
  asset: string;
  amount: bigint;
  reasonCode: OffCycleReasonCode;
  relatedPeriod: string;
}): string {
  return [
    params.recipient.trim(),
    params.asset.trim().toUpperCase(),
    params.amount.toString(),
    params.reasonCode,
    params.relatedPeriod.trim(),
  ].join("|");
}

/**
 * Checks existing off-cycle payments for near-duplicates inside the configured time window.
 */
export function checkNearDuplicateOffCycle(
  existing: readonly OffCyclePayment[],
  candidate: {
    recipient: string;
    asset: string;
    amount: bigint;
    reasonCode: OffCycleReasonCode;
    relatedPeriod: string;
  },
  options: {
    mode: DuplicatePolicyMode;
    windowMs: number;
    nowMs: number;
    override?: { approver: string; comment: string };
  },
): DuplicateCheckResult {
  const fingerprint = computeOffCycleFingerprint(candidate);
  const cutoff = options.nowMs - options.windowMs;
  const matches = existing.filter(
    (p) =>
      p.fingerprint === fingerprint &&
      p.status !== "failed" &&
      p.createdAtMs >= cutoff,
  );

  if (matches.length === 0) {
    return { isDuplicate: false, fingerprint, matchingIds: [], blocked: false };
  }

  const hasValidOverride = Boolean(
    options.override &&
      options.override.approver.trim().length > 0 &&
      options.override.comment.trim().length > 0,
  );

  const blocked = options.mode === "block" && !hasValidOverride;
  return {
    isDuplicate: true,
    fingerprint,
    matchingIds: matches.map((m) => m.id),
    blocked,
    warning: `Near-duplicate off-cycle payment detected (matches: ${matches.map((m) => m.id).join(", ")}) within ${Math.round(options.windowMs / 1000)}s window.`,
  };
}

/**
 * Builds an equal-installment recovery schedule in integer smallest units (remainder on first period).
 */
export function buildAdvanceRecoverySchedule(
  advanceAmount: bigint,
  recoveryPeriods: readonly string[],
): AdvanceRecoveryScheduleItem[] {
  if (recoveryPeriods.length === 0) {
    throw new Error("Advance payments require at least one future recovery period.");
  }
  const count = BigInt(recoveryPeriods.length);
  const base = advanceAmount / count;
  const remainder = advanceAmount % count;

  return recoveryPeriods.map((period, idx) => ({
    period,
    scheduledAmount: idx === 0 ? base + remainder : base,
    recoveredAmount: 0n,
    status: "pending",
  }));
}

/**
 * Applies scheduled advance recovery against a period's gross earnings transparently.
 * If scheduled recovery exceeds earnings, recovery is capped at earnings and the
 * unrecovered balance rolls forward — NEVER producing a negative payslip.
 */
export function applyAdvanceRecoveryToPeriod(params: {
  payment: OffCyclePayment;
  period: string;
  periodGrossEarnings: bigint;
  nextPeriod?: string;
}): {
  deductionLine: {
    sourcePaymentId: string;
    period: string;
    deductedAmount: bigint;
    rolledForwardAmount: bigint;
  };
  netAfterRecovery: bigint;
} {
  const { payment, period, periodGrossEarnings, nextPeriod } = params;
  const schedule = payment.recoverySchedule ?? [];
  const item = schedule.find((s) => s.period === period && s.status === "pending");

  if (!item || item.scheduledAmount <= 0n) {
    return {
      deductionLine: {
        sourcePaymentId: payment.id,
        period,
        deductedAmount: 0n,
        rolledForwardAmount: 0n,
      },
      netAfterRecovery: periodGrossEarnings,
    };
  }

  const maxRecoverable = periodGrossEarnings > 0n ? periodGrossEarnings : 0n;
  const deducted = item.scheduledAmount <= maxRecoverable ? item.scheduledAmount : maxRecoverable;
  const rolledForward = item.scheduledAmount - deducted;

  item.recoveredAmount = deducted;
  item.status = rolledForward > 0n ? "rolled_forward" : "applied";

  if (rolledForward > 0n && nextPeriod) {
    const existingNext = schedule.find((s) => s.period === nextPeriod);
    if (existingNext) {
      existingNext.scheduledAmount += rolledForward;
    } else {
      schedule.push({
        period: nextPeriod,
        scheduledAmount: rolledForward,
        recoveredAmount: 0n,
        status: "pending",
      });
    }
  }

  return {
    deductionLine: {
      sourcePaymentId: payment.id,
      period,
      deductedAmount: deducted,
      rolledForwardAmount: rolledForward,
    },
    netAfterRecovery: periodGrossEarnings - deducted,
  };
}

export class OffCyclePayrollRegister {
  private readonly payments = new Map<string, OffCyclePayment>();
  private readonly executedByIdempotencyKey = new Map<string, { paymentId: string; txHash: string }>();
  private readonly inFlightByIdempotencyKey = new Map<string, Promise<{ txHash: string }>>();

  create(input: CreateOffCycleInput): { payment: OffCyclePayment; duplicateCheck: DuplicateCheckResult } {
    if (!input.recipient.trim()) throw new Error("Recipient is required.");
    if (!input.asset.trim()) throw new Error("Asset is required.");
    if (input.amount <= 0n) throw new Error("Off-cycle payment amount must be > 0.");
    if (!input.reasonCode) throw new Error("Reason code is mandatory.");
    if (input.reasonCode === "other" && (!input.note || input.note.trim().length === 0)) {
      throw new Error("A note is required when reasonCode is 'other'.");
    }
    if (!input.relatedPeriod || !/^\d{4}-\d{2}$/.test(input.relatedPeriod)) {
      throw new Error("relatedPeriod (YYYY-MM) is mandatory.");
    }
    if (input.reasonCode === "termination" && !input.finalAccrualRule) {
      throw new Error("Termination payments require explicit finalAccrualRule ('cancel_immediately' | 'run_to_end').");
    }

    const nowMs = input.nowMs ?? Date.now();
    const policy = input.duplicatePolicy ?? { mode: "block", windowMs: 24 * 60 * 60 * 1000 };
    const duplicateCheck = checkNearDuplicateOffCycle(
      Array.from(this.payments.values()),
      {
        recipient: input.recipient,
        asset: input.asset,
        amount: input.amount,
        reasonCode: input.reasonCode,
        relatedPeriod: input.relatedPeriod,
      },
      {
        mode: policy.mode,
        windowMs: policy.windowMs,
        nowMs,
        override: input.duplicateOverride,
      },
    );

    if (duplicateCheck.blocked) {
      throw new Error(duplicateCheck.warning ?? "Duplicate off-cycle payment blocked by policy.");
    }

    const isRestatement =
      input.reasonCode === "correction" &&
      Boolean(input.reportedPeriods?.includes(input.relatedPeriod));

    const recoverySchedule =
      input.reasonCode === "advance"
        ? buildAdvanceRecoverySchedule(input.amount, input.recoveryPeriods ?? [])
        : undefined;

    const payment: OffCyclePayment = {
      id: input.id,
      idempotencyKey: input.idempotencyKey,
      fingerprint: duplicateCheck.fingerprint,
      recipient: input.recipient.trim(),
      departmentId: input.departmentId,
      asset: input.asset.trim().toUpperCase(),
      amount: input.amount,
      reasonCode: input.reasonCode,
      note: input.note?.trim(),
      relatedPeriod: input.relatedPeriod,
      relatedRunId: input.relatedRunId,
      requestedBy: input.requestedBy,
      status: "draft",
      createdAtMs: nowMs,
      isRestatement,
      finalAccrualRule: input.finalAccrualRule,
      recoverySchedule,
      ...(duplicateCheck.isDuplicate && input.duplicateOverride
        ? {
            duplicateOverride: {
              approver: input.duplicateOverride.approver,
              comment: input.duplicateOverride.comment,
              timestampMs: nowMs,
            },
          }
        : {}),
    };

    this.payments.set(payment.id, payment);
    return { payment, duplicateCheck };
  }

  /** Maker-checker approval: approver must differ from requester. */
  approve(paymentId: string, approver: string): OffCyclePayment {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`Off-cycle payment '${paymentId}' not found.`);
    if (payment.status !== "draft") {
      throw new Error(`Cannot approve off-cycle payment in status '${payment.status}'.`);
    }
    if (approver === payment.requestedBy) {
      throw new Error("Maker-checker policy violation: approver must differ from requester.");
    }
    payment.status = "approved";
    payment.approvedBy = approver;
    return payment;
  }

  /**
   * Idempotent execution keyed by `idempotencyKey`: retries after ambiguous outcomes
   * return the recorded transaction without invoking `executeFn` a second time.
   */
  async execute(
    paymentId: string,
    executeFn: (payment: OffCyclePayment) => Promise<{ txHash: string }>,
    nowMs: number = Date.now(),
  ): Promise<{ payment: OffCyclePayment; deduplicated: boolean }> {
    const payment = this.payments.get(paymentId);
    if (!payment) throw new Error(`Off-cycle payment '${paymentId}' not found.`);

    const prior = this.executedByIdempotencyKey.get(payment.idempotencyKey);
    if (prior) {
      payment.status = "executed";
      payment.txHash = prior.txHash;
      return { payment, deduplicated: true };
    }

    if (payment.status !== "approved") {
      throw new Error(`Off-cycle payment '${paymentId}' must be approved before execution.`);
    }

    // Reserve the idempotency key synchronously, before any await, so two
    // concurrent execute() calls with the same key cannot both invoke
    // executeFn (double-pay race). The second caller joins the in-flight
    // execution and is reported as deduplicated.
    const inFlight = this.inFlightByIdempotencyKey.get(payment.idempotencyKey);
    if (inFlight) {
      const { txHash } = await inFlight;
      payment.status = "executed";
      payment.txHash = txHash;
      payment.executedAtMs = nowMs;
      return { payment, deduplicated: true };
    }

    const execution = (async () => executeFn(payment))();
    this.inFlightByIdempotencyKey.set(payment.idempotencyKey, execution);
    try {
      const { txHash } = await execution;
      this.executedByIdempotencyKey.set(payment.idempotencyKey, { paymentId: payment.id, txHash });
      payment.status = "executed";
      payment.txHash = txHash;
      payment.executedAtMs = nowMs;
      return { payment, deduplicated: false };
    } catch (err) {
      payment.status = "failed";
      throw err;
    } finally {
      this.inFlightByIdempotencyKey.delete(payment.idempotencyKey);
    }
  }

  list(filters?: {
    reasonCode?: OffCycleReasonCode;
    period?: string;
    departmentId?: string;
  }): OffCyclePayment[] {
    return Array.from(this.payments.values()).filter((p) => {
      if (filters?.reasonCode && p.reasonCode !== filters.reasonCode) return false;
      if (filters?.period && p.relatedPeriod !== filters.period) return false;
      if (filters?.departmentId && p.departmentId !== filters.departmentId) return false;
      return true;
    });
  }

  /** Converts executed off-cycle payments into department-budget actual entries for unified reporting. */
  toDepartmentActuals(period: string): PayrollActualEntry[] {
    return this.list({ period })
      .filter((p) => p.status === "executed")
      .map((p) => ({
        id: p.id,
        subjectId: p.recipient,
        period: p.relatedPeriod,
        asset: p.asset,
        accruedAmount: 0n,
        claimedAmount: p.amount,
        isRestatement: p.isRestatement,
        restatementReason: p.isRestatement ? `off-cycle:${p.reasonCode}` : undefined,
      }));
  }
}

