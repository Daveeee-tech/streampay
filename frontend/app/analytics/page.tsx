/**
 * Analytics dashboard page — Issue #96.
 *
 * Lazy-loaded: the charting components are loaded only when this route is
 * visited, keeping the initial bundle unaffected.
 *
 * Bundle impact: chart components are lazy-loaded with React.lazy + Suspense,
 * no charting library is added to the root bundle. We use SVG-only charts
 * implemented inline to avoid any third-party charting dependency, keeping
 * the bundle delta to zero.
 */
"use client";

import React, { Suspense, lazy, useState, useEffect, useCallback } from "react";
import {
  forecastIncome,
  buildAggregatedTimeSeries,
  DATA_SOURCE_NOTE,
  type AnalyticsStream,
} from "../../lib/analytics";
import { fetchStreamsFor } from "../../lib/stellar";
import { useT } from "../../lib/i18n/provider";
import EmptyState from "../../components/EmptyState";
import PayrollReportBuilder from "../../components/PayrollReportBuilder";
import type { PayrollAggregateRow, PayrollPeriod } from "../../lib/payroll-report";
import TemplateAnalyticsPanel from "../../components/TemplateAnalyticsPanel";

// Lazy-loaded chart components.
const TimeSeriesChart = lazy(() => import("../../components/charts/TimeSeriesChart"));
const ForecastSummary = lazy(() => import("../../components/charts/ForecastSummary"));
const StreamProjectionTable = lazy(
  () => import("../../components/charts/StreamProjectionTable")
);

// ── Window selector ───────────────────────────────────────────────────────────

type Window = "7d" | "30d" | "90d" | "all";

const WINDOW_DAYS: Record<Window, number> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
  all: 0,
};

// ── Page ──────────────────────────────────────────────────────────────────────

export default function AnalyticsPage() {
  const t = useT();
  const [address, setAddress] = useState("");
  const [streams, setStreams] = useState<AnalyticsStream[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [window, setWindow] = useState<Window>("30d");
  const [staleNote, setStaleNote] = useState<string | null>(null);
  const [now, setNow] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [payrollPeriod, setPayrollPeriod] = useState<PayrollPeriod>("month");
  const [payrollRows, setPayrollRows] = useState<PayrollAggregateRow[]>([]);
  const [payrollLoading, setPayrollLoading] = useState(true);
  const [payrollError, setPayrollError] = useState<string | null>(null);

  // Payroll aggregates come from the indexer via the server proxy; the
  // builder only adds client-side valuations and CSV/JSON export.
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/payroll-report?period=${payrollPeriod}`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `Payroll report request failed (HTTP ${res.status})`);
        }
        if (!cancelled) {
          setPayrollRows(Array.isArray(data.data) ? data.data : []);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setPayrollRows([]);
          setPayrollError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setPayrollLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [payrollPeriod]);

  // Ticker for live projections.
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Math.floor(Date.now() / 1000));
    }, 60_000);
    return () => clearInterval(timer);
  }, []);

  const load = useCallback(async () => {
    if (!address.trim()) return;
    setLoading(true);
    setError(null);
    setStaleNote(null);
    try {
      const raw = await fetchStreamsFor(address.trim(), "recipient");
      const mapped: AnalyticsStream[] = raw.map((s) => ({
        id: String(s.id),
        token: String(s.token),
        deposit: BigInt(String(s.deposit)),
        withdrawn: BigInt(String(s.withdrawn)),
        startTime: Number(s.startTime),
        endTime: Number(s.endTime),
        status: String(s.status),
      }));
      setStreams(mapped);
      setStaleNote(DATA_SOURCE_NOTE);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [address]);

  // Active streams only.
  const active = streams.filter((s) => s.status === "Active");
  // Group by token.
  const tokenGroups = active.reduce<Record<string, AnalyticsStream[]>>((acc, s) => {
    (acc[s.token] ??= []).push(s);
    return acc;
  }, {});

  // Determine chart window.
  const windowDays = WINDOW_DAYS[window];
  const fromTime =
    windowDays === 0
      ? Math.min(...(active.map((s) => s.startTime).concat([now - 86400])))
      : now - windowDays * 86_400;
  const toTime = now + 7 * 86_400; // always show 7 days ahead

  const forecast30 = forecastIncome(active, now, 30);
  const forecast90 = forecastIncome(active, now, 90);

  return (
    <main className="analytics-page" style={{ maxWidth: 900, margin: "0 auto", padding: "2rem 1rem" }}>
      <h1 style={{ fontSize: "1.6rem", marginBottom: "0.5rem" }}>Stream Analytics</h1>
      <p style={{ color: "var(--foreground-muted)", marginBottom: "1.5rem", fontSize: "0.9rem" }}>
        Accrued-vs-claimed history, per-stream projections, and aggregate income forecast.
      </p>

      {/* Address input */}
      <div style={{ display: "flex", gap: "0.5rem", marginBottom: "1.5rem" }}>
        <input
          type="text"
          placeholder="Stellar address (G…)"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && load()}
          style={{ flex: 1, padding: "0.5rem 0.75rem", borderRadius: 6, border: "1px solid var(--border-control)", fontSize: "0.95rem" }}
          aria-label="Stellar address to analyse"
        />
        <button
          onClick={load}
          disabled={loading || !address.trim()}
          style={{ padding: "0.5rem 1.25rem", borderRadius: 6, background: "var(--accent-strong)", color: "var(--foreground-on-accent)", border: "none", cursor: "pointer" }}
        >
          {loading ? "Loading…" : "Analyse"}
        </button>
      </div>

      {error && (
        <p role="alert" style={{ color: "var(--status-danger)", marginBottom: "1rem" }}>
          Error: {error}
        </p>
      )}

      {/* Window selector */}
      {active.length > 0 && (
        <div style={{ display: "flex", gap: "0.5rem", marginBottom: "1.5rem" }}>
          {(["7d", "30d", "90d", "all"] as Window[]).map((w) => (
            <button
              key={w}
              onClick={() => setWindow(w)}
              style={{
                padding: "0.3rem 0.8rem",
                borderRadius: 5,
                border: "1px solid var(--border-control)",
                background: window === w ? "var(--accent-strong)" : "var(--surface-subtle)",
                color: window === w ? "var(--foreground-on-accent)" : "var(--foreground-default)",
                cursor: "pointer",
                fontWeight: window === w ? 600 : 400,
              }}
              aria-pressed={window === w}
            >
              {w}
            </button>
          ))}
        </div>
      )}

      {/* Empty / partial states */}
      {!loading && streams.length === 0 && (
        <div className="card">
          <EmptyState
            headingLevel={2}
            title={t("empty.analytics.title")}
            body={t("empty.analytics.body")}
            action={{ href: "/", label: t("empty.analytics.action") }}
          />
        </div>
      )}
      {!loading && streams.length > 0 && active.length === 0 && (
        <p style={{ color: "var(--foreground-muted)" }}>No active streams — showing history only.</p>
      )}

      {/* Forecast summary — lazy */}
      {active.length > 0 && (
        <Suspense fallback={<div aria-busy="true">Loading forecast…</div>}>
          <ForecastSummary forecast30={forecast30} forecast90={forecast90} />
        </Suspense>
      )}

      {/* Per-token time-series charts — lazy */}
      {Object.entries(tokenGroups).map(([token, tokenStreams]) => {
        const pts = buildAggregatedTimeSeries(tokenStreams, fromTime, toTime, 60);
        const shortToken = token.slice(0, 12) + "…";
        return (
          <section key={token} style={{ marginTop: "2rem" }}>
            <h2 style={{ fontSize: "1.1rem", marginBottom: "0.5rem" }}>
              Token <span style={{ fontFamily: "monospace" }}>{shortToken}</span>
            </h2>
            <Suspense fallback={<div aria-busy="true">Rendering chart…</div>}>
              <TimeSeriesChart
                points={pts}
                title={`Accrued vs Claimed — ${tokenStreams.length} stream${tokenStreams.length !== 1 ? "s" : ""}`}
              />
            </Suspense>
          </section>
        );
      })}

      {/* Per-stream projection table — lazy */}
      {active.length > 0 && (
        <section style={{ marginTop: "2.5rem" }}>
          <h2 style={{ fontSize: "1.1rem", marginBottom: "0.75rem" }}>Stream Projections</h2>
          <Suspense fallback={<div aria-busy="true">Loading projections…</div>}>
            <StreamProjectionTable streams={active} nowSeconds={now} />
          </Suspense>
        </section>
      )}

      {/* Payroll reporting (#802): indexer aggregates + client-side export */}
      <section style={{ marginTop: "2.5rem" }}>
        <h2 style={{ fontSize: "1.1rem", marginBottom: "0.75rem" }}>{t("analytics.payrollTitle")}</h2>
        <div style={{ display: "flex", gap: "0.5rem", marginBottom: "1rem" }}>
          {(["day", "week", "month"] as PayrollPeriod[]).map((p) => (
            <button
              key={p}
              onClick={() => {
                setPayrollLoading(true);
                setPayrollError(null);
                setPayrollPeriod(p);
              }}
              style={{
                padding: "0.3rem 0.8rem",
                borderRadius: 5,
                border: "1px solid var(--border-control)",
                background: payrollPeriod === p ? "var(--accent-strong)" : "var(--surface-subtle)",
                color: payrollPeriod === p ? "var(--foreground-on-accent)" : "var(--foreground-default)",
                cursor: "pointer",
                fontWeight: payrollPeriod === p ? 600 : 400,
              }}
              aria-pressed={payrollPeriod === p}
            >
              {p}
            </button>
          ))}
        </div>
        {payrollLoading && <p aria-busy="true">{t("analytics.payrollLoading")}</p>}
        {payrollError && (
          <p role="alert" style={{ color: "var(--status-danger)" }}>
            {t("analytics.payrollUnavailable", { error: payrollError })}
          </p>
        )}
        {!payrollLoading && !payrollError && payrollRows.length === 0 && (
          <p style={{ color: "var(--foreground-muted)" }}>
            {t("analytics.payrollEmpty")}
          </p>
        )}
        {payrollRows.length > 0 && (
          <PayrollReportBuilder
            key={[...new Set(payrollRows.map((r) => r.token))].sort().join(",")}
            rows={payrollRows}
          />
        )}
      </section>
      {/* Template adoption & outcome aggregates (#795) */}
      <TemplateAnalyticsPanel />

      {/* Data-source notice */}
      {staleNote && (
        <p style={{ color: "var(--foreground-muted)", fontSize: "0.75rem", marginTop: "2rem", borderTop: "1px solid var(--border-default)", paddingTop: "1rem" }}>
          ℹ {staleNote}
        </p>
      )}
    </main>
  );
}
