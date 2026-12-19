"use client";

import React, { useEffect, useRef, useState } from "react";
import { useT } from "../lib/i18n/provider";
import {
  AnchorLiveClient,
  anchorConfigFromEnv,
  decimalToSmallestUnits,
  type Sep38Quote,
} from "../lib/anchor-live";
import {
  fetchSep38IndicativeQuote,
  formatIndicativeFxDisplay,
} from "../lib/sep38-fx";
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
 * When an anchor is configured (`NEXT_PUBLIC_ANCHOR_HOME_DOMAIN`), a live
 * SEP-38 quote is fetched via stellar.toml discovery and fills the preview
 * amount. Without one (or for path payments) amounts are entered by the
 * user and labelled user-entered — never presented as live, nothing
 * hard-coded or fabricated. The guard derives the on-chain `minReceived`
 * bound and re-checks the fresh quote at signing time; it is not a price
 * guarantee.
 */
export default function FxSlippageGuardPanel({
  streamId,
  sendAssetCode,
  sendAmount,
}: FxSlippageGuardPanelProps) {
  const t = useT();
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
  const anchorConfig = anchorConfigFromEnv();
  const [sellAssetId, setSellAssetId] = useState("");
  const [buyAssetId, setBuyAssetId] = useState("");
  const [sellAmountDecimal, setSellAmountDecimal] = useState("");
  const [receiveDecimals, setReceiveDecimals] = useState("7");
  const [anchorToken, setAnchorToken] = useState("");
  const [liveQuote, setLiveQuote] = useState<Sep38Quote | null>(null);
  const [fetchingQuote, setFetchingQuote] = useState(false);
  const [checkResult, setCheckResult] = useState<SigningCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [indicativeUrl, setIndicativeUrl] = useState("");
  const [indicativeName, setIndicativeName] = useState("");
  const [indicativeLabel, setIndicativeLabel] = useState<string | null>(null);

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

  async function handleFetchLiveQuote() {
    setError(null);
    setCheckResult(null);
    if (!anchorConfig) {
      setError(t("anchor.notConfigured"));
      return;
    }
    setFetchingQuote(true);
    try {
      const decimals = Number(receiveDecimals);
      const client = new AnchorLiveClient({
        homeDomain: anchorConfig.homeDomain,
        authToken: anchorToken || undefined,
      });
      const quote = await client.getSep38Quote({
        sellAsset: sellAssetId.trim(),
        buyAsset: buyAssetId.trim(),
        sellAmount: sellAmountDecimal.trim(),
      });
      const smallest = decimalToSmallestUnits(quote.buyAmount, decimals);
      setLiveQuote(quote);
      setPreviewReceiveInput(smallest.toString());
      const code = buyAssetId.trim().split(":")[1];
      if (code) setReceiveAsset(code);
    } catch (err) {
      setLiveQuote(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetchingQuote(false);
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

  async function handleFetchIndicative() {
    setIndicativeLabel(null);
    const result = await fetchSep38IndicativeQuote({
      anchorBaseUrl: indicativeUrl.trim(),
      anchorName: indicativeName.trim() || indicativeUrl.trim(),
      sellAsset: sellAssetId.trim(),
      buyAsset: buyAssetId.trim(),
      sellAmount: sellAmountDecimal.trim() || "1",
      context: "sep24",
    });
    if (!result.ok) {
      setIndicativeLabel(result.reason);
      return;
    }
    const amount = /^\d+$/.test(sendAmountInput.trim())
      ? BigInt(sendAmountInput.trim())
      : 10_000_000n;
    const display = formatIndicativeFxDisplay({
      amountSmallestUnits: amount,
      sellAssetDecimals: 7,
      buyAssetDecimals: Number(receiveDecimals) || 2,
      quote: result.quote,
    });
    setIndicativeLabel(display.ok ? display.label : display.reason);
  }

  return (
    <section
      className="card"
      aria-labelledby="fx-slippage-title"
      style={{ marginTop: "2rem" }}
    >
      <h2 id="fx-slippage-title">{t("fx.title")}</h2>
      <p className="muted">
        {t("fx.introLead")}
        {streamId ? <> {t("fx.introStream", { streamId, sendAsset })}</> : null}{" "}
        {t("fx.introRest")}
      </p>

      {flowType === "sep38_quote" ? (
        <div style={{ marginTop: "1rem" }}>
          <p className="muted">
            {anchorConfig
              ? t("anchor.liveConfigured", { domain: anchorConfig.homeDomain })
              : t("anchor.notConfigured")}
          </p>
          {anchorConfig ? (
            <>
              <div
                className="row"
                style={{ gap: "0.75rem", flexWrap: "wrap", marginTop: "0.75rem" }}
              >
                <label>
                  {t("anchor.sellAssetId")}
                  <input
                    value={sellAssetId}
                    onChange={(e) => setSellAssetId(e.target.value)}
                  />
                </label>
                <label>
                  {t("anchor.buyAssetId")}
                  <input
                    value={buyAssetId}
                    onChange={(e) => setBuyAssetId(e.target.value)}
                  />
                </label>
                <label>
                  {t("anchor.sellAmountDecimal")}
                  <input
                    value={sellAmountDecimal}
                    onChange={(e) => setSellAmountDecimal(e.target.value)}
                  />
                </label>
                <label>
                  {t("anchor.receiveDecimals")}
                  <input
                    value={receiveDecimals}
                    onChange={(e) => setReceiveDecimals(e.target.value)}
                  />
                </label>
                <label>
                  {t("anchor.token")}
                  <input
                    type="password"
                    autoComplete="off"
                    value={anchorToken}
                    onChange={(e) => setAnchorToken(e.target.value)}
                  />
                </label>
              </div>
              <button
                type="button"
                onClick={handleFetchLiveQuote}
                disabled={fetchingQuote}
                style={{ marginTop: "0.75rem" }}
              >
                {fetchingQuote ? t("anchor.fetching") : t("anchor.fetchQuote")}
              </button>
              {liveQuote ? (
                <p role="status" style={{ marginTop: "0.75rem" }}>
                  {t("anchor.liveQuoteResult", {
                    buyAmount: liveQuote.buyAmount,
                    price: liveQuote.price,
                    expiresAt: liveQuote.expiresAt,
                  })}{" "}
                  {t("anchor.liveSource", {
                    time: new Date(liveQuote.fetchedAt).toISOString(),
                  })}
                </p>
              ) : (
                <p className="muted" style={{ marginTop: "0.75rem" }}>
                  {t("anchor.userEntered")}
                </p>
              )}
            </>
          ) : (
            <p className="muted" style={{ marginTop: "0.75rem" }}>
              {t("anchor.userEntered")}
            </p>
          )}
        </div>
      ) : null}

      <div
        className="row"
        style={{ gap: "0.75rem", flexWrap: "wrap", marginTop: "1rem" }}
      >
        <label>
          {t("fx.flowType")}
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
            <option value="path_payment">{t("fx.pathPayment")}</option>
            <option value="sep38_quote">{t("fx.sep38Quote")}</option>
          </select>
        </label>

        <label>
          {t("fx.sendAsset")}
          <input value={sendAsset} readOnly aria-readonly="true" />
        </label>

        <label>
          {t("fx.receiveAsset")}
          <input
            value={receiveAsset}
            onChange={(e) => setReceiveAsset(e.target.value)}
            placeholder={t("fx.receiveAssetPlaceholder")}
          />
        </label>

        <label>
          {t("fx.sendAmount")}
          <input
            value={sendAmountInput}
            onChange={(e) => {
              sendAmountEditedRef.current = true;
              setSendAmountInput(e.target.value);
            }}
            placeholder={
              sendAmount == null ? t("fx.loadingBalance") : "0"
            }
          />
        </label>

        <label>
          {t("fx.previewedReceive")}
          <input
            value={previewReceiveInput}
            onChange={(e) => {
              setPreviewReceiveInput(e.target.value);
              setLiveQuote(null);
            }}
          />
        </label>

        <label>
          {t("fx.tolerance")}
          <input
            value={toleranceInput}
            onChange={(e) => handleToleranceChange(e.target.value)}
          />
        </label>

        <label>
          {t("fx.freshQuote")}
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
          {t("fx.loadQuote")}
        </button>
        <button type="button" onClick={handleConfirmBounds} disabled={!guard}>
          {guard?.confirmed
            ? t("fx.boundsConfirmed")
            : t("fx.confirmBound")}
        </button>
        <button type="button" onClick={handleSimulateSigning} disabled={!guard}>
          {t("fx.checkSigning")}
        </button>
      </div>

      {guard ? (
        <div style={{ marginTop: "1rem", fontSize: "0.9rem" }}>
          {t("fx.derived", {
            minReceived: guard.minReceived.toString(),
            tolerance: guard.toleranceBps.toString(),
            status: guard.confirmed ? t("fx.confirmed") : t("fx.needsConfirmation"),
          })}
        </div>
      ) : (
        <p className="muted" style={{ marginTop: "1rem" }}>
          {t("fx.noQuote")}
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
              {t("fx.signingAllowed", {
                deviation: checkResult.unfavorableDeviationBps.toString(),
                minReceived: checkResult.minReceived.toString(),
              })}
            </p>
          ) : (
            <div>
              <p>
                <strong>{t("fx.signingBlocked", { reason: checkResult.reason })}</strong>{" "}
                {checkResult.message}
              </p>
              {checkResult.requiresRePreview && (
                <button
                  type="button"
                  onClick={handleAcceptFreshRate}
                  style={{ marginTop: "0.5rem" }}
                >
                  {t("fx.repreview", { amount: executableReceiveInput })}
                </button>
              )}
            </div>
          )}
          <details style={{ marginTop: "0.5rem" }}>
            <summary>{t("fx.auditSummary")}</summary>
            <pre style={{ fontSize: "0.8rem", overflowX: "auto" }}>
              {JSON.stringify(checkResult.auditSummary, null, 2)}
            </pre>
          </details>
        </div>
      )}
      <div style={{ marginTop: "1.5rem" }}>
        <h3>{t("fx.indicativeTitle")}</h3>
        <p className="muted">{t("fx.indicativeIntro")}</p>
        <div className="row" style={{ gap: "0.75rem", flexWrap: "wrap" }}>
          <label>
            {t("fx.indicativeUrl")}
            <input value={indicativeUrl} onChange={(e) => setIndicativeUrl(e.target.value)} />
          </label>
          <label>
            {t("fx.indicativeName")}
            <input value={indicativeName} onChange={(e) => setIndicativeName(e.target.value)} />
          </label>
          <button type="button" onClick={handleFetchIndicative}>
            {t("fx.indicativeFetch")}
          </button>
        </div>
        {indicativeLabel && <p role="status">{indicativeLabel}</p>}
      </div>
    </section>
  );
}
