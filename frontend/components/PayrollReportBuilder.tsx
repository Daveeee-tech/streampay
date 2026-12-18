"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n/provider";
import {
  buildPayrollReport,
  serializePayrollReportCsv,
  serializePayrollReportJson,
  type AssetValuationInput,
  type PayrollAggregateRow,
} from "@/lib/payroll-report";

interface PayrollReportBuilderProps {
  rows: PayrollAggregateRow[];
}

export default function PayrollReportBuilder({ rows }: PayrollReportBuilderProps) {
  const t = useT();
  const tokens = [...new Set(rows.map((r) => r.token))];
  const [valuations, setValuations] = useState<Record<string, AssetValuationInput>>(() =>
    Object.fromEntries(
      tokens.map((token) => [
        token,
        {
          token,
          currency: "USD",
          unitPrice: "",
          decimals: 7,
          source: "Manual",
          asOfDate: new Date().toISOString().slice(0, 10),
        },
      ])
    )
  );

  const report = buildPayrollReport(rows, Object.values(valuations));

  function downloadClientSide(content: string, filename: string, mime: string) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <section className="card" style={{ marginTop: 20 }}>
      <h2 style={{ fontSize: 18, margin: "0 0 8px 0" }}>
        {t("payrollReport.title")}
      </h2>
      <p className="muted" style={{ fontSize: 13 }}>
        {t("payrollReport.note")}
      </p>

      {tokens.map((token) => {
        const v = valuations[token] ?? {
          token,
          currency: "USD",
          unitPrice: "",
          decimals: 7,
          source: "Manual",
          asOfDate: new Date().toISOString().slice(0, 10),
        };
        return (
          <div key={token} style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
            <span className="mono" style={{ minWidth: 100 }}>{token}</span>
            <input
              aria-label={t("payrollReport.currencyAria", { token })}
              value={v.currency}
              onChange={(e) =>
                setValuations((prev) => ({ ...prev, [token]: { ...v, currency: e.target.value } }))
              }
              placeholder={t("payrollReport.currencyPlaceholder")}
              style={{ maxWidth: 80 }}
            />
            <input
              aria-label={t("payrollReport.unitPriceAria", { token })}
              value={v.unitPrice}
              onChange={(e) =>
                setValuations((prev) => ({ ...prev, [token]: { ...v, unitPrice: e.target.value } }))
              }
              placeholder={t("payrollReport.unitPricePlaceholder")}
              style={{ maxWidth: 120 }}
            />
            <input
              aria-label={t("payrollReport.sourceAria", { token })}
              value={v.source}
              onChange={(e) =>
                setValuations((prev) => ({ ...prev, [token]: { ...v, source: e.target.value } }))
              }
              placeholder={t("payrollReport.sourcePlaceholder")}
              style={{ maxWidth: 140 }}
            />
            <input
              aria-label={t("payrollReport.asOfAria", { token })}
              type="date"
              value={v.asOfDate}
              onChange={(e) =>
                setValuations((prev) => ({ ...prev, [token]: { ...v, asOfDate: e.target.value } }))
              }
              style={{ maxWidth: 150 }}
            />
          </div>
        );
      })}

      {report.combined ? (
        <div className="ok" style={{ margin: "12px 0" }}>
          {t("payrollReport.combined", {
            currency: report.combined.currency,
            source: report.combined.source_summary,
            date: report.combined.as_of_date,
            funded: report.combined.total_funded,
            claimed: report.combined.total_claimed,
            refunded: report.combined.total_refunded,
          })}
        </div>
      ) : (
        <div className="muted" style={{ margin: "12px 0", fontSize: 13 }}>
          {t("payrollReport.missing", {
            missing: report.missing_valuations.join(", ") || t("payrollReport.none"),
          })}
        </div>
      )}

      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          onClick={() =>
            downloadClientSide(
              serializePayrollReportCsv(report),
              "streampay-payroll-report.csv",
              "text/csv"
            )
          }
        >
          {t("payrollReport.exportCsv")}
        </button>
        <button
          type="button"
          onClick={() =>
            downloadClientSide(
              serializePayrollReportJson(report),
              "streampay-payroll-report.json",
              "application/json"
            )
          }
        >
          {t("payrollReport.exportJson")}
        </button>
      </div>
    </section>
  );
}
