import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  validateAllocationSplits,
  computeDepartmentVarianceReport,
  evaluateBudgetThresholdAlerts,
  evaluateRunApprovalBudgetGate,
  exportVarianceReportCsv,
  exportVarianceReportJson,
  UNALLOCATED_DEPARTMENT_ID,
  type Department,
  type DepartmentBudget,
  type CostCentreAllocation,
  type PayrollActualEntry,
} from "./department-budgets.ts";

describe("Department Budgets, Cost-Centre Allocation & Variance Reporting (#784)", () => {
  const departments: Department[] = [
    { id: "eng", name: "Engineering", costCentreCode: "CC-100", status: "active", createdAt: "2026-01-01T00:00:00Z" },
    { id: "ops", name: "Operations", costCentreCode: "CC-200", status: "archived", archivedAt: "2026-05-31T00:00:00Z", createdAt: "2026-01-01T00:00:00Z" },
  ];

  it("validates split percentages sum to exactly 10000 bps (100%)", () => {
    assert.doesNotThrow(() =>
      validateAllocationSplits([
        { departmentId: "eng", bps: 6000 },
        { departmentId: "ops", bps: 4000 },
      ]),
    );
    assert.throws(
      () =>
        validateAllocationSplits([
          { departmentId: "eng", bps: 6000 },
          { departmentId: "ops", bps: 3000 },
        ]),
      /sum to 10000 bps/,
    );
    assert.throws(
      () =>
        validateAllocationSplits([
          { departmentId: "eng", bps: 5000 },
          { departmentId: "eng", bps: 5000 },
        ]),
      /Duplicate departmentId/,
    );
  });

  it("reconciles department actuals + unallocated === total payroll actuals and respects effective-dated reassignments", () => {
    const budgets: DepartmentBudget[] = [
      { departmentId: "eng", period: "2026-05", asset: "USDC", budgetAmount: 100_000n },
      { departmentId: "eng", period: "2026-06", asset: "USDC", budgetAmount: 100_000n },
      { departmentId: "ops", period: "2026-05", asset: "USDC", budgetAmount: 50_000n },
    ];

    const allocations: CostCentreAllocation[] = [
      { subjectId: "emp_1", effectiveFromPeriod: "2026-05", splits: [{ departmentId: "eng", bps: 6000 }, { departmentId: "ops", bps: 4000 }] },
      // Reassignment effective next period must NOT rewrite 2026-05 history
      { subjectId: "emp_1", effectiveFromPeriod: "2026-06", splits: [{ departmentId: "eng", bps: 10000 }] },
    ];

    const actuals: PayrollActualEntry[] = [
      { id: "a1", subjectId: "emp_1", period: "2026-05", asset: "USDC", accruedAmount: 10_000n, claimedAmount: 40_000n },
      { id: "a2", subjectId: "emp_unassigned", period: "2026-05", asset: "USDC", accruedAmount: 0n, claimedAmount: 15_000n },
      // Separate asset reported independently (no invented FX conversion)
      { id: "a3", subjectId: "emp_1", period: "2026-05", asset: "EURC", accruedAmount: 0n, claimedAmount: 5_000n },
    ];

    const mayReport = computeDepartmentVarianceReport({
      period: "2026-05",
      departments,
      budgets,
      allocations,
      actuals,
    });

    const engUsdc = mayReport.rows.find((r) => r.departmentId === "eng" && r.asset === "USDC")!;
    const opsUsdc = mayReport.rows.find((r) => r.departmentId === "ops" && r.asset === "USDC")!;
    const unallocUsdc = mayReport.rows.find((r) => r.departmentId === UNALLOCATED_DEPARTMENT_ID && r.asset === "USDC")!;

    assert.equal(engUsdc.actualAmount, 30_000n);
    assert.equal(opsUsdc.actualAmount, 20_000n);
    assert.equal(unallocUsdc.actualAmount, 15_000n);
    assert.equal(
      engUsdc.actualAmount + opsUsdc.actualAmount + unallocUsdc.actualAmount,
      65_000n,
      "department actuals + unallocated equals total USDC payroll actuals",
    );
    assert.equal(mayReport.totalsByAsset.USDC.actual, 65_000n);
    assert.equal(mayReport.totalsByAsset.EURC.actual, 5_000n);

    // Export matches UI totals identically
    const csv = exportVarianceReportCsv(mayReport.rows);
    assert.ok(csv.includes("eng,\"Engineering\",2026-05,USDC,100000,6000,24000,30000"));
    const parsedJson = JSON.parse(exportVarianceReportJson(mayReport.rows));
    assert.equal(parsedJson.length, mayReport.rows.length);
  });

  it("fires threshold alerts once per crossing per period and enforces warn/block gates with override audit", () => {
    const budgets: DepartmentBudget[] = [
      { departmentId: "eng", period: "2026-06", asset: "USDC", budgetAmount: 100_000n, alertThresholdsPct: [80, 100] },
    ];
    const report = computeDepartmentVarianceReport({
      period: "2026-06",
      departments,
      budgets,
      allocations: [{ subjectId: "emp_1", effectiveFromPeriod: "2026-01", splits: [{ departmentId: "eng", bps: 10000 }] }],
      actuals: [{ id: "a1", subjectId: "emp_1", period: "2026-06", asset: "USDC", accruedAmount: 0n, claimedAmount: 85_000n }],
    });

    const fired = new Set<string>();
    const first = evaluateBudgetThresholdAlerts(report.rows, budgets, fired);
    assert.equal(first.length, 1);
    assert.equal(first[0].thresholdPct, 80);

    // Re-evaluating same period does not re-fire 80% alert
    const second = evaluateBudgetThresholdAlerts(report.rows, budgets, fired);
    assert.equal(second.length, 0);

    // Block mode denies over-budget run without override, allows with audited override
    const blocked = evaluateRunApprovalBudgetGate({
      mode: "block",
      currentRows: report.rows,
      proposedRunByDeptAsset: [{ departmentId: "eng", asset: "USDC", amount: 25_000n }],
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.breaches[0].overageAmount, 10_000n);

    const overridden = evaluateRunApprovalBudgetGate({
      mode: "block",
      currentRows: report.rows,
      proposedRunByDeptAsset: [{ departmentId: "eng", asset: "USDC", amount: 25_000n }],
      override: { approver: "cfo@company.com", comment: "Approved Q2 hiring surge" },
    });
    assert.equal(overridden.allowed, true);
    assert.equal(overridden.overrideAudit?.approver, "cfo@company.com");
    assert.equal(overridden.overrideAudit?.policyNote, "off_chain_policy_override");
  });
});

