"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  checkSlippageAtSigning,
  confirmSlippagePreview,
  createSlippageGuard,
  DEFAULT_SLIPPAGE_TOLERANCE_BPS,
  updatePreviewedQuote,
  updateSlippageTolerance,
  type ConversionFlowType,
  type SigningCheckResult,
  type SlippageGuardState,
} from "../lib/fx-slippage";

export interface FxSlippageGuardPanelProps {
  /** Real stream this conversion would be funded from. */
  streamId?: string;
  /** Asset code of that stream (from on-chain asset metadata). */
  sendAssetCode?: string;
  /**
   * Real amount available to convert, in smallest units — the stream's
   * on-chain `available` balance (or the withdrawal amount the recipient
   * typed). `null` while the chain read is still loading.
   */
  sendAmount?: bigint | null;
}

/**
 * FX slippage guard for converting a stream payout (issue 801).
 *
 * The send side is wired to real stream data passed in by the stream page.
 * There is no quote API in this app yet, so the previewed/executable receive
 * amounts are entered by the user from the quote they obtained (path-payment
 * preview or SEP-38 anchor quote) — nothing is hard-coded or fabricated.
 * The guard derives the on-chain `minReceived` bound and re-checks the fresh
 * quote at signing time; it is not a price guarantee.
 */
export default function FxSlippageGuardPanel({
  streamId,
  sendAssetCode,
  sendAmount,
}: FxSlippageGuardPanelProps) {
  const [flowType, setFlowType] = useState<ConversionFlowType>("path_payment");
  const [receiveAsset, setReceiveAsset] = useState("");
  const [sendAmountInput, setSendAmountInput] = useState(
    sendAmount != null && sendAmount > 0n ? sendAmount.toString() : ""
  );
  const [previewReceiveInput, setPreviewReceiveInput] = useState("");
  const [executableReceiveInput, setExecutableReceiveInput] = useState("");
  const [toleranceInput, setToleranceInput] = useState(
    DEFAULT_SLIPPAGE_TOLERANCE_BPS.toString()
  );
  const [guard, setGuard] = useState<SlippageGuardState | null>(null);
  const [checkResult, setCheckResult] = useState<SigningCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Keep the send amount following the live stream balance until the user
  // edits it by hand; a manual edit is never overwritten by a chain refresh.
  const sendAmountEditedRef = useRef(false);
  useEffect(() => {
    if (sendAmountEditedRef.current) return;
    if (sendAmount != null && sendAmount > 0n) {
      const value = sendAmount.toString();
      void Promise.resolve().then(() => setSendAmountInput(value));
    }
  }, [sendAmount]);

  const sendAsset = sendAssetCode?.trim() || "stream asset";

  function parsePositiveBigInt(raw: string, label: string): bigint {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`${label} must be an unsigned integer.`);
    }
    const val = BigInt(trimmed);
    if (val <= 0n) {
      throw new Error(`${label} must be greater than 0.`);
    }
    return val;
  }

  function handleToleranceChange(nextVal: string) {
    setToleranceInput(nextVal);
    setCheckResult(null);
    setError(null);
    const trimmed = nextVal.trim();
    if (!/^\d+$/.test(trimmed)) {
      setError("Tolerance (bps) must be a non-negative integer.");
      return;
    }
    try {
      setGuard((prev) =>
        prev ? updateSlippageTolerance(prev, BigInt(trimmed)) : prev
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleRePreview() {
    setCheckResult(null);
    setError(null);
    try {
      if (!receiveAsset.trim()) {
        throw new Error("Enter the receive asset code from your quote.");
      }
      const sendAmt = parsePositiveBigInt(sendAmountInput, "Send amount");
      const previewAmt = parsePositiveBigInt(
        previewReceiveInput,
        "Previewed receive amount"
      );
      const tolBps = /^\d+$/.test(toleranceInput.trim())
        ? BigInt(toleranceInput.trim())
        : DEFAULT_SLIPPAGE_TOLERANCE_BPS;
      setGuard(
        createSlippageGuard({
          flowType,
          sendAsset,
          receiveAsset: receiveAsset.trim(),
          sendAmount: sendAmt,
          previewedReceiveAmount: previewAmt,
          toleranceBps: tolBps,
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleAcceptFreshRate() {
    setCheckResult(null);
    setError(null);
    try {
      const freshAmt = parsePositiveBigInt(
        executableReceiveInput,
        "Executable receive amount"
      );
      setPreviewReceiveInput(freshAmt.toString());
      setGuard((prev) => (prev ? updatePreviewedQuote(prev, freshAmt) : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleConfirmBounds() {
    setError(null);
    setCheckResult(null);
    setGuard((prev) => (prev ? confirmSlippagePreview(prev) : prev));
  }

  function handleSimulateSigning() {
    setError(null);
    if (!guard) {
      setError("Load a quote preview first, then confirm the bound.");
      return;
    }
    try {
      const execAmt = parsePositiveBigInt(
        executableReceiveInput,
        "Executable receive amount"
      );
      setCheckResult(checkSlippageAtSigning(guard, execAmt));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section
      className="card"
      aria-labelledby="fx-slippage-title"
      style={{ marginTop: "2rem" }}
    >
      <h2 id="fx-slippage-title">FX Slippage Guard</h2>
      <p className="muted">
        Converting this stream&apos;s payout
        {streamId ? (
          <>
            {" "}
            (stream <code>{streamId}</code>, sending {sendAsset})
          </>
        ) : null}{" "}
        through a path payment or SEP-38 anchor quote? The send amount below
        follows the stream&apos;s live available balance. Enter the receive
        amounts from the quote you obtained — StreamPay has no quote feed of
        its own yet. The guard derives your on-chain <code>minReceived</code>{" "}
        bound and re-checks the fresh quote before signing; it enforces your
        bound, it is not a price guarantee.
      </p>

      <div
        className="row"
        style={{ gap: "0.75rem", flexWrap: "wrap", marginTop: "1rem" }}
      >
        <label>
          Flow type
          <select
            value={flowType}
            onChange={(e) => {
              const next = e.target.value as ConversionFlowType;
              setFlowType(next);
              setGuard((prev) =>
                prev ? { ...prev, flowType: next, confirmed: false } : prev
              );
              setCheckResult(null);
            }}
          >
            <option value="path_payment">Path payment</option>
            <option value="sep38_quote">SEP-38 quote</option>
          </select>
        </label>

        <label>
          Send asset
          <input value={sendAsset} readOnly aria-readonly="true" />
        </label>

        <label>
          Receive asset (from your quote)
          <input
            value={receiveAsset}
            onChange={(e) => setReceiveAsset(e.target.value)}
            placeholder="e.g. EURC"
          />
        </label>

        <label>
          Send amount (smallest units, from stream balance)
          <input
            value={sendAmountInput}
            onChange={(e) => {
              sendAmountEditedRef.current = true;
              setSendAmountInput(e.target.value);
            }}
            placeholder={
              sendAmount == null ? "loading stream balance…" : "0"
            }
          />
        </label>

        <label>
          Previewed receive (smallest units, from your quote)
          <input
            value={previewReceiveInput}
            onChange={(e) => setPreviewReceiveInput(e.target.value)}
          />
        </label>

        <label>
          Tolerance (bps, default 50 = 0.50%)
          <input
            value={toleranceInput}
            onChange={(e) => handleToleranceChange(e.target.value)}
          />
        </label>

        <label>
          Fresh executable quote at signing (smallest units)
          <input
            value={executableReceiveInput}
            onChange={(e) => setExecutableReceiveInput(e.target.value)}
          />
        </label>
      </div>

      <div
        style={{
          marginTop: "1rem",
          display: "flex",
          gap: "0.75rem",
          flexWrap: "wrap",
        }}
      >
        <button type="button" onClick={handleRePreview}>
          Load / Re-preview Quote
        </button>
        <button type="button" onClick={handleConfirmBounds} disabled={!guard}>
          {guard?.confirmed
            ? "Bounds Confirmed ✓"
            : "Confirm Min-Received Bound"}
        </button>
        <button type="button" onClick={handleSimulateSigning} disabled={!guard}>
          Check at Signing
        </button>
      </div>

      {guard ? (
        <div style={{ marginTop: "1rem", fontSize: "0.9rem" }}>
          <strong>Derived on-chain min-received:</strong>{" "}
          <code>{guard.minReceived.toString()}</code> smallest units
          (tolerance: <code>{guard.toleranceBps.toString()}</code> bps) —{" "}
          <span>{guard.confirmed ? "Confirmed" : "Needs confirmation"}</span>
        </div>
      ) : (
        <p className="muted" style={{ marginTop: "1rem" }}>
          No quote loaded yet. Enter your previewed receive amount and load the
          quote to derive the min-received bound.
        </p>
      )}

      {error && (
        <p
          role="alert"
          style={{ color: "var(--status-danger)", marginTop: "0.75rem" }}
        >
          {error}
        </p>
      )}

      {checkResult && (
        <div
          role={checkResult.allowed ? "status" : "alert"}
          style={{
            marginTop: "1rem",
            padding: "0.75rem",
            border: "1px solid var(--border-control)",
            borderRadius: 6,
          }}
        >
          {checkResult.allowed ? (
            <p>
              <strong>Signing allowed.</strong> Unfavorable deviation:{" "}
              <code>{checkResult.unfavorableDeviationBps.toString()}</code> bps.
              Bound <code>minReceived={checkResult.minReceived.toString()}</code>
              .
            </p>
          ) : (
            <div>
              <p>
                <strong>Signing blocked ({checkResult.reason}):</strong>{" "}
                {checkResult.message}
              </p>
              {checkResult.requiresRePreview && (
                <button
                  type="button"
                  onClick={handleAcceptFreshRate}
                  style={{ marginTop: "0.5rem" }}
                >
                  Re-preview with Fresh Quote ({executableReceiveInput})
                </button>
              )}
            </div>
          )}
          <details style={{ marginTop: "0.5rem" }}>
            <summary>Audit-friendly summary (no PII)</summary>
            <pre style={{ fontSize: "0.8rem", overflowX: "auto" }}>
              {JSON.stringify(checkResult.auditSummary, null, 2)}
            </pre>
          </details>
        </div>
      )}
    </section>
  );
}
