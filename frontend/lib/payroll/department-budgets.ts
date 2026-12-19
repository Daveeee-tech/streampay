/**
 * Department Budgets, Cost-Centre Allocation & Variance Reporting (Issue #784)
 *
 * Off-chain policy & analytics engine. All monetary amounts are represented as
 * integer smallest-units (`bigint`) end-to-end — never routed through JS `number`.
 */

export const UNALLOCATED_DEPARTMENT_ID = "UNALLOCATED";

export interface Department {
  id: string;
  name: string;
  costCentreCode: string;
  status: "active" | "archived" | "merged";
  mergedIntoId?: string;
  createdAt: string;
  archivedAt?: string;
}

export interface DepartmentBudget {
  departmentId: string;
  /** Period identifier in YYYY-MM format (e.g. "2026-06"). */
  period: string;
  /** Asset identifier (e.g. "USDC", "XLM"). Budgets are strictly per-asset (no invented FX). */
  asset: string;
  /** Budget cap in smallest integer units. */
  budgetAmount: bigint;
  /** Threshold percentages (integer 1..100) that emit crossing alerts once per period. */
  alertThresholdsPct?: number[];
}

export interface AllocationSplit {
  departmentId: string;
  /** Basis points (0..10000); all splits for an allocation record must sum to exactly 10000 (100%). */
  bps: number;
}

export interface CostCentreAllocation {
  /** Stream ID or employee/recipient key. */
  subjectId: string;
  /** Effective period inclusive (YYYY-MM). Reassignments effective next period never alter prior periods. */
  effectiveFromPeriod: string;
  splits: AllocationSplit[];
}

export interface PayrollActualEntry {
  id: string;
  subjectId: string;
  period: string;
  asset: string;
  accruedAmount: bigint;
  claimedAmount: bigint;
  /** True when entry represents a retroactive correction restatement. */
  isRestatement?: boolean;
  restatementReason?: string;
}

export interface DepartmentVarianceRow {
  departmentId: string;
  departmentName: string;
  period: string;
  asset: string;
  budgetAmount: bigint;
  accruedAmount: bigint;
  claimedAmount: bigint;
  actualAmount: bigint;
  forecastAmount: bigint;
  /** budgetAmount - actualAmount (negative means over budget). */
  varianceAmount: bigint;
  /** Integer percentage consumed (0..N), computed via bigint division. */
  consumedPct: number;
  isOverBudget: boolean;
  restated: boolean;
}

export interface BudgetThresholdAlert {
  id: string;
  departmentId: string;
  period: string;
  asset: string;
  thresholdPct: number;
  consumedPct: number;
  actualAmount: bigint;
  budgetAmount: bigint;
  triggeredAt: string;
}

export type OverBudgetPolicyMode = "warn" | "block";

export interface OverBudgetCheckResult {
  allowed: boolean;
  mode: OverBudgetPolicyMode;
  breaches: Array<{
    departmentId: string;
    asset: string;
    projectedAmount: bigint;
    budgetAmount: bigint;
    overageAmount: bigint;
  }>;
  overrideAudit?: {
    approver: string;
    comment: string;
    timestamp: string;
    policyNote: "off_chain_policy_override";
  };
}

/**
 * Validates that department split percentages (in basis points) sum to exactly 10,000 (100%).
 */
export function validateAllocationSplits(splits: readonly AllocationSplit[]): void {
  if (splits.length === 0) {
    throw new Error("At least one department allocation split is required.");
  }
  const seen = new Set<string>();
  let totalBps = 0;
  for (const s of splits) {
    if (!s.departmentId || s.departmentId.trim().length === 0) {
      throw new Error("Allocation split departmentId is required.");
    }
    if (seen.has(s.departmentId)) {
      throw new Error(`Duplicate departmentId '${s.departmentId}' in allocation splits.`);
    }
    seen.add(s.departmentId);
    if (!Number.isInteger(s.bps) || s.bps <= 0 || s.bps > 10_000) {
      throw new Error(`Allocation split bps for '${s.departmentId}' must be an integer in 1..10000.`);
    }
    totalBps += s.bps;
  }
  if (totalBps !== 10_000) {
    throw new Error(`Allocation splits must sum to 10000 bps (100%), got ${totalBps} bps.`);
  }
}

/**
 * Resolves the effective allocation for `subjectId` in `period` using effective-dating.
 * Reassignments effective in a later period never affect prior-period reports.
 */
export function resolveEffectiveAllocation(
  allocations: readonly CostCentreAllocation[],
  subjectId: string,
  period: string,
): CostCentreAllocation | undefined {
  const matching = allocations
    .filter((a) => a.subjectId === subjectId && a.effectiveFromPeriod <= period)
    .sort((a, b) => a.effectiveFromPeriod.localeCompare(b.effectiveFromPeriod));
  return matching.length > 0 ? matching[matching.length - 1] : undefined;
}

/**
 * Splits a bigint amount across validated bps splits without losing a single smallest unit
 * (any integer division remainder is assigned deterministically to the primary/first split).
 */
export function splitBigIntByBps(amount: bigint, splits: readonly AllocationSplit[]): Map<string, bigint> {
  validateAllocationSplits(splits);
  const result = new Map<string, bigint>();
  let allocated = 0n;

  for (let i = 0; i < splits.length; i++) {
    const share = (amount * BigInt(splits[i].bps)) / 10_000n;
    result.set(splits[i].departmentId, share);
    allocated += share;
  }

  const remainder = amount - allocated;
  if (remainder !== 0n) {
    const firstId = splits[0].departmentId;
    result.set(firstId, (result.get(firstId) ?? 0n) + remainder);
  }

  return result;
}

/**
 * Computes budget-vs-actual variance per (department, asset) for a given period.
 * - Unallocated payroll entries are explicitly reported under `UNALLOCATED`.
 * - Separate assets are never merged or FX-converted.
 * - Deleted/merged departments remain reproducible from historical records.
 */
export function computeDepartmentVarianceReport(params: {
  period: string;
  departments: readonly Department[];
  budgets: readonly DepartmentBudget[];
  allocations: readonly CostCentreAllocation[];
  actuals: readonly PayrollActualEntry[];
  /** Fraction of period elapsed in basis points (1..10000) for linear forecast-to-period-end. Default 10000 (end of period). */
  periodElapsedBps?: number;
}): {
  rows: DepartmentVarianceRow[];
  totalsByAsset: Record<string, { budget: bigint; actual: bigint; unallocated: bigint }>;
} {
  const { period, departments, budgets, allocations, actuals } = params;
  const elapsedBps = BigInt(Math.max(1, Math.min(10_000, params.periodElapsedBps ?? 10_000)));
  const deptNameById = new Map<string, string>(departments.map((d) => [d.id, d.name]));
  deptNameById.set(UNALLOCATED_DEPARTMENT_ID, "Unallocated");

  type Accum = {
    departmentId: string;
    asset: string;
    budget: bigint;
    accrued: bigint;
    claimed: bigint;
    restated: boolean;
  };
  const buckets = new Map<string, Accum>();
  const bucketKey = (deptId: string, asset: string) => `${deptId}::${asset}`;
  const getOrInit = (deptId: string, asset: string): Accum => {
    const k = bucketKey(deptId, asset);
    let b = buckets.get(k);
    if (!b) {
      b = { departmentId: deptId, asset, budget: 0n, accrued: 0n, claimed: 0n, restated: false };
      buckets.set(k, b);
    }
    return b;
  };

  for (const b of budgets) {
    if (b.period !== period) continue;
    const acc = getOrInit(b.departmentId, b.asset);
    acc.budget += b.budgetAmount;
  }

  for (const entry of actuals) {
    if (entry.period !== period) continue;
    const eff = resolveEffectiveAllocation(allocations, entry.subjectId, period);
    if (!eff) {
      const unalloc = getOrInit(UNALLOCATED_DEPARTMENT_ID, entry.asset);
      unalloc.accrued += entry.accruedAmount;
      unalloc.claimed += entry.claimedAmount;
      if (entry.isRestatement) unalloc.restated = true;
      continue;
    }

    const accruedShares = splitBigIntByBps(entry.accruedAmount, eff.splits);
    const claimedShares = splitBigIntByBps(entry.claimedAmount, eff.splits);
    for (const split of eff.splits) {
      const acc = getOrInit(split.departmentId, entry.asset);
      acc.accrued += accruedShares.get(split.departmentId) ?? 0n;
      acc.claimed += claimedShares.get(split.departmentId) ?? 0n;
      if (entry.isRestatement) acc.restated = true;
    }
  }

  const rows: DepartmentVarianceRow[] = [];
  const totalsByAsset: Record<string, { budget: bigint; actual: bigint; unallocated: bigint }> = {};

  for (const b of buckets.values()) {
    const actualAmount = b.accrued + b.claimed;
    const forecastAmount = (actualAmount * 10_000n) / elapsedBps;
    const varianceAmount = b.budget - actualAmount;
    const consumedPct = b.budget > 0n ? Number((actualAmount * 100n) / b.budget) : actualAmount > 0n ? 100 : 0;

    rows.push({
      departmentId: b.departmentId,
      departmentName: deptNameById.get(b.departmentId) ?? b.departmentId,
      period,
      asset: b.asset,
      budgetAmount: b.budget,
      accruedAmount: b.accrued,
      claimedAmount: b.claimed,
      actualAmount,
      forecastAmount,
      varianceAmount,
      consumedPct,
      isOverBudget: b.budget > 0n && actualAmount > b.budget,
      restated: b.restated,
    });

    if (!totalsByAsset[b.asset]) {
      totalsByAsset[b.asset] = { budget: 0n, actual: 0n, unallocated: 0n };
    }
    totalsByAsset[b.asset].budget += b.budget;
    totalsByAsset[b.asset].actual += actualAmount;
    if (b.departmentId === UNALLOCATED_DEPARTMENT_ID) {
      totalsByAsset[b.asset].unallocated += actualAmount;
    }
  }

  rows.sort((a, b) =>
    a.asset !== b.asset
      ? a.asset.localeCompare(b.asset)
      : a.departmentId.localeCompare(b.departmentId),
  );

  return { rows, totalsByAsset };
}

/**
 * Evaluates threshold crossings (e.g. 80%, 100%) and fires each alert at most once
 * per (department, period, asset, threshold) using the caller-supplied `firedKeys` set.
 */
export function evaluateBudgetThresholdAlerts(
  rows: readonly DepartmentVarianceRow[],
  budgets: readonly DepartmentBudget[],
  firedKeys: Set<string>,
  nowIso: string = new Date().toISOString(),
): BudgetThresholdAlert[] {
  const thresholdsByKey = new Map<string, number[]>();
  for (const b of budgets) {
    thresholdsByKey.set(`${b.departmentId}::${b.period}::${b.asset}`, b.alertThresholdsPct ?? [80, 100]);
  }

  const emitted: BudgetThresholdAlert[] = [];
  for (const row of rows) {
    if (row.budgetAmount <= 0n) continue;
    const thresholds = thresholdsByKey.get(`${row.departmentId}::${row.period}::${row.asset}`) ?? [80, 100];
    for (const thresholdPct of thresholds) {
      const dedupeKey = `${row.departmentId}::${row.period}::${row.asset}::${thresholdPct}`;
      if (row.consumedPct >= thresholdPct && !firedKeys.has(dedupeKey)) {
        firedKeys.add(dedupeKey);
        emitted.push({
          id: `alert_${dedupeKey}`,
          departmentId: row.departmentId,
          period: row.period,
          asset: row.asset,
          thresholdPct,
          consumedPct: row.consumedPct,
          actualAmount: row.actualAmount,
          budgetAmount: row.budgetAmount,
          triggeredAt: nowIso,
        });
      }
    }
  }

  return emitted;
}

/**
 * Off-chain run-approval budget control (configurable warn vs block, with audited override).
 * Documented as off-chain policy, not on-chain enforcement.
 */
export function evaluateRunApprovalBudgetGate(params: {
  mode: OverBudgetPolicyMode;
  currentRows: readonly DepartmentVarianceRow[];
  proposedRunByDeptAsset: Array<{ departmentId: string; asset: string; amount: bigint }>;
  override?: { approver: string; comment: string };
  nowIso?: string;
}): OverBudgetCheckResult {
  const { mode, currentRows, proposedRunByDeptAsset, override, nowIso = new Date().toISOString() } = params;
  const rowMap = new Map(currentRows.map((r) => [`${r.departmentId}::${r.asset}`, r]));

  const breaches: OverBudgetCheckResult["breaches"] = [];
  for (const item of proposedRunByDeptAsset) {
    const row = rowMap.get(`${item.departmentId}::${item.asset}`);
    if (!row || row.budgetAmount <= 0n) continue;
    const projected = row.actualAmount + item.amount;
    if (projected > row.budgetAmount) {
      breaches.push({
        departmentId: item.departmentId,
        asset: item.asset,
        projectedAmount: projected,
        budgetAmount: row.budgetAmount,
        overageAmount: projected - row.budgetAmount,
      });
    }
  }

  if (breaches.length === 0) {
    return { allowed: true, mode, breaches: [] };
  }

  if (mode === "warn") {
    return { allowed: true, mode, breaches };
  }

  if (override && override.approver.trim().length > 0 && override.comment.trim().length > 0) {
    return {
      allowed: true,
      mode,
      breaches,
      overrideAudit: {
        approver: override.approver.trim(),
        comment: override.comment.trim(),
        timestamp: nowIso,
        policyNote: "off_chain_policy_override",
      },
    };
  }

  return { allowed: false, mode, breaches };
}

/**
 * Exports variance rows to CSV using the exact same computation output as UI totals.
 */
export function exportVarianceReportCsv(rows: readonly DepartmentVarianceRow[]): string {
  const header = [
    "department_id",
    "department_name",
    "period",
    "asset",
    "budget_amount",
    "accrued_amount",
    "claimed_amount",
    "actual_amount",
    "forecast_amount",
    "variance_amount",
    "consumed_pct",
    "over_budget",
    "restated",
  ].join(",");

  const lines = rows.map((r) =>
    [
      r.departmentId,
      `"${r.departmentName.replace(/"/g, '""')}"`,
      r.period,
      r.asset,
      r.budgetAmount.toString(),
      r.accruedAmount.toString(),
      r.claimedAmount.toString(),
      r.actualAmount.toString(),
      r.forecastAmount.toString(),
      r.varianceAmount.toString(),
      String(r.consumedPct),
      String(r.isOverBudget),
      String(r.restated),
    ].join(","),
  );

  return [header, ...lines].join("\n");
}

export function exportVarianceReportJson(rows: readonly DepartmentVarianceRow[]): string {
  return JSON.stringify(
    rows.map((r) => ({
      ...r,
      budgetAmount: r.budgetAmount.toString(),
      accruedAmount: r.accruedAmount.toString(),
      claimedAmount: r.claimedAmount.toString(),
      actualAmount: r.actualAmount.toString(),
      forecastAmount: r.forecastAmount.toString(),
      varianceAmount: r.varianceAmount.toString(),
    })),
    null,
    2,
  );
}

