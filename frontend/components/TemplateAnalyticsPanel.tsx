"use client";

import React, { useEffect, useState } from "react";
import { useT } from "../lib/i18n/provider";

export type TemplateAnalyticsItem =
  | {
      template_id: number;
      template_version: number;
      token: string;
      suppressed: true;
      suppression_reason: "cohort_below_threshold";
      min_cohort_size: number;
    }
  | {
      template_id: number;
      template_version: number;
      token: string;
      suppressed: false;
      instantiations: string;
      active_streams: string;
      completed_streams: string;
      cancelled_streams: string;
      funded: string;
      claimed: string;
      settled: string;
      refunded: string;
      median_duration_to_cancel_seconds: number | null;
    };

export interface TemplateAnalyticsStaleness {
  watermark_ledger: number;
  lag_ms: number;
  lag_events: number;
  in_slo: boolean;
  dirty: boolean;
}

interface TemplateAnalyticsResponse {
  view: "template_totals";
  data: TemplateAnalyticsItem[];
  staleness: TemplateAnalyticsStaleness;
  waited_ms: number;
}

export default function TemplateAnalyticsPanel() {
  const t = useT();
  const [rows, setRows] = useState<TemplateAnalyticsItem[]>([]);
  const [staleness, setStaleness] = useState<TemplateAnalyticsStaleness | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const base = process.env.NEXT_PUBLIC_INDEXER_URL?.replace(/\/+$/, "") ?? "";
        const res = await fetch(`${base}/api/analytics/templates`, {
          headers: { Accept: "application/json" },
        });
        if (!res.ok) {
          throw new Error(`Template analytics unavailable (HTTP ${res.status})`);
        }
        const body = (await res.json()) as TemplateAnalyticsResponse;
        if (!cancelled) {
          setRows(Array.isArray(body.data) ? body.data : []);
          setStaleness(body.staleness ?? null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section
      className="card"
      aria-labelledby="template-analytics-title"
      style={{ marginTop: "2.5rem" }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: "0.5rem" }}>
        <h2 id="template-analytics-title" style={{ fontSize: "1.15rem" }}>
          {t("templateAnalytics.title")}
        </h2>
        {staleness && (
          <span
            role="status"
            style={{ fontSize: "0.8rem", color: "var(--foreground-muted)" }}
          >
            {t("templateAnalytics.freshness", {
              ledger: staleness.watermark_ledger,
              lagSeconds: Math.round(staleness.lag_ms / 1000),
              events: staleness.lag_events,
              status: staleness.in_slo
                ? t("templateAnalytics.inSlo")
                : t("templateAnalytics.stale"),
            })}
          </span>
        )}
      </div>

      <p className="muted" style={{ fontSize: "0.85rem", marginTop: "0.35rem" }}>
        {t("templateAnalytics.note")}
      </p>

      {loading && <p aria-busy="true">{t("templateAnalytics.loading")}</p>}
      {error && (
        <p role="status" style={{ color: "var(--foreground-muted)", fontSize: "0.85rem" }}>
          {error}
        </p>
      )}

      {!loading && !error && rows.length === 0 && (
        <p className="muted" style={{ fontSize: "0.85rem" }}>
          {t("templateAnalytics.empty")}
        </p>
      )}

      {rows.length > 0 && (
        <div style={{ overflowX: "auto", marginTop: "0.75rem" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" }}>
            <thead>
              <tr>
                <th align="left">{t("templateAnalytics.template")}</th>
                <th align="left">{t("templateAnalytics.token")}</th>
                <th align="right">{t("templateAnalytics.instantiations")}</th>
                <th align="right">{t("templateAnalytics.active")}</th>
                <th align="right">{t("templateAnalytics.completed")}</th>
                <th align="right">{t("templateAnalytics.cancelled")}</th>
                <th align="right">{t("templateAnalytics.funded")}</th>
                <th align="right">{t("templateAnalytics.claimed")}</th>
                <th align="right">{t("templateAnalytics.settled")}</th>
                <th align="right">{t("templateAnalytics.refunded")}</th>
                <th align="right">{t("templateAnalytics.medianCancel")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const key = `${row.template_id}-${row.template_version}-${row.token}`;
                if (row.suppressed) {
                  return (
                    <tr key={key}>
                      <td>
                        {t("templateAnalytics.version", {
                          id: row.template_id,
                          version: row.template_version,
                        })}
                      </td>
                      <td>
                        <code>{row.token.slice(0, 10)}…</code>
                      </td>
                      <td colSpan={9} style={{ color: "var(--foreground-muted)" }}>
                        {t("templateAnalytics.suppressed", {
                          minCohort: row.min_cohort_size,
                        })}
                      </td>
                    </tr>
                  );
                }
                return (
                  <tr key={key}>
                    <td>
                      {t("templateAnalytics.version", {
                        id: row.template_id,
                        version: row.template_version,
                      })}
                    </td>
                    <td>
                      <code>{row.token.slice(0, 10)}…</code>
                    </td>
                    <td align="right">{row.instantiations}</td>
                    <td align="right">{row.active_streams}</td>
                    <td align="right">{row.completed_streams}</td>
                    <td align="right">{row.cancelled_streams}</td>
                    <td align="right">{row.funded}</td>
                    <td align="right">{row.claimed}</td>
                    <td align="right">{row.settled}</td>
                    <td align="right">{row.refunded}</td>
                    <td align="right">
                      {row.median_duration_to_cancel_seconds !== null
                        ? `${row.median_duration_to_cancel_seconds}s`
                        : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
