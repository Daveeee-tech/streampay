"use client";

import React, { useRef, useState } from "react";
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
 * Honest boundary: StreamPay has no live anchor connection yet, so the
 * SEP-24 status and refund details are entered from the user's own anchor
 * session. Nothing here holds fiat, KYC, or bank details, and no anchor
 * outcome can be forced from this panel.
 */
export default function OfframpRecoveryPanel({
  streamId,
  assetCode,
  amount,
  streamWithdrawn = false,
}: OfframpRecoveryPanelProps) {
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
      <h2 id="offramp-recovery-title">Anchor Off-Ramp Recovery</h2>
      <p className="muted">
        Cashing out stream <code>{streamId}</code>
        {amount ? (
          <>
            {" "}
            ({amount} {asset} available)
          </>
        ) : null}{" "}
        through a SEP-24 anchor? Register the session here so retries cannot
        double-pay, and get a plain explanation of where your money is if the
        anchor flow fails. StreamPay has no live anchor connection yet — enter
        the status from your own anchor session. StreamPay never holds fiat,
        KYC, or bank details and cannot force an anchor payout.
      </p>

      <div
        className="row"
        style={{ gap: "0.75rem", flexWrap: "wrap", marginTop: "1rem" }}
      >
        <label>
          Anchor transaction id (SEP-24)
          <input
            value={anchorTxId}
            onChange={(e) => setAnchorTxId(e.target.value)}
          />
        </label>
        <label>
          SEP-24 status from anchor
          <select
            value={sep24Status}
            onChange={(e) => setSep24Status(e.target.value)}
          >
            {SEP24_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </label>
        <label>
          Anchor error code (if any)
          <input
            value={errorCode}
            onChange={(e) => setErrorCode(e.target.value)}
            placeholder="e.g. kyc_rejected"
          />
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <input
            type="checkbox"
            checked={paymentSubmitted}
            onChange={(e) => setPaymentSubmitted(e.target.checked)}
          />
          Stellar payment already sent to anchor
        </label>
        <label>
          Stellar payment tx hash
          <input
            value={paymentTxHash}
            onChange={(e) => setPaymentTxHash(e.target.value)}
          />
        </label>
        <label>
          Refund tx hash (if refunded)
          <input
            value={refundTxHash}
            onChange={(e) => setRefundTxHash(e.target.value)}
          />
        </label>
        <label>
          Refund amount ({asset})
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
          Explain My Session Status
        </button>
        <button type="button" onClick={handleRecordPayment}>
          Record Payment Submission
        </button>
        <button type="button" onClick={handleReconcileRefund}>
          Reconcile Refund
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
            <strong>{recovery.headline}</strong> — money is:{" "}
            <code>{recovery.moneyLocation}</code>
            {recovery.retryable ? " · safe to retry" : " · do not re-pay"}
          </p>
          <p>{recovery.explanation}</p>
          <p>
            <strong>What happens next:</strong> {recovery.nextSteps}
          </p>
          <p>
            <strong>Your action:</strong> {recovery.userAction}
          </p>
          {recovery.refundDetails && (
            <p>
              Refunded total: {recovery.refundDetails.totalRefunded} {asset}{" "}
              across {recovery.refundDetails.payments.length} payment(s) for
              off-ramp <code>{recovery.refundDetails.originalOfframpId}</code>.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
