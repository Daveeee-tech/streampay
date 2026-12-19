"use client";

/**
 * Department budgets + off-cycle payments (#784/#785), wired into the
 * payroll planning flow. Department cost comes from the saved roster
 * (each active employee's salaryPerPeriod allocated 100% to their roster
 * department; employees without a department land in UNALLOCATED).
 * Budgets are entered per department/asset here and variance, threshold
 * alerts, and CSV/JSON export all use the same computation path
 * (`lib/payroll/department-budgets`). Off-cycle drafts use the register's
 * duplicate protection and maker-checker approval; execution is NOT wired
 * to a payment rail here, so no money moves from this panel.
 */
import { useMemo, useRef, useState } from "react";
import { useT } from "@/lib/i18n/provider";
import type { RosterEmployee } from "@/lib/payroll-roster";
import {
  computeDepartmentVarianceReport,
  evaluateBudgetThresholdAlerts,
  exportVarianceReportCsv,
  exportVarianceReportJson,
  type Department,
  type DepartmentBudget,
} from "@/lib/payroll/department-budgets";
import {
  OffCyclePayrollRegister,
  type OffCyclePayment,
  type OffCycleReasonCode,
} from "@/lib/payroll/off-cycle";

const REASON_CODES: OffCycleReasonCode[] = [
  "bonus",
  "correction",
  "advance",
  "termination",
  "other",
];

function download(name: string, text: string, type: string) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export default function PayrollBudgetsPanel({
  roster,
  address,
}: {
  roster: RosterEmployee[];
  address?: string | null;
}) {
  const t = useT();
  const period = new Date().toISOString().slice(0, 7);
  const [budgetInputs, setBudgetInputs] = useState<Record<string, string>>({});
  const [register] = useState(() => new OffCyclePayrollRegister());
  const counterRef = useRef(0);
  const [offCycle, setOffCycle] = useState<OffCyclePayment[]>([]);
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("");
  const [asset, setAsset] = useState("");
  const [reason, setReason] = useState<OffCycleReasonCode>("bonus");
  const [approver, setApprover] = useState("");
  const [message, setMessage] = useState("");

  const active = useMemo(
    () => roster.filter((e) => e.status === "active"),
    [roster],
  );

  const { rows, alerts } = useMemo(() => {
    const departments: Department[] = [
      ...new Set(active.map((e) => e.department?.trim()).filter(Boolean)),
    ].map((name) => ({
      id: name as string,
      name: name as string,
      costCentreCode: name as string,
      status: "active" as const,
      createdAt: `${period}-01T00:00:00Z`,
    }));
    const budgets: DepartmentBudget[] = Object.entries(budgetInputs)
      .filter(([, v]) => /^\d+$/.test(v.trim()) && BigInt(v.trim()) > 0n)
      .map(([key, v]) => {
        const [departmentId, budgetAsset] = key.split("::");
        return {
          departmentId,
          period,
          asset: budgetAsset,
          budgetAmount: BigInt(v.trim()),
          alertThresholdsPct: [80, 100],
        };
      });
    const report = computeDepartmentVarianceReport({
      period,
      departments,
      budgets,
      allocations: active
        .filter((e) => e.department?.trim())
        .map((e) => ({
          subjectId: e.id,
          effectiveFromPeriod: period,
          splits: [{ departmentId: e.department!.trim(), bps: 10_000 }],
        })),
      actuals: active.map((e) => ({
        id: e.id,
        subjectId: e.id,
        period,
        asset: e.assetId,
        accruedAmount: e.salaryPerPeriod,
        claimedAmount: 0n,
      })),
    });
    return {
      rows: report.rows,
      alerts: evaluateBudgetThresholdAlerts(report.rows, budgets, new Set()),
    };
  }, [active, budgetInputs, period]);

  function createOffCycle() {
    setMessage("");
    try {
      if (!/^\d+$/.test(amount.trim())) throw new Error(t("payrollBudgets.amountInvalid"));
      counterRef.current += 1;
      const { payment } = register.create({
        id: `oc_${counterRef.current}`,
        idempotencyKey: `idem_${counterRef.current}_${recipient.trim()}`,
        recipient: recipient.trim(),
        asset: asset.trim() || active[0]?.assetId || "XLM",
        amount: BigInt(amount.trim()),
        reasonCode: reason,
        note: reason === "other" ? "other" : undefined,
        relatedPeriod: period,
        requestedBy: address || "operator",
        finalAccrualRule: reason === "termination" ? "run_to_end" : undefined,
        recoveryPeriods: reason === "advance" ? [period] : undefined,
      });
      setOffCycle(register.list());
      setMessage(`${payment.id}: ${payment.status}`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  function approveOffCycle(id: string) {
    setMessage("");
    try {
      register.approve(id, approver.trim());
      setOffCycle([...register.list()]);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div>
      <h3>{t("payrollBudgets.title")}</h3>
      <p className="muted">{t("payrollBudgets.intro", { period })}</p>
      {active.length === 0 ? (
        <p className="muted">{t("payrollBudgets.empty")}</p>
      ) : (
        <>
          <table>
            <thead>
              <tr>
                <th>{t("payrollBudgets.department")}</th>
                <th>{t("form.asset")}</th>
                <th>{t("payrollBudgets.budget")}</th>
                <th>{t("payrollBudgets.rosterCost")}</th>
                <th>{t("payrollBudgets.variance")}</th>
                <th>{t("payrollBudgets.consumed")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const key = `${row.departmentId}::${row.asset}`;
                return (
                  <tr key={key}>
                    <td>{row.departmentName}</td>
                    <td>{row.asset}</td>
                    <td>
                      <input
                        inputMode="numeric"
                        aria-label={`${t("payrollBudgets.budget")} ${row.departmentName} ${row.asset}`}
                        value={budgetInputs[key] ?? ""}
                        onChange={(e) =>
                          setBudgetInputs((prev) => ({ ...prev, [key]: e.target.value }))
                        }
                      />
                    </td>
                    <td>{row.actualAmount.toString()}</td>
                    <td>{row.varianceAmount.toString()}</td>
                    <td>{row.budgetAmount > 0n ? `${row.consumedPct}%` : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {alerts.map((alert) => (
            <p key={alert.id} role="alert" className="err">
              {t("payrollBudgets.alert", {
                department: alert.departmentId,
                pct: alert.consumedPct,
                threshold: alert.thresholdPct,
              })}
            </p>
          ))}
          <div className="row">
            <button
              type="button"
              onClick={() =>
                download("department-variance.csv", exportVarianceReportCsv(rows), "text/csv")
              }
            >
              {t("payrollReport.exportCsv")}
            </button>
            <button
              type="button"
              onClick={() =>
                download(
                  "department-variance.json",
                  exportVarianceReportJson(rows),
                  "application/json",
                )
              }
            >
              {t("payrollReport.exportJson")}
            </button>
          </div>
        </>
      )}

      <h3>{t("payrollBudgets.offCycleTitle")}</h3>
      <p className="muted">{t("payrollBudgets.offCycleIntro")}</p>
      <div className="row">
        <label>
          {t("payrollBudgets.recipient")}{" "}
          <input value={recipient} onChange={(e) => setRecipient(e.target.value)} />
        </label>
        <label>
          {t("payrollBudgets.amount")}{" "}
          <input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label>
          {t("form.asset")}{" "}
          <input value={asset} onChange={(e) => setAsset(e.target.value)} />
        </label>
        <label>
          {t("payrollBudgets.reason")}{" "}
          <select value={reason} onChange={(e) => setReason(e.target.value as OffCycleReasonCode)}>
            {REASON_CODES.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={createOffCycle}>
          {t("payrollBudgets.createDraft")}
        </button>
      </div>
      <div className="row">
        <label>
          {t("payrollBudgets.approver")}{" "}
          <input value={approver} onChange={(e) => setApprover(e.target.value)} />
        </label>
      </div>
      <ul>
        {offCycle.map((payment) => (
          <li key={payment.id}>
            {payment.id}: {payment.recipient} {payment.amount.toString()} {payment.asset} (
            {payment.reasonCode}) — {payment.status}{" "}
            {payment.status === "draft" && (
              <button type="button" onClick={() => approveOffCycle(payment.id)}>
                {t("payrollBudgets.approve")}
              </button>
            )}
          </li>
        ))}
      </ul>
      {message && <p role="status">{message}</p>}
    </div>
  );
}
