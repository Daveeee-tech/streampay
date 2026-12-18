"use client";

/**
 * Multi-transaction claim-all UI (#839).
 *
 * Presentational: receives the claim-all run/state from the page and emits
 * confirm / resume / cancel / dismiss events. It renders:
 *  - a pre-flight summary (streams, chunk/transaction count, estimated
 *    claimable per asset) with an explicit confirmation checkbox before the
 *    first signature;
 *  - live per-chunk status (pending -> signing -> submitted -> confirmed/failed)
 *    with settled/skipped counts;
 *  - per-stream skipped reasons mapped from StreamError codes, with the
 *    retryable subset tagged;
 *  - a paused/resume panel after a rejected signature, RPC failure or reload.
 *
 * Runs with a single chunk (<= 20 streams) do not get multi-transaction
 * chrome: they are executed directly by the page.
 */

import { useId, useState } from "react";
import {
  claimFailureKindParam,
  claimFailureReasonKey,
  computeClaimAllProgress,
  firstResumableChunkIndex,
  isMultiTransactionRun,
  type ClaimAllAsset,
  type ClaimAllRun,
} from "@/lib/claim-all";
import { useLocale } from "@/lib/i18n/provider";

export interface ClaimAllProgressPanelProps {
  run: ClaimAllRun;
  /** True while a chunk transaction is in flight. */
  busy?: boolean;
  /** False when the connected wallet no longer matches `run.address`. */
  walletMatches?: boolean;
  onConfirm: () => void;
  onResume: () => void;
  onCancel: () => void;
  onDismiss: () => void;
}

function assetFor(
  run: ClaimAllRun,
  token: string
): ClaimAllAsset {
  const known = run.assets.find((asset) => asset.token === token);
  if (known) return known;
  return {
    token,
    code:
      token.length > 8
        ? `${token.slice(0, 4)}…${token.slice(-4)}`
        : token,
    decimals: 7,
  };
}

export default function ClaimAllProgressPanel({
  run,
  busy = false,
  walletMatches = true,
  onConfirm,
  onResume,
  onCancel,
  onDismiss,
}: ClaimAllProgressPanelProps) {
  const { t, formatToken } = useLocale();
  const headingId = useId();
  const confirmationKey = `${run.createdAt}:${run.status}`;
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const confirmed = confirmedKey === confirmationKey;

  const multi = isMultiTransactionRun(run);
  const progress = computeClaimAllProgress(run);
  const nextIndex = firstResumableChunkIndex(run);
  const nextChunkNumber = nextIndex >= 0 ? nextIndex + 1 : progress.totalChunks;

  // A single-chunk run has no multi-transaction chrome while preparing,
  // running or completed; only an interrupted/failed single chunk is shown.
  if (!multi && run.status !== "paused") return null;

  const formatRaw = (raw: string, token: string): string => {
    const asset = assetFor(run, token);
    let amount = 0n;
    try {
      amount = BigInt(raw);
    } catch {
      amount = 0n;
    }
    return `${formatToken(amount, asset.decimals)} ${asset.code}`;
  };

  if (run.status === "ready") {
    const totalEstimate = run.estimates.length;
    return (
      <section
        className="card"
        aria-labelledby={headingId}
        data-testid="claim-all-panel"
        data-state="preflight"
      >
        <h3 id={headingId}>{t("claimAll.preflight.heading")}</h3>
        <p data-testid="claim-all-preflight-summary">
          {t("claimAll.preflight.summary", {
            streams: run.streamIds.length,
            transactions: run.chunks.length,
          })}
        </p>
        <div data-testid="claim-all-estimate">
          <strong>{t("claimAll.preflight.estimated")}</strong>
          {totalEstimate > 0 ? (
            <ul>
              {run.estimates.map((estimate) => (
                <li key={estimate.token} data-token={estimate.token}>
                  {formatRaw(estimate.amount, estimate.token)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t("claimAll.preflight.noEstimate")}</p>
          )}
        </div>
        {!walletMatches ? (
          <p role="alert" data-testid="claim-all-wallet-mismatch">
            {t("claimAll.walletMismatch")}
          </p>
        ) : null}
        <label>
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) =>
              setConfirmedKey(event.target.checked ? confirmationKey : null)
            }
            data-testid="claim-all-confirm-checkbox"
          />{" "}
          {t("claimAll.preflight.confirmLabel", {
            count: run.chunks.length,
          })}
        </label>
        <div className="row">
          <button
            type="button"
            onClick={onConfirm}
            disabled={!confirmed || busy || !walletMatches}
            data-testid="claim-all-confirm-button"
            style={{
              background: "var(--accent-strong)",
              color: "var(--foreground-on-accent)",
              fontWeight: 600,
            }}
          >
            {t("claimAll.preflight.confirmButton")}
          </button>
          <button type="button" onClick={onCancel} disabled={busy}>
            {t("claimAll.cancel")}
          </button>
        </div>
      </section>
    );
  }

  const completedPercent =
    progress.totalChunks > 0
      ? Math.round((progress.confirmedChunks / progress.totalChunks) * 100)
      : 0;

  return (
    <section
      className="card"
      aria-labelledby={headingId}
      data-testid="claim-all-panel"
      data-state={run.status}
    >
      <h3 id={headingId}>{t("claimAll.title")}</h3>
      {run.status === "paused" ? (
        <>
          <h4 data-testid="claim-all-paused-heading">
            {t("claimAll.paused.heading")}
          </h4>
          <p data-testid="claim-all-paused-body">
            {progress.confirmedChunks > 0
              ? t("claimAll.paused.body", {
                  confirmed: progress.confirmedChunks,
                  total: progress.totalChunks,
                  next: nextChunkNumber,
                })
              : t("claimAll.paused.noProgress", { next: nextChunkNumber })}
          </p>
        </>
      ) : null}

      {run.status === "completed" ? (
        <>
          <h4 data-testid="claim-all-completed-heading">
            {t("claimAll.completed.heading")}
          </h4>
          <p data-testid="claim-all-completed-summary">
            {t("claimAll.completed.summary", {
              settled: progress.settledCount,
              confirmed: progress.confirmedChunks,
              total: progress.totalChunks,
            })}
          </p>
        </>
      ) : null}

      <div
        role="progressbar"
        aria-labelledby={headingId}
        aria-valuemin={0}
        aria-valuemax={progress.totalChunks}
        aria-valuenow={progress.confirmedChunks}
        data-testid="claim-all-progressbar"
        style={{
          height: "8px",
          borderRadius: "999px",
          overflow: "hidden",
          background: "var(--panel)",
        }}
      >
        <div
          style={{
            width: `${completedPercent}%`,
            height: "100%",
            background: "var(--status-success)",
          }}
        />
      </div>

      <p data-testid="claim-all-progress-summary">
        {t("claimAll.progress.transactions", {
          confirmed: progress.confirmedChunks,
          total: progress.totalChunks,
        })}{" "}
        {t("claimAll.progress.settled", { count: progress.settledCount })}{" "}
        {t("claimAll.progress.skipped", { count: progress.skippedCount })}
      </p>

      {multi ? (
        <ol data-testid="claim-all-chunk-list">
          {run.chunks.map((chunk) => (
            <li
              key={chunk.index}
              data-testid={`claim-all-chunk-${chunk.index + 1}`}
              data-status={chunk.status}
              style={{ marginBottom: "6px" }}
            >
              <strong>
                {t("claimAll.chunk.label", {
                  index: chunk.index + 1,
                  total: run.chunks.length,
                })}
              </strong>{" "}
              <span className="muted">
                ({t("claimAll.chunk.streams", {
                  count: chunk.streamIds.length,
                })})
              </span>{" "}
              <span data-testid={`claim-all-chunk-${chunk.index + 1}-status`}>
                {t("claimAll.chunk.status", { status: chunk.status })}
              </span>
              {chunk.status === "confirmed" ? (
                <span
                  data-testid={`claim-all-chunk-${chunk.index + 1}-outcome`}
                >
                  {" — "}
                  {t("claimAll.chunk.outcome", {
                    settled: (chunk.entries ?? []).filter(
                      (entry) => entry.code === 0
                    ).length,
                    skipped: (chunk.entries ?? []).filter(
                      (entry) => entry.code !== 0
                    ).length,
                  })}
                </span>
              ) : null}
              {chunk.status === "failed" ? (
                <span data-testid={`claim-all-chunk-${chunk.index + 1}-failure`}>
                  {" — "}
                  {t("claimAll.chunk.failure", {
                    kind: claimFailureKindParam(chunk.failureKind),
                  })}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}

      {progress.failedStreams.length > 0 ? (
        <div data-testid="claim-all-failures">
          <h4>{t("claimAll.failures.heading")}</h4>
          <ul>
            {progress.failedStreams.map((failure) => {
              const reasonKey = claimFailureReasonKey(failure.code);
              const reason = reasonKey
                ? t(reasonKey)
                : t("claimAll.reason.unknown", { code: failure.code });
              return (
                <li
                  key={failure.streamId}
                  data-testid={`claim-all-failure-${failure.streamId}`}
                  data-retryable={failure.retryable ? "true" : "false"}
                >
                  {t("claimAll.failures.line", {
                    id: failure.streamId,
                    reason,
                  })}{" "}
                  <span className="muted">
                    (
                    {t(
                      failure.retryable
                        ? "claimAll.failures.retryableTag"
                        : "claimAll.failures.nonRetryableTag"
                    )}
                    )
                  </span>
                </li>
              );
            })}
          </ul>
          {progress.retryableFailedStreams.length > 0 ? (
            <p className="muted" data-testid="claim-all-retryable-summary">
              {t("claimAll.failures.retryableSummary", {
                count: progress.retryableFailedStreams.length,
              })}
            </p>
          ) : null}
        </div>
      ) : null}

      {run.status === "completed" && progress.totals.length > 0 ? (
        <div data-testid="claim-all-totals">
          <strong>{t("claimAll.completed.totals")}</strong>
          <ul>
            {progress.totals.map((total) => {
              const asset = assetFor(run, total.token);
              return (
                <li key={total.token} data-token={total.token}>
                  {formatToken(total.amount, asset.decimals)} {asset.code}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {run.status === "paused" ? (
        <>
          {!walletMatches ? (
            <p role="alert" data-testid="claim-all-wallet-mismatch">
              {t("claimAll.walletMismatch")}
            </p>
          ) : null}
          <div className="row">
            <button
              type="button"
              onClick={onResume}
              disabled={busy || !walletMatches}
              data-testid="claim-all-resume-button"
              style={{
                background: "var(--accent-strong)",
                color: "var(--foreground-on-accent)",
                fontWeight: 600,
              }}
            >
              {t("claimAll.resumeButton")}
            </button>
          </div>
        </>
      ) : null}

      {run.status === "completed" ? (
        <div className="row">
          <button type="button" onClick={onDismiss}>
            {t("claimAll.done")}
          </button>
        </div>
      ) : null}
    </section>
  );
}
