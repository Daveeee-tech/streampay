"use client";

import React, { useRef, useState } from "react";
import { useT } from "../lib/i18n/provider";
import {
  AnchorLiveClient,
  anchorConfigFromEnv,
} from "../lib/anchor-live";
import {
  classifyOfframpFailure,
  OfframpSessionManager,
  type OfframpRecoveryState,
} from "../lib/offramp";

export interface OfframpRecoveryPanelProps {
  /** Real stream the off-ramp would be funded from. */
  streamId: string;
  /** Asset code of that stream (from on-chain asset metadata). */
  assetCode?: string;
  /** Decimal amount available on the stream, e.g. "12.5". */
  amount?: string;
  /** True once any funds have already been withdrawn to the wallet. */
  streamWithdrawn?: boolean;
}

const SEP24_STATUSES = [
  "incomplete",
  "pending_user_transfer_start",
  "pending_anchor",
  "expired",
  "error",
  "refunded",
  "completed",
] as const;

/**
 * Anchor off-ramp failure recovery for a stream payout (issue 776).
 *
 * Wires `OfframpSessionManager` + `classifyOfframpFailure` into the stream
 * page: the session is registered idempotently against this stream, a
 * Stellar payment submission is recorded once (retries cannot double-pay),
 * refund payments are reconciled with tx-hash deduplication, and any failure
 * is explained as where the money is / what happens next / what to do.
 *
 * When an anchor is configured (`NEXT_PUBLIC_ANCHOR_HOME_DOMAIN`), SEP-24
 * status is polled live via stellar.toml discovery, failing closed on
 * stale data. Manual status entry remains as a labelled user-entered
 * fallback. Nothing here holds fiat, KYC, or bank details, and no anchor
 * outcome can be forced from this panel.
 */
export default function OfframpRecoveryPanel({
  streamId,
  assetCode,
  amount,
  streamWithdrawn = false,
}: OfframpRecoveryPanelProps) {
  const t = useT();
  const managerRef = useRef<OfframpSessionManager | null>(null);
  if (managerRef.current === null) {
    managerRef.current = new OfframpSessionManager();
  }

  const [anchorTxId, setAnchorTxId] = useState("");
  const [sep24Status, setSep24Status] = useState<string>("incomplete");
  const [errorCode, setErrorCode] = useState("");
  const [paymentSubmitted, setPaymentSubmitted] = useState(false);
  const [paymentTxHash, setPaymentTxHash] = useState("");
  const [refundTxHash, setRefundTxHash] = useState("");
  const [refundAmount, setRefundAmount] = useState("");
  const [recovery, setRecovery] = useState<OfframpRecoveryState | null>(null);
  const anchorConfig = anchorConfigFromEnv();
  const [anchorToken, setAnchorToken] = useState("");
  const [polling, setPolling] = useState(false);
  const [liveFetchedAt, setLiveFetchedAt] = useState<number | null>(null);
  const stopPollRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const asset = assetCode?.trim() || "stream asset";
  const idempotencyKey = `stream-${streamId}-${anchorTxId.trim()}`;

  function ensureSession(): boolean {
    if (!anchorTxId.trim()) {
      setError("Enter the anchor transaction id from your SEP-24 session.");
      return false;
    }
    const { replayed } = managerRef.current!.registerSession({
      idempotencyKey,
      anchorTxId: anchorTxId.trim(),
      streamId,
      assetCode: asset,
      amount: amount?.trim() || "0",
      status: sep24Status,
    });
    if (replayed) {
      setNotice(
        "Existing session found for this stream + anchor transaction — reusing it, no duplicate created."
      );
    }
    return true;
  }

  async function handlePollLive() {
    setError(null);
    setNotice(null);
    if (!anchorConfig) {
      setError(t("anchor.notConfigured"));
      return;
    }
    if (!anchorTxId.trim()) {
      setError("Enter the anchor transaction id from your SEP-24 session.");
      return;
    }
    stopPollRef.current = false;
    setPolling(true);
    try {
      const client = new AnchorLiveClient({
        homeDomain: anchorConfig.homeDomain,
        authToken: anchorToken || undefined,
      });
      const final = await client.pollSep24Transaction(anchorTxId.trim(), {
        shouldStop: () => stopPollRef.current,
        onUpdate: (status) => {
          setSep24Status(status.status);
          setLiveFetchedAt(status.fetchedAt);
          if (status.refunds.length > 0) {
            setRefundTxHash(status.refunds[0].id);
            setRefundAmount(status.refunds[0].amount);
          }
        },
      });
      setSep24Status(final.status);
      setLiveFetchedAt(final.fetchedAt);
    } catch (err) {
      // Fail closed: stale/failed polling is shown as an error and the
      // status source drops back to labelled user-entered, never "live".
      setLiveFetchedAt(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPolling(false);
    }
  }

  function handleClassify() {
    setError(null);
    setNotice(null);
    if (!ensureSession()) return;
    const refunds =
      sep24Status === "refunded" && refundTxHash.trim()
        ? [
            {
              id: refundTxHash.trim(),
              amount: refundAmount.trim() || "0",
              reason:
                errorCode.trim() === "amount_asset_mismatch"
                  ? "amount_asset_mismatch"
                  : undefined,
            },
          ]
        : undefined;
    setRecovery(
      classifyOfframpFailure({
        offrampId: anchorTxId.trim(),
        sep24Status,
        errorCode: errorCode.trim() || undefined,
        paymentSubmittedOnChain: paymentSubmitted,
        streamWithdrawn,
        assetCode: asset,
        refunds,
      })
    );
  }

  function handleRecordPayment() {
    setError(null);
    setNotice(null);
    if (!ensureSession()) return;
    if (!paymentTxHash.trim()) {
      setError("Enter the Stellar payment transaction hash you sent the anchor.");
      return;
    }
    try {
      managerRef.current!.recordPaymentSubmission(
        idempotencyKey,
        paymentTxHash.trim()
      );
      setPaymentSubmitted(true);
      setNotice(
        "Payment recorded for this session. A retry cannot submit a second payment for the same off-ramp."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleReconcileRefund() {
    setError(null);
    setNotice(null);
    if (!ensureSession()) return;
    if (!refundTxHash.trim() || !refundAmount.trim()) {
      setError("Enter the refund transaction hash and amount from your wallet.");
      return;
    }
    try {
      const { session, newlyCredited } =
        managerRef.current!.reconcileRefunds(anchorTxId.trim(), [
          {
            txHash: refundTxHash.trim(),
            amount: refundAmount.trim(),
            assetCode: asset,
            refundedAt: new Date().toISOString(),
          },
        ]);
      setNotice(
        newlyCredited.length > 0
          ? `Refund credited once. Total refunded for this session: ${session.totalRefunded} ${asset}.`
          : "That refund was already recorded — not double-credited."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section
      className="card"
      aria-labelledby="offramp-recovery-title"
      style={{ marginTop: "2rem" }}
    >
      <h2 id="offramp-recovery-title">{t("offramp.title")}</h2>
      <p className="muted">
        {amount
          ? t("offramp.introWithAmount", { streamId, amount, asset })
          : t("offramp.intro", { streamId })}
      </p>

      <div style={{ marginTop: "1rem" }}>
        <p className="muted">
          {anchorConfig
            ? t("anchor.liveConfigured", { domain: anchorConfig.homeDomain })
            : t("anchor.notConfigured")}
        </p>
        {anchorConfig ? (
          <div
            style={{
              display: "flex",
              gap: "0.75rem",
              flexWrap: "wrap",
              alignItems: "end",
              marginTop: "0.75rem",
            }}
          >
            <label>
              {t("anchor.token")}
              <input
                type="password"
                autoComplete="off"
                value={anchorToken}
                onChange={(e) => setAnchorToken(e.target.value)}
              />
            </label>
            <button type="button" onClick={handlePollLive} disabled={polling}>
              {polling ? t("offramp.polling") : t("offramp.livePoll")}
            </button>
            {polling ? (
              <button
                type="button"
                onClick={() => {
                  stopPollRef.current = true;
                }}
              >
                {t("offramp.stopPoll")}
              </button>
            ) : null}
          </div>
        ) : null}
        <p className="muted" style={{ marginTop: "0.75rem" }}>
          {liveFetchedAt
            ? t("anchor.liveSource", {
                time: new Date(liveFetchedAt).toISOString(),
              })
            : t("anchor.userEntered")}
        </p>
      </div>

      <div
        className="row"
        style={{ gap: "0.75rem", flexWrap: "wrap", marginTop: "1rem" }}
      >
        <label>
          {t("offramp.anchorTxId")}
          <input
            value={anchorTxId}
            onChange={(e) => setAnchorTxId(e.target.value)}
          />
        </label>
        <label>
          {t("offramp.status")}
          <select
            value={sep24Status}
            onChange={(e) => {
              setSep24Status(e.target.value);
              setLiveFetchedAt(null);
            }}
          >
            {SEP24_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("offramp.errorCode")}
          <input
            value={errorCode}
            onChange={(e) => setErrorCode(e.target.value)}
            placeholder={t("offramp.errorCodePlaceholder")}
          />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <input
            type="checkbox"
            checked={paymentSubmitted}
            onChange={(e) => setPaymentSubmitted(e.target.checked)}
          />
          {t("offramp.paymentSent")}
        </label>
        <label>
          {t("offramp.paymentTxHash")}
          <input
            value={paymentTxHash}
            onChange={(e) => setPaymentTxHash(e.target.value)}
          />
        </label>
        <label>
          {t("offramp.refundTxHash")}
          <input
            value={refundTxHash}
            onChange={(e) => setRefundTxHash(e.target.value)}
          />
        </label>
        <label>
          {t("offramp.refundAmount", { asset })}
          <input
            value={refundAmount}
            onChange={(e) => setRefundAmount(e.target.value)}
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
        <button type="button" onClick={handleClassify}>
          {t("offramp.explain")}
        </button>
        <button type="button" onClick={handleRecordPayment}>
          {t("offramp.recordPayment")}
        </button>
        <button type="button" onClick={handleReconcileRefund}>
          {t("offramp.reconcileRefund")}
        </button>
      </div>

      {notice && (
        <p role="status" style={{ marginTop: "0.75rem" }}>
          {notice}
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

      {recovery && (
        <div
          role="status"
          style={{
            marginTop: "1rem",
            padding: "0.75rem",
            border: "1px solid var(--border-control)",
            borderRadius: 6,
          }}
        >
          <p>
            {t("offramp.moneyIs", {
              headline: recovery.headline,
              location: recovery.moneyLocation,
            })}
            {" "}
            {recovery.retryable ? t("offramp.safeRetry") : t("offramp.doNotRepay")}
          </p>
          <p>{recovery.explanation}</p>
          <p>
            <strong>{t("offramp.whatNext")}</strong> {recovery.nextSteps}
          </p>
          <p>
            <strong>{t("offramp.yourAction")}</strong> {recovery.userAction}
          </p>
          {recovery.refundDetails && (
            <p>
              {t("offramp.refundedTotal", {
                total: recovery.refundDetails.totalRefunded,
                asset,
                count: recovery.refundDetails.payments.length,
                offrampId: recovery.refundDetails.originalOfframpId,
              })}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
