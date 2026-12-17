"use client";

/**
 * Pre-flight summary, live chunk progress, per-stream outcome list and resume
 * controls for the multi-transaction claim-all flow.
 */

import { useLocale } from "@/lib/i18n/provider";
import {
  claimFailureReasonKey,
  summarizeClaimAll,
  type ClaimAllChunkState,
  type ClaimAllState,
} from "@/lib/claim-all";

export interface ClaimAllAssetLabel {
  code: string;
  decimals: number;
}

export interface ClaimAllPanelProps {
  state: ClaimAllState;
  assetLabels?: Record<string, ClaimAllAssetLabel>;
  running?: boolean;
  canResume?: boolean;
  onConfirm?: () => void;
  onCancel?: () => void;
  onResume?: () => void;
  onDismiss?: () => void;
}

const PHASE_KEY = {
  pending: "claimAll.phase.pending",
  signing: "claimAll.phase.signing",
  submitted: "claimAll.phase.submitted",
  confirmed: "claimAll.phase.confirmed",
  failed: "claimAll.phase.failed",
} as const;

export default function ClaimAllPanel({
  state,
  assetLabels = {},
  running = false,
  canResume = true,
  onConfirm,
  onCancel,
  onResume,
  onDismiss,
}: ClaimAllPanelProps) {
  const { t, formatToken } = useLocale();
  const summary = summarizeClaimAll(state);
  const chunks = state.chunks;
  const multi = chunks.length > 1;
  const activeChunk =
    chunks.find(
      (chunk) => chunk.phase === "signing" || chunk.phase === "submitted"
    ) ??
    chunks.find((chunk) => chunk.phase === "failed") ??
    chunks.find((chunk) => chunk.phase === "pending");
  const firstUnconfirmed = summary.firstUnconfirmedChunk;

  function formatTokenAmount(amount: bigint, token: string): string {
    const meta = assetLabels[token];
    const decimals = meta?.decimals ?? 7;
    const code = meta?.code ?? `${token.slice(0, 4)}…${token.slice(-4)}`;
    return `${formatToken(amount, decimals)} ${code}`;
  }

  function formatEstimate(): string | null {
    const nonZero = state.estimate.filter((entry) => BigInt(entry.amount) > 0n);
    if (nonZero.length === 0) return null;
    return nonZero
      .map((entry) => formatTokenAmount(BigInt(entry.amount), entry.token))
      .join(", ");
  }

  function formatSettledTotals(): string {
    if (summary.transfers.length === 0) return "";
    return summary.transfers
      .map((transfer) => formatTokenAmount(transfer.amount, transfer.token))
      .join(", ");
  }

  function failureMessage(
    chunk: ClaimAllChunkState
  ): string {
    const error = chunk.error;
    const index = chunk.index + 1;
    if (!error) {
      return t("claimAll.failed.unknown", { message: "" });
    }
    switch (error.kind) {
      case "rejected":
        return t("claimAll.failed.rejected", { index });
      case "rpc":
        return t("claimAll.failed.rpc", { message: error.message });
      case "contract":
        return t("claimAll.failed.contract", { message: error.message });
      case "interrupted":
        return t("claimAll.failed.interrupted", { index });
      case "accountChanged":
        return t("claimAll.failed.accountChanged", {
          address: state.recipient,
          index,
        });
      case "disconnected":
        return t("claimAll.failed.disconnected", { index });
      default:
        return t("claimAll.failed.unknown", { message: error.message });
    }
  }

  if (state.status === "preflight") {
    const estimate = formatEstimate();
    return (
      <section
        className="card"
        data-testid="claim-all-preflight"
        aria-label={t("claimAll.preflightTitle")}
      >
        <h3>{t("claimAll.preflightTitle")}</h3>
        <p data-testid="claim-all-preflight-summary">
          {t("claimAll.preflightSummary", {
            streams: state.streamIds.length,
            transactions: chunks.length,
          })}
        </p>
        <p className="muted" data-testid="claim-all-preflight-warning">
          {multi
            ? t("claimAll.preflightMulti")
            : t("claimAll.preflightSingle")}
        </p>
        <p data-testid="claim-all-preflight-estimate">
          {estimate
            ? t("claimAll.preflightEstimate", { amounts: estimate })
            : t("claimAll.preflightEstimateNone")}
        </p>
        <div className="row">
          <button
            type="button"
            data-testid="claim-all-confirm"
            onClick={onConfirm}
            disabled={running}
          >
            {t("claimAll.confirm")}
          </button>
          <button
            type="button"
            data-testid="claim-all-cancel"
            onClick={onCancel}
          >
            {t("claimAll.cancel")}
          </button>
        </div>
      </section>
    );
  }

  const failedChunk = chunks.find((chunk) => chunk.phase === "failed");
  const completed = state.status === "completed";
  return (
    <section
      className="card"
      data-testid="claim-all-progress"
      aria-live="polite"
      aria-label={t("claimAll.progressTitle")}
    >
      <h3>
        {completed
          ? t("claimAll.completedTitle")
          : t("claimAll.progressTitle")}
      </h3>

      {multi ? (
        <ol data-testid="claim-all-chunks">
          {chunks.map((chunk) => (
            <li
              key={chunk.index}
              data-testid={`claim-all-chunk-${chunk.index}`}
              data-phase={chunk.phase}
            >
              <span>
                {t("claimAll.chunkLabel", {
                  index: chunk.index + 1,
                  total: chunks.length,
                })}
              </span>
              {" — "}
              <span>{t(PHASE_KEY[chunk.phase])}</span>
              {chunk.txHash ? (
                <code data-testid={`claim-all-chunk-tx-${chunk.index}`}>
                  {" "}
                  {chunk.txHash}
                </code>
              ) : null}
            </li>
          ))}
        </ol>
      ) : activeChunk ? (
        <p data-testid="claim-all-single-phase" data-phase={activeChunk.phase}>
          {t(PHASE_KEY[activeChunk.phase])}
        </p>
      ) : (
        <p data-testid="claim-all-single-phase" data-phase="confirmed">
          {t("claimAll.phase.confirmed")}
        </p>
      )}

      <p className="muted" data-testid="claim-all-totals">
        {t("claimAll.totals", {
          settled: summary.settledCount,
          skipped: summary.skippedCount,
        })}
      </p>

      {completed ? (
        <div data-testid="claim-all-complete">
          <p>
            {summary.settledCount > 0
              ? t("claimAll.completedSummary", {
                  amounts: formatSettledTotals(),
                  settled: summary.settledCount,
                })
              : t("claimAll.completedNone", { skipped: summary.skippedCount })}
          </p>
          {state.nextOffset !== null ? (
            <p className="muted" data-testid="claim-all-next-offset">
              {t("claimAll.remaining", { offset: state.nextOffset })}
            </p>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              data-testid="claim-all-dismiss"
              onClick={onDismiss}
            >
              {t("claimAll.dismiss")}
            </button>
          ) : null}
        </div>
      ) : null}

      {!completed && state.haltReason === "accountChanged" ? (
        <p data-testid="claim-all-halted" data-reason="accountChanged">
          {t("claimAll.halted.accountChanged", { address: state.recipient })}
        </p>
      ) : null}
      {!completed && state.haltReason === "disconnected" ? (
        <p data-testid="claim-all-halted" data-reason="disconnected">
          {t("claimAll.halted.disconnected")}
        </p>
      ) : null}

      {!completed && failedChunk ? (
        <p data-testid="claim-all-failure" data-kind={failedChunk.error?.kind ?? "unknown"}>
          {failureMessage(failedChunk)}
        </p>
      ) : null}

      {summary.skipped.length > 0 ? (
        <div data-testid="claim-all-skipped">
          <h4>{t("claimAll.skippedTitle")}</h4>
          <ul>
            {summary.skipped.map((entry) => {
              const reasonKey = claimFailureReasonKey(entry.code);
              const reason =
                reasonKey === "claimAll.reason.unknown"
                  ? t("claimAll.reason.unknown", { code: entry.code })
                  : t(
                      reasonKey as Exclude<
                        typeof reasonKey,
                        "claimAll.reason.unknown"
                      >
                    );
              return (
                <li
                  key={`${entry.streamId}-${entry.code}`}
                  data-testid={`claim-all-skip-${entry.streamId}`}
                  data-retryable={entry.retryable ? "true" : "false"}
                >
                  {t("claimAll.streamLine", { id: entry.streamId, reason })}{" "}
                  <span className="muted">
                    {entry.retryable
                      ? t("claimAll.retryableBadge")
                      : t("claimAll.permanentBadge")}
                  </span>
                </li>
              );
            })}
          </ul>
          {summary.retryableSkipped.length > 0 ? (
            <p data-testid="claim-all-retryable">
              {t("claimAll.retryableSubset", {
                items: summary.retryableSkipped
                  .map((entry) => `#${entry.streamId}`)
                  .join(", "),
              })}
            </p>
          ) : null}
        </div>
      ) : null}

      {!completed && firstUnconfirmed !== null && !running && onResume ? (
        <button
          type="button"
          data-testid="claim-all-resume"
          onClick={onResume}
          disabled={!canResume}
        >
          {t("claimAll.resume", { index: firstUnconfirmed + 1 })}
        </button>
      ) : null}
    </section>
  );
}
