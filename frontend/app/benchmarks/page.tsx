"use client";

import Link from "next/link";
import { useT } from "@/lib/i18n/provider";
import { useState, useId } from "react";
import {
  BENCHMARK_METADATA,
  ECONOMIC_ASSUMPTIONS,
  STORAGE_AXIS,
  RENT_AXIS,
  OPERATIONS_BENCHMARK,
  CITATIONS,
  calculateLifecycleCost,
} from "@/lib/benchmark-data";

export default function BenchmarkDashboardPage() {
  const t = useT();
  const [unitMode, setUnitMode] = useState<"usd" | "native">("usd");
  const [durationDays, setDurationDays] = useState<number>(30);
  const [claimsCount, setClaimsCount] = useState<number>(4);
  const [depositUsd, setDepositUsd] = useState<number>(3000);
  const [rawCopied, setRawCopied] = useState<boolean>(false);

  const durationInputId = useId();
  const claimsInputId = useId();
  const depositInputId = useId();
  const unitToggleId = useId();

  const lifecycle = calculateLifecycleCost(durationDays, claimsCount, depositUsd);

  const copyRawJson = () => {
    const rawData = {
      metadata: BENCHMARK_METADATA,
      assumptions: ECONOMIC_ASSUMPTIONS,
      storage: STORAGE_AXIS,
      rent: RENT_AXIS,
      operations: OPERATIONS_BENCHMARK,
      citations: CITATIONS,
    };
    navigator.clipboard.writeText(JSON.stringify(rawData, null, 2));
    setRawCopied(true);
    setTimeout(() => setRawCopied(false), 2500);
  };

  return (
    <div style={{ maxWidth: 1160, margin: "0 auto", padding: "2.5rem 1.5rem 5rem" }}>
      {/* Navigation Header */}
      <nav aria-label={t("benchmarks.breadcrumb")} style={{ marginBottom: "1.5rem" }}>
        <Link
          href="/"
          id="back-home-link"
          style={{
            color: "var(--accent2)",
            textDecoration: "none",
            fontSize: "0.875rem",
            display: "inline-flex",
            alignItems: "center",
            gap: "0.4rem",
            fontWeight: 500,
          }}
        >
          <span aria-hidden="true">←</span> {t("benchmarks.backToApp")}</Link>
      </nav>

      {/* Hero Section */}
      <header style={{ marginBottom: "2.5rem" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap", marginBottom: "0.75rem" }}>
          <span
            style={{
              background: "var(--status-info-subtle)",
              color: "var(--accent2)",
              padding: "0.25rem 0.75rem",
              borderRadius: "9999px",
              fontSize: "0.8125rem",
              fontWeight: 600,
              border: "1px solid var(--status-info-border)",
            }}
          >
            {t("benchmarks.publicReproducible")}</span>
          <span
            style={{
              background: "var(--status-success-subtle)",
              color: "var(--green)",
              padding: "0.25rem 0.75rem",
              borderRadius: "9999px",
              fontSize: "0.8125rem",
              fontWeight: 600,
              border: "1px solid var(--status-success-border)",
            }}
          >
            {t("benchmarks.ciVerified")}</span>
          <span style={{ color: "var(--muted)", fontSize: "0.8125rem" }}>
            {t("benchmarks.updated")}{" "}{BENCHMARK_METADATA.updatedAt}
          </span>
        </div>

        <h1 style={{ fontSize: "2.5rem", fontWeight: 800, margin: "0 0 1rem", letterSpacing: "-0.02em" }}>
          {t("benchmarks.title")}</h1>
        <p style={{ color: "var(--muted)", fontSize: "1.125rem", lineHeight: 1.6, maxWidth: 840, margin: 0 }}>
          {t("benchmarks.introBefore")}{" "}<strong style={{ color: "var(--text)" }}>StreamPay</strong> {t("benchmarks.introAgainst")}{" "}<strong style={{ color: "var(--text)" }}>{t("benchmarks.sablier")}</strong> {t("benchmarks.and")}{" "}<strong style={{ color: "var(--text)" }}>{t("benchmarks.superfluid")}</strong> {t("benchmarks.introAfter")}</p>
      </header>

      {/* Interactive Controls & Normalization Toggle */}
      <section
        aria-labelledby="controls-heading"
        style={{
          background: "var(--panel)",
          border: "1px solid var(--line)",
          borderRadius: "14px",
          padding: "1.5rem",
          marginBottom: "2.5rem",
          display: "flex",
          flexWrap: "wrap",
          gap: "1.5rem",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div>
          <h2 id="controls-heading" style={{ fontSize: "1.1rem", margin: "0 0 0.35rem", color: "var(--text)" }}>
            {t("benchmarks.displayMode")}</h2>
          <p style={{ color: "var(--muted)", fontSize: "0.875rem", margin: 0 }}>
            {t("benchmarks.displayModeHelp")}</p>
        </div>

        <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }} id={unitToggleId}>
          <button
            type="button"
            id="unit-mode-usd-btn"
            onClick={() => setUnitMode("usd")}
            style={{
              background: unitMode === "usd" ? "var(--accent-strong)" : "var(--surface-subtle)",
              color: unitMode === "usd" ? "var(--foreground-on-accent)" : "var(--muted)",
              border: "1px solid " + (unitMode === "usd" ? "var(--accent)" : "var(--line)"),
              padding: "0.5rem 1rem",
              borderRadius: "8px",
              fontSize: "0.875rem",
              fontWeight: 600,
              cursor: "pointer",
            }}
            aria-pressed={unitMode === "usd"}
          >
            {t("benchmarks.usdNormalized")}</button>
          <button
            type="button"
            id="unit-mode-native-btn"
            onClick={() => setUnitMode("native")}
            style={{
              background: unitMode === "native" ? "var(--accent-strong)" : "var(--surface-subtle)",
              color: unitMode === "native" ? "var(--foreground-on-accent)" : "var(--muted)",
              border: "1px solid " + (unitMode === "native" ? "var(--accent)" : "var(--line)"),
              padding: "0.5rem 1rem",
              borderRadius: "8px",
              fontSize: "0.875rem",
              fontWeight: 600,
              cursor: "pointer",
            }}
            aria-pressed={unitMode === "native"}
          >
            {t("benchmarks.nativeUnits")}</button>
        </div>
      </section>

      {/* Interactive Stream Lifecycle Simulator */}
      <section
        aria-labelledby="simulator-heading"
        style={{
          background: "linear-gradient(180deg, var(--panel) 0%, var(--surface-hover) 100%)",
          border: "1px solid var(--line-light)",
          borderRadius: "16px",
          padding: "2rem",
          marginBottom: "3rem",
        }}
      >
        <div style={{ marginBottom: "1.75rem" }}>
          <h2 id="simulator-heading" style={{ fontSize: "1.45rem", margin: "0 0 0.5rem" }}>
            {t("benchmarks.simulatorTitle")}</h2>
          <p style={{ color: "var(--muted)", fontSize: "0.95rem", margin: 0 }}>
            {t("benchmarks.simulatorHelp")}</p>
        </div>

        {/* Input Controls */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
            gap: "1.5rem",
            marginBottom: "2rem",
          }}
        >
          <div>
            <label
              htmlFor={durationInputId}
              style={{ display: "block", fontSize: "0.875rem", fontWeight: 600, marginBottom: "0.5rem", color: "var(--text)" }}
            >
              {t("benchmarks.duration")}{" "}<span style={{ color: "var(--accent2)" }}>{durationDays} {t("benchmarks.days")}</span>
            </label>
            <input
              id={durationInputId}
              type="range"
              min="1"
              max="365"
              step="1"
              value={durationDays}
              onChange={(e) => setDurationDays(Number(e.target.value))}
              style={{ width: "100%", accentColor: "var(--accent)" }}
            />
          </div>

          <div>
            <label
              htmlFor={claimsInputId}
              style={{ display: "block", fontSize: "0.875rem", fontWeight: 600, marginBottom: "0.5rem", color: "var(--text)" }}
            >
              {t("benchmarks.claimWithdrawals")}{" "}<span style={{ color: "var(--accent2)" }}>{claimsCount} {t("benchmarks.claims")}</span>
            </label>
            <input
              id={claimsInputId}
              type="range"
              min="0"
              max="60"
              step="1"
              value={claimsCount}
              onChange={(e) => setClaimsCount(Number(e.target.value))}
              style={{ width: "100%", accentColor: "var(--accent)" }}
            />
          </div>

          <div>
            <label
              htmlFor={depositInputId}
              style={{ display: "block", fontSize: "0.875rem", fontWeight: 600, marginBottom: "0.5rem", color: "var(--text)" }}
            >
              {t("benchmarks.totalDeposit")}{" "}<span style={{ color: "var(--accent2)" }}>${depositUsd.toLocaleString()} {t("benchmarks.usd")}</span>
            </label>
            <input
              id={depositInputId}
              type="number"
              min="10"
              max="1000000"
              step="50"
              value={depositUsd}
              onChange={(e) => setDepositUsd(Math.max(10, Number(e.target.value)))}
              style={{
                width: "100%",
                background: "var(--bg)",
                border: "1px solid var(--line)",
                color: "var(--text)",
                padding: "0.55rem 0.75rem",
                borderRadius: "8px",
                fontSize: "0.95rem",
              }}
            />
          </div>
        </div>

        {/* Simulator Results Cards */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "1.25rem",
          }}
        >
          {/* StreamPay Card */}
          <div
            id="sim-streampay-card"
            style={{
              background: "var(--accent-subtle)",
              border: "2px solid var(--accent)",
              borderRadius: "12px",
              padding: "1.25rem",
              position: "relative",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.5rem" }}>
              <span style={{ fontSize: "0.9rem", fontWeight: 700, color: "var(--accent)" }}>StreamPay</span>
              <span style={{ fontSize: "0.75rem", background: "var(--panel)", padding: "0.2rem 0.5rem", borderRadius: "4px" }}>Stellar</span>
            </div>
            <div style={{ fontSize: "1.85rem", fontWeight: 800, color: "var(--foreground-default)", marginBottom: "0.75rem" }}>
              ${lifecycle.streampay.totalUsd < 0.01 ? lifecycle.streampay.totalUsd.toFixed(4) : lifecycle.streampay.totalUsd.toFixed(2)}
            </div>
            <div style={{ fontSize: "0.8125rem", color: "var(--muted)", display: "flex", flexDirection: "column", gap: "0.3rem" }}>
              <div>{t("benchmarks.createCost")}{lifecycle.streampay.createUsd.toFixed(6)}</div>
              <div>{t("benchmarks.claimsCount")}{claimsCount}×): ${lifecycle.streampay.claimsUsd.toFixed(6)}</div>
              <div>{t("benchmarks.stateRentCost")}{lifecycle.streampay.rentUsd.toFixed(4)}</div>
              <div>{t("benchmarks.cancelCost")}{lifecycle.streampay.cancelUsd.toFixed(6)}</div>
            </div>
          </div>

          {/* Sablier L2 Card */}
          <div
            id="sim-sablier-l2-card"
            style={{
              background: "var(--bg)",
              border: "1px solid var(--line)",
              borderRadius: "12px",
              padding: "1.25rem",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.5rem" }}>
              <span style={{ fontSize: "0.9rem", fontWeight: 700, color: "var(--text)" }}>{t("benchmarks.sablier")}</span>
              <span style={{ fontSize: "0.75rem", background: "var(--panel)", padding: "0.2rem 0.5rem", borderRadius: "4px" }}>{t("benchmarks.arbitrum")}</span>
            </div>
            <div style={{ fontSize: "1.85rem", fontWeight: 800, color: "var(--text)", marginBottom: "0.75rem" }}>
              ${lifecycle.sablierArbitrum.totalUsd.toFixed(2)}
            </div>
            <div style={{ fontSize: "0.8125rem", color: "var(--muted)", display: "flex", flexDirection: "column", gap: "0.3rem" }}>
              <div>{t("benchmarks.createCost")}{lifecycle.sablierArbitrum.createUsd.toFixed(3)}</div>
              <div>{t("benchmarks.claimsCount")}{claimsCount}×): ${lifecycle.sablierArbitrum.claimsUsd.toFixed(3)}</div>
              <div>{t("benchmarks.stateRentPerpetual")}</div>
              <div>{t("benchmarks.cancelCost")}{lifecycle.sablierArbitrum.cancelUsd.toFixed(3)}</div>
            </div>
          </div>

          {/* Superfluid L2 Card */}
          <div
            id="sim-superfluid-l2-card"
            style={{
              background: "var(--bg)",
              border: "1px solid var(--line)",
              borderRadius: "12px",
              padding: "1.25rem",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.5rem" }}>
              <span style={{ fontSize: "0.9rem", fontWeight: 700, color: "var(--text)" }}>{t("benchmarks.superfluid")}</span>
              <span style={{ fontSize: "0.75rem", background: "var(--panel)", padding: "0.2rem 0.5rem", borderRadius: "4px" }}>{t("benchmarks.arbitrum")}</span>
            </div>
            <div style={{ fontSize: "1.85rem", fontWeight: 800, color: "var(--text)", marginBottom: "0.75rem" }}>
              ${lifecycle.superfluidArbitrum.totalUsd.toFixed(2)}
            </div>
            <div style={{ fontSize: "0.8125rem", color: "var(--muted)", display: "flex", flexDirection: "column", gap: "0.3rem" }}>
              <div>{t("benchmarks.createCost")}{lifecycle.superfluidArbitrum.createUsd.toFixed(3)}</div>
              <div>{t("benchmarks.claimsPassive")}</div>
              <div>{t("benchmarks.bufferDrag")}{lifecycle.superfluidArbitrum.bufferOpportunityCostUsd.toFixed(3)}</div>
              <div>{t("benchmarks.cancelCost")}{lifecycle.superfluidArbitrum.cancelUsd.toFixed(3)}</div>
            </div>
          </div>

          {/* Sablier Ethereum L1 Card */}
          <div
            id="sim-sablier-l1-card"
            style={{
              background: "var(--bg)",
              border: "1px solid var(--line)",
              borderRadius: "12px",
              padding: "1.25rem",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.5rem" }}>
              <span style={{ fontSize: "0.9rem", fontWeight: 700, color: "var(--text)" }}>{t("benchmarks.sablier")}</span>
              <span style={{ fontSize: "0.75rem", background: "var(--panel)", padding: "0.2rem 0.5rem", borderRadius: "4px" }}>{t("benchmarks.ethereum")}</span>
            </div>
            <div style={{ fontSize: "1.85rem", fontWeight: 800, color: "var(--red)", marginBottom: "0.75rem" }}>
              ${lifecycle.sablierEthereum.totalUsd.toFixed(2)}
            </div>
            <div style={{ fontSize: "0.8125rem", color: "var(--muted)", display: "flex", flexDirection: "column", gap: "0.3rem" }}>
              <div>{t("benchmarks.createCost")}{lifecycle.sablierEthereum.createUsd.toFixed(2)}</div>
              <div>{t("benchmarks.claimsCount")}{claimsCount}×): ${lifecycle.sablierEthereum.claimsUsd.toFixed(2)}</div>
              <div>{t("benchmarks.stateRentPerpetual")}</div>
              <div>{t("benchmarks.cancelCost")}{lifecycle.sablierEthereum.cancelUsd.toFixed(2)}</div>
            </div>
          </div>
        </div>
      </section>

      {/* Axis 1: Storage Bytes Per Stream */}
      <section aria-labelledby="storage-axis-heading" style={{ marginBottom: "3.5rem" }}>
        <h2 id="storage-axis-heading" style={{ fontSize: "1.6rem", fontWeight: 700, marginBottom: "0.75rem" }}>
          {t("benchmarks.axis1Title")}</h2>
        <p style={{ color: "var(--muted)", fontSize: "0.95rem", marginBottom: "1.25rem", lineHeight: 1.5 }}>
          {t("benchmarks.axis1Help")}</p>

        <div style={{ overflowX: "auto", border: "1px solid var(--line)", borderRadius: "12px" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: "0.9rem" }}>
            <caption className="sr-only">{t("benchmarks.axis1Caption")}</caption>
            <thead>
              <tr style={{ background: "var(--panel)", borderBottom: "1px solid var(--line)" }}>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.protocol")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.rawDataBytes")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.keysSlots")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.keyOverhead")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.totalFootprint")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.stateLifecycle")}</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(STORAGE_AXIS).map(([key, item], idx) => (
                <tr
                  key={key}
                  style={{
                    borderBottom: idx < 2 ? "1px solid var(--line)" : "none",
                    background: idx % 2 === 1 ? "var(--surface-row-alt)" : "transparent",
                  }}
                >
                  <th scope="row" style={{ padding: "0.85rem 1rem", fontWeight: 600, color: "var(--text)" }}>
                    {item.protocol}
                  </th>
                  <td style={{ padding: "0.85rem 1rem" }}>{item.rawStorageBytes} {t("benchmarks.bytesUnit")}</td>
                  <td style={{ padding: "0.85rem 1rem" }}>{item.keysOrSlotsCount} {key === "streampay" ? "entry key" : "EVM slots"}</td>
                  <td style={{ padding: "0.85rem 1rem" }}>{item.additionalOverheadBytes} {t("benchmarks.bytesUnit")}</td>
                  <td style={{ padding: "0.85rem 1rem", fontWeight: 700, color: key === "streampay" ? "var(--accent)" : "var(--text)" }}>
                    {item.totalEffectiveBytes} {t("benchmarks.bytesUnit")}</td>
                  <td style={{ padding: "0.85rem 1rem", color: "var(--muted)" }}>{item.stateModel}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Axis 2: Cost Per Second of Stream Life (Rent Economics) */}
      <section aria-labelledby="rent-axis-heading" style={{ marginBottom: "3.5rem" }}>
        <h2 id="rent-axis-heading" style={{ fontSize: "1.6rem", fontWeight: 700, marginBottom: "0.75rem" }}>
          {t("benchmarks.axis2Title")}</h2>
        <p style={{ color: "var(--muted)", fontSize: "0.95rem", marginBottom: "1.25rem", lineHeight: 1.5 }}>
          {t("benchmarks.axis2Before")}{" "}<strong>{t("benchmarks.stateArchival")}</strong>{t("benchmarks.axis2After")}</p>

        <div style={{ overflowX: "auto", border: "1px solid var(--line)", borderRadius: "12px" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: "0.9rem" }}>
            <caption className="sr-only">{t("benchmarks.axis2Caption")}</caption>
            <thead>
              <tr style={{ background: "var(--panel)", borderBottom: "1px solid var(--line)" }}>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.protocol")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.costPerSecond")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.costPerMonth")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.prepaidDeposit")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.maintenance")}</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(RENT_AXIS).map(([key, item], idx) => (
                <tr
                  key={key}
                  style={{
                    borderBottom: idx < 2 ? "1px solid var(--line)" : "none",
                    background: idx % 2 === 1 ? "var(--surface-row-alt)" : "transparent",
                  }}
                >
                  <th scope="row" style={{ padding: "0.85rem 1rem", fontWeight: 600, color: "var(--text)" }}>
                    {item.protocol}
                  </th>
                  <td style={{ padding: "0.85rem 1rem" }}>
                    {unitMode === "usd" ? `$${item.usdPerSecond.toFixed(10)}` : item.nativeCostPerSecond}
                  </td>
                  <td style={{ padding: "0.85rem 1rem", fontWeight: 700, color: key === "streampay" ? "var(--accent2)" : "var(--text)" }}>
                    {unitMode === "usd" ? `$${item.usdPer30Days.toFixed(4)}` : (key === "streampay" ? "2.51M stroops (0.25 XLM)" : "0 gas")}
                  </td>
                  <td style={{ padding: "0.85rem 1rem", color: "var(--muted)" }}>{item.prepaidBuffer}</td>
                  <td style={{ padding: "0.85rem 1rem", color: "var(--muted)", maxWidth: 300 }}>{item.maintenanceNote}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Axis 3 & 4: Claim and Cancel Operations Cost */}
      <section aria-labelledby="operations-axis-heading" style={{ marginBottom: "3.5rem" }}>
        <h2 id="operations-axis-heading" style={{ fontSize: "1.6rem", fontWeight: 700, marginBottom: "0.75rem" }}>
          {t("benchmarks.axis34Title")}</h2>
        <p style={{ color: "var(--muted)", fontSize: "0.95rem", marginBottom: "1.25rem", lineHeight: 1.5 }}>
          {t("benchmarks.axis34Help")}</p>

        {/* Claim Table */}
        <h3 style={{ fontSize: "1.15rem", fontWeight: 600, marginBottom: "0.75rem", color: "var(--accent)" }}>
          {t("benchmarks.withdrawTitle")}</h3>
        <div style={{ overflowX: "auto", border: "1px solid var(--line)", borderRadius: "12px", marginBottom: "2rem" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: "0.9rem" }}>
            <caption className="sr-only">{t("benchmarks.withdrawCaption")}</caption>
            <thead>
              <tr style={{ background: "var(--panel)", borderBottom: "1px solid var(--line)" }}>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.protocolNetwork")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.operation")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.nativeMetric")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.auxFootprint")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.estFee")}</th>
              </tr>
            </thead>
            <tbody>
              {OPERATIONS_BENCHMARK.claim.map((item, idx) => (
                <tr
                  key={idx}
                  style={{
                    borderBottom: idx < OPERATIONS_BENCHMARK.claim.length - 1 ? "1px solid var(--line)" : "none",
                    background: idx % 2 === 1 ? "var(--surface-row-alt)" : "transparent",
                  }}
                >
                  <th scope="row" style={{ padding: "0.85rem 1rem", fontWeight: 600, color: "var(--text)" }}>
                    {item.protocol}
                  </th>
                  <td style={{ padding: "0.85rem 1rem", color: "var(--muted)" }}><code>{item.operationName}</code></td>
                  <td style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>
                    {item.nativeValue.toLocaleString()} {item.nativeMetric}
                  </td>
                  <td style={{ padding: "0.85rem 1rem", color: "var(--muted)" }}>{item.memoryOrAuxiliary}</td>
                  <td style={{ padding: "0.85rem 1rem", fontWeight: 700, color: "var(--green)" }}>
                    ${(item.usdFeeStellar ?? item.usdFeeL2 ?? item.usdFeeL1 ?? 0).toFixed(6)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Cancel Table */}
        <h3 style={{ fontSize: "1.15rem", fontWeight: 600, marginBottom: "0.75rem", color: "var(--accent)" }}>
          {t("benchmarks.cancelTitle")}</h3>
        <div style={{ overflowX: "auto", border: "1px solid var(--line)", borderRadius: "12px" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", textAlign: "left", fontSize: "0.9rem" }}>
            <caption className="sr-only">{t("benchmarks.cancelCaption")}</caption>
            <thead>
              <tr style={{ background: "var(--panel)", borderBottom: "1px solid var(--line)" }}>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.protocolNetwork")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.operation")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.nativeMetric")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.auxFootprint")}</th>
                <th scope="col" style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>{t("benchmarks.estFee")}</th>
              </tr>
            </thead>
            <tbody>
              {OPERATIONS_BENCHMARK.cancel.map((item, idx) => (
                <tr
                  key={idx}
                  style={{
                    borderBottom: idx < OPERATIONS_BENCHMARK.cancel.length - 1 ? "1px solid var(--line)" : "none",
                    background: idx % 2 === 1 ? "var(--surface-row-alt)" : "transparent",
                  }}
                >
                  <th scope="row" style={{ padding: "0.85rem 1rem", fontWeight: 600, color: "var(--text)" }}>
                    {item.protocol}
                  </th>
                  <td style={{ padding: "0.85rem 1rem", color: "var(--muted)" }}><code>{item.operationName}</code></td>
                  <td style={{ padding: "0.85rem 1rem", fontWeight: 600 }}>
                    {item.nativeValue.toLocaleString()} {item.nativeMetric}
                  </td>
                  <td style={{ padding: "0.85rem 1rem", color: "var(--muted)" }}>{item.memoryOrAuxiliary}</td>
                  <td style={{ padding: "0.85rem 1rem", fontWeight: 700, color: "var(--green)" }}>
                    ${(item.usdFeeStellar ?? item.usdFeeL2 ?? item.usdFeeL1 ?? 0).toFixed(6)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Inline Methodology Section (Mandatory Inline, not a link) */}
      <section
        aria-labelledby="methodology-heading"
        style={{
          background: "var(--panel)",
          border: "1px solid var(--line)",
          borderRadius: "16px",
          padding: "2rem",
          marginBottom: "3.5rem",
        }}
      >
        <div style={{ marginBottom: "1.5rem" }}>
          <span
            style={{
              background: "var(--accent-subtle)",
              color: "var(--accent)",
              padding: "0.2rem 0.6rem",
              borderRadius: "4px",
              fontSize: "0.75rem",
              fontWeight: 700,
              textTransform: "uppercase",
            }}
          >
            {t("benchmarks.specKicker")}</span>
          <h2 id="methodology-heading" style={{ fontSize: "1.6rem", fontWeight: 700, margin: "0.5rem 0 0" }}>
            {t("benchmarks.methodTitle")}</h2>
        </div>

        <div style={{ color: "var(--text)", lineHeight: 1.7, fontSize: "0.95rem" }}>
          <h3 style={{ fontSize: "1.15rem", color: "var(--accent2)", marginTop: "1rem" }}>
            {t("benchmarks.method1Title")}</h3>
          <p>
            {t("benchmarks.method1Before")}<code style={{ color: "var(--accent)" }}>{t("benchmarks.sstore")}</code>{t("benchmarks.method1After")}</p>
          <p>
            {t("benchmarks.method1Conversely")}</p>
          <ul style={{ paddingLeft: "1.5rem", color: "var(--muted)" }}>
            <li><strong>{t("benchmarks.cpuInstructions")}</strong>{t("benchmarks.cpuHelp")}</li>
            <li><strong>{t("benchmarks.memoryBytes")}</strong>{t("benchmarks.memoryHelp")}</li>
            <li><strong>{t("benchmarks.ledgerBytes")}</strong>{t("benchmarks.ledgerBytesHelp")}</li>
            <li><strong>{t("benchmarks.stateArchivalRent")}</strong>{t("benchmarks.stateArchivalRentHelp")}</li>
          </ul>

          <h3 style={{ fontSize: "1.15rem", color: "var(--accent2)", marginTop: "1.5rem" }}>
            {t("benchmarks.method2Title")}</h3>
          <p>
            {t("benchmarks.method2Intro")}<code style={{ background: "var(--bg)", padding: "0.2rem 0.4rem", borderRadius: "4px", marginLeft: "0.3rem" }}>
              {t("benchmarks.rentRate")}</code>
            {t("benchmarks.method2Mid")}{" "}<code style={{ background: "var(--bg)", padding: "0.2rem 0.4rem", borderRadius: "4px" }}>{t("benchmarks.ledgerTime")}</code> {t("benchmarks.method2FormulaIntro")}</p>
          <div
            style={{
              background: "var(--bg)",
              padding: "1rem",
              borderRadius: "8px",
              fontFamily: "monospace",
              fontSize: "0.9rem",
              border: "1px solid var(--line)",
              margin: "0.75rem 0",
            }}
          >
            {t("benchmarks.rentFormula")}<br />
            {t("benchmarks.rentFormula30")}</div>
          <p style={{ color: "var(--muted)" }}>
            {t("benchmarks.ttlBefore")}<code style={{ color: "var(--text)" }}>{t("benchmarks.withdrawFn")}</code>, <code style={{ color: "var(--text)" }}>{t("benchmarks.topUpFn")}</code>,
            <code style={{ color: "var(--text)" }}>{t("benchmarks.cancelFn")}</code>{t("benchmarks.ttlAfter")}</p>

          <h3 style={{ fontSize: "1.15rem", color: "var(--accent2)", marginTop: "1.5rem" }}>
            {t("benchmarks.method3Title")}</h3>
          <p>
            {t("benchmarks.escrowBefore")}{" "}<strong>{t("benchmarks.discreteEscrow")}</strong> {t("benchmarks.escrowAfter")}</p>
          <p>
            {t("benchmarks.flowBefore")}{" "}<strong>{t("benchmarks.continuousFlow")}</strong> {t("benchmarks.flowMid")}{" "}<strong>{t("benchmarks.zeroGasClaims")}</strong> {t("benchmarks.flowAfter")}</p>

          <h3 style={{ fontSize: "1.15rem", color: "var(--accent2)", marginTop: "1.5rem" }}>
            {t("benchmarks.method4Title")}</h3>
          <p style={{ margin: 0 }}>
            {t("benchmarks.method4Help")}</p>
          <ol style={{ paddingLeft: "1.5rem", color: "var(--muted)", marginTop: "0.5rem" }}>
            <li>{t("benchmarks.disputeStep1")}{" "}<code>{t("benchmarks.gitCheckout")}</code>.</li>
            <li>{t("benchmarks.disputeStep2Before")}{" "}<code>{t("benchmarks.forgeTest")}</code> {t("benchmarks.disputeStep2Mid")}{" "}<code>{t("benchmarks.competitorsJson")}</code>.</li>
            <li>{t("benchmarks.disputeStep3Before")}{" "}<code>{t("benchmarks.disputePrTitle")}</code> {t("benchmarks.disputeStep3After")}</li>
          </ol>
        </div>
      </section>

      {/* Primary Sources & Citations Table */}
      <section aria-labelledby="citations-heading" style={{ marginBottom: "3.5rem" }}>
        <h2 id="citations-heading" style={{ fontSize: "1.5rem", fontWeight: 700, marginBottom: "0.75rem" }}>
          {t("benchmarks.citationsTitle")}</h2>
        <p style={{ color: "var(--muted)", fontSize: "0.95rem", marginBottom: "1.25rem" }}>
          {t("benchmarks.citationsHelp")}</p>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: "1.25rem" }}>
          {CITATIONS.map((cit, idx) => (
            <div
              key={idx}
              style={{
                background: "var(--panel)",
                border: "1px solid var(--line)",
                borderRadius: "12px",
                padding: "1.25rem",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "0.5rem" }}>
                <h3 style={{ fontSize: "1.05rem", fontWeight: 700, margin: 0, color: "var(--text)" }}>
                  {cit.protocol}
                </h3>
                <span style={{ fontSize: "0.75rem", color: "var(--muted)" }}>{t("benchmarks.verified")}{" "}{cit.lastVerifiedDate}</span>
              </div>
              <div style={{ fontSize: "0.85rem", color: "var(--accent)", marginBottom: "0.75rem" }}>
                <code>{cit.contractName}</code> ({cit.commitOrVersion})
              </div>

              <div style={{ fontSize: "0.8125rem", color: "var(--muted)", marginBottom: "0.75rem" }}>
                <strong>{t("benchmarks.source")}</strong>{" "}
                <a
                  href={cit.repositoryUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: "var(--accent2)", textDecoration: "none" }}
                >
                  {cit.repositoryUrl.replace("https://github.com/", "")} ↗
                </a>
              </div>

              <div style={{ fontSize: "0.8125rem", color: "var(--muted)", marginBottom: "0.5rem" }}>
                <strong>{t("benchmarks.audits")}</strong> {cit.auditReferences.join(" • ")}
              </div>

              <div style={{ fontSize: "0.75rem", color: "var(--muted)", borderTop: "1px solid var(--line)", paddingTop: "0.5rem" }}>
                <strong>{t("benchmarks.deployments")}</strong>
                {Object.entries(cit.contractAddresses).map(([net, addr]) => (
                  <div key={net} style={{ marginTop: "0.2rem", wordBreak: "break-all" }}>
                    <span style={{ color: "var(--text)" }}>{net}:</span> <code>{addr}</code>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Reproducibility Harness & Raw Data Export */}
      <section
        aria-labelledby="reproducibility-heading"
        style={{
          background: "var(--bg)",
          border: "1px solid var(--line)",
          borderRadius: "14px",
          padding: "1.75rem",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "1rem", marginBottom: "1rem" }}>
          <div>
            <h2 id="reproducibility-heading" style={{ fontSize: "1.3rem", fontWeight: 700, margin: "0 0 0.35rem" }}>
              {t("benchmarks.harnessTitle")}</h2>
            <p style={{ color: "var(--muted)", fontSize: "0.875rem", margin: 0 }}>
              {t("benchmarks.harnessHelp")}</p>
          </div>

          <button
            type="button"
            id="copy-raw-json-btn"
            onClick={copyRawJson}
            style={{
              background: rawCopied ? "var(--status-success-button)" : "var(--panel)",
              color: rawCopied ? "var(--foreground-on-success)" : "var(--text)",
              border: "1px solid var(--line-light)",
              padding: "0.5rem 1rem",
              borderRadius: "8px",
              fontSize: "0.875rem",
              fontWeight: 600,
              cursor: "pointer",
              transition: "all 0.2s ease",
            }}
          >
            {rawCopied ? "✓ JSON Copied!" : "📋 Copy Raw JSON"}
          </button>
        </div>

        <div
          style={{
            background: "var(--panel)",
            padding: "1rem",
            borderRadius: "8px",
            border: "1px solid var(--line)",
            fontFamily: "monospace",
            fontSize: "0.85rem",
            overflowX: "auto",
          }}
        >
          <div style={{ color: "var(--muted)", marginBottom: "0.3rem" }}>{t("benchmarks.harnessClone")}</div>
          <div style={{ color: "var(--green)" }}>{t("benchmarks.cargoRun")}</div>
          <div style={{ color: "var(--muted)", margin: "0.75rem 0 0.3rem" }}>{t("benchmarks.harnessGate")}</div>
          <div style={{ color: "var(--green)" }}>{t("benchmarks.npmVerify")}</div>
        </div>
      </section>
    </div>
  );
}
