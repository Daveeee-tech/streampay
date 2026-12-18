"use client";

import { useState } from "react";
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
        Multi-Currency Payroll Report (UTC Periods, Client-Side Export)
      </h2>
      <p className="muted" style={{ fontSize: 13 }}>
        Per-asset totals are never summed across assets without explicit user-supplied valuations.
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
              aria-label={`${token} valuation currency`}
              value={v.currency}
              onChange={(e) =>
                setValuations((prev) => ({ ...prev, [token]: { ...v, currency: e.target.value } }))
              }
              placeholder="USD"
              style={{ maxWidth: 80 }}
            />
            <input
              aria-label={`${token} unit price`}
              value={v.unitPrice}
              onChange={(e) =>
                setValuations((prev) => ({ ...prev, [token]: { ...v, unitPrice: e.target.value } }))
              }
              placeholder="Unit price"
              style={{ maxWidth: 120 }}
            />
            <input
              aria-label={`${token} valuation source`}
              value={v.source}
              onChange={(e) =>
                setValuations((prev) => ({ ...prev, [token]: { ...v, source: e.target.value } }))
              }
              placeholder="Source"
              style={{ maxWidth: 140 }}
            />
            <input
              aria-label={`${token} as-of date`}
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
          Combined ({report.combined.currency}, {report.combined.source_summary} as of{" "}
          {report.combined.as_of_date}): Funded {report.combined.total_funded} | Claimed{" "}
          {report.combined.total_claimed} | Refunded {report.combined.total_refunded}
        </div>
      ) : (
        <div className="muted" style={{ margin: "12px 0", fontSize: 13 }}>
          Combined total withheld until all assets have valuations (missing:{" "}
          {report.missing_valuations.join(", ") || "none"}).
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
          Export CSV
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
          Export JSON
        </button>
      </div>
    </section>
  );
}
