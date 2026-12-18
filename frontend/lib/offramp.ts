/**
 * Anchor-agnostic SEP-24 / SEP-38 off-ramp failure taxonomy, recovery state
 * machine, and idempotent session/refund manager (#776).
 *
 * Design invariants:
 * - Anchor-agnostic: no named anchor partner or anchor-specific branches.
 * - StreamPay never holds fiat, never collects/stores KYC or bank details,
 *   and never custodies funds in this flow.
 * - Every failure state explains: (1) where the money is, (2) what happens next,
 *   and (3) what action (if any) the user must take — no dead-end error screens.
 * - Idempotency & replay safety: retrying after ambiguous failure cannot
 *   double-pay; refund detection cannot double-credit UI/accounting views.
 */

export type OfframpFailureClass =
  | "hosted_flow_expired"
  | "kyc_rejected"
  | "payment_sent_anchor_error"
  | "refunded"
  | "anchor_downtime"
  | "amount_asset_mismatch_refund";

export type MoneyLocation = "in_stream" | "in_wallet" | "with_anchor" | "refunded";

export interface RefundPaymentRecord {
  txHash: string;
  amount: string;
  assetCode: string;
  fee?: string;
  refundedAt: string;
  reason?: string;
}

export interface OfframpRecoveryState {
  failureClass: OfframpFailureClass;
  moneyLocation: MoneyLocation;
  headline: string;
  explanation: string;
  nextSteps: string;
  userAction: string;
  retryable: boolean;
  refundDetails?: {
    originalOfframpId: string;
    payments: RefundPaymentRecord[];
    totalRefunded: string;
  };
}

export interface FailureClassificationInput {
  offrampId: string;
  sep24Status?: string;
  errorCode?: string;
  httpStatus?: number;
  malformedPayload?: boolean;
  timedOut?: boolean;
  paymentSubmittedOnChain: boolean;
  streamWithdrawn: boolean;
  assetCode?: string;
  refunds?: Array<{
    id: string;
    amount: string;
    fee?: string;
    refunded_at?: string;
    reason?: string;
  }>;
}

/**
 * Maps any off-ramp failure or refund signal into a structured, non-dead-end
 * user-facing recovery state.
 */
export function classifyOfframpFailure(input: FailureClassificationInput): OfframpRecoveryState {
  const walletOrStream: MoneyLocation = input.streamWithdrawn ? "in_wallet" : "in_stream";
  const whereText =
    walletOrStream === "in_wallet"
      ? "Your tokens are safely in your Stellar wallet."
      : "Your funds remain safely accrued in the StreamPay contract.";

  // 1. Refunded (including amount/asset mismatch refunds)
  if (input.sep24Status === "refunded" || (input.refunds && input.refunds.length > 0)) {
    const isMismatch =
      input.errorCode === "amount_asset_mismatch" ||
      input.refunds?.some((r) => r.reason === "amount_asset_mismatch");

    const payments: RefundPaymentRecord[] = (input.refunds ?? []).map((r) => ({
      txHash: r.id,
      amount: r.amount,
      assetCode: input.assetCode ?? "UNKNOWN",
      fee: r.fee,
      refundedAt: r.refunded_at ?? new Date().toISOString(),
      reason: r.reason,
    }));

    const totalRefunded = payments
      .reduce((acc, p) => acc + Number(p.amount || 0), 0)
      .toFixed(2);

    if (isMismatch) {
      return {
        failureClass: "amount_asset_mismatch_refund",
        moneyLocation: "refunded",
        headline: "Payment refunded due to amount or asset mismatch",
        explanation:
          "The on-chain Stellar payment did not match the anchor's expected amount or asset, so the anchor returned the funds to your Stellar wallet.",
        nextSteps:
          "Verify your wallet balance for the incoming refund transaction and start a fresh quote if you still wish to off-ramp.",
        userAction: "Confirm the refund in your wallet, then start a new off-ramp session with the exact quoted amount and asset.",
        retryable: true,
        refundDetails: {
          originalOfframpId: input.offrampId,
          payments,
          totalRefunded,
        },
      };
    }

    return {
      failureClass: "refunded",
      moneyLocation: "refunded",
      headline: "Off-ramp payment refunded to your Stellar wallet",
      explanation:
        "The anchor could not complete the fiat payout and returned your crypto funds on-chain to your Stellar wallet.",
      nextSteps:
        "Your balance has been credited on Stellar. No fiat transfer will occur for this session.",
      userAction: "Review the linked refund transaction in your wallet or start a new off-ramp if needed.",
      retryable: true,
      refundDetails: {
        originalOfframpId: input.offrampId,
        payments,
        totalRefunded,
      },
    };
  }

  // 2. Hosted flow expired / abandoned before payment
  if (input.sep24Status === "expired") {
    return {
      failureClass: "hosted_flow_expired",
      moneyLocation: walletOrStream,
      headline: "Anchor session expired",
      explanation: `The hosted KYC/payout session timed out before completion. ${whereText}`,
      nextSteps: "No on-chain payment was sent to the anchor.",
      userAction: "Start a new off-ramp session when you are ready to complete the hosted flow.",
      retryable: true,
    };
  }

  // 3. KYC / jurisdiction rejection at anchor
  if (
    input.sep24Status === "error" &&
    (input.errorCode === "kyc_rejected" ||
      input.errorCode === "customer_jurisdiction_unsupported" ||
      !input.paymentSubmittedOnChain)
  ) {
    if (input.paymentSubmittedOnChain) {
      return {
        failureClass: "payment_sent_anchor_error",
        moneyLocation: "with_anchor",
        headline: "Anchor reported an error after receiving your payment",
        explanation:
          "Your Stellar payment was sent to the anchor, but the anchor encountered an error clearing the fiat payout. Funds are currently held by the anchor pending resolution or refund.",
        nextSteps:
          "StreamPay cannot force anchor or fiat bank outcomes. The anchor will either retry payout or issue an on-chain Stellar refund.",
        userAction:
          "Keep your off-ramp ID and Stellar tx hash; contact the anchor's support if a refund does not arrive.",
        retryable: false,
      };
    }

    return {
      failureClass: "kyc_rejected",
      moneyLocation: walletOrStream,
      headline: "Anchor verification declined",
      explanation: `The anchor declined this off-ramp during hosted verification. ${whereText}`,
      nextSteps:
        "StreamPay does not collect or store KYC/bank details and cannot override anchor eligibility decisions.",
      userAction:
        "Check the anchor's supported regions/requirements or use a different anchor or on-chain transfer.",
      retryable: false,
    };
  }

  // 4. Payment sent, then anchor error
  if (input.paymentSubmittedOnChain && input.sep24Status === "error") {
    return {
      failureClass: "payment_sent_anchor_error",
      moneyLocation: "with_anchor",
      headline: "Anchor error after Stellar payment",
      explanation:
        "Your Stellar payment was delivered to the anchor, but fiat settlement failed. Your funds are currently with the anchor.",
      nextSteps:
        "StreamPay cannot force fiat payouts. Monitor this session for an automatic on-chain refund from the anchor.",
      userAction:
        "Do NOT send a second payment. Save your transaction ID and contact the anchor's support if status does not update to refunded.",
      retryable: false,
    };
  }

  // 5. Anchor downtime / 429 / 5xx / timeout / malformed response
  const midFlowLocation: MoneyLocation = input.paymentSubmittedOnChain
    ? "with_anchor"
    : walletOrStream;

  return {
    failureClass: "anchor_downtime",
    moneyLocation: midFlowLocation,
    headline:
      input.httpStatus === 429
        ? "Anchor rate limit reached"
        : "Anchor temporarily unreachable",
    explanation: input.paymentSubmittedOnChain
      ? "Your Stellar payment was already submitted, and the anchor API is temporarily unavailable or returned an unreadable response. Your funds are with the anchor."
      : `The anchor API is temporarily unavailable (${input.timedOut ? "timeout" : input.malformedPayload ? "malformed response" : `HTTP ${input.httpStatus ?? "error"}`}). ${whereText}`,
    nextSteps: input.paymentSubmittedOnChain
      ? "Do NOT re-send the Stellar payment. Poll the existing session ID once the anchor recovers."
      : "Safe to retry status check or initiation using the same idempotency key.",
    userAction: input.paymentSubmittedOnChain
      ? "Wait and refresh status using your existing session ID (do not pay again)."
      : "Wait briefly and retry.",
    retryable: true,
  };
}

export interface OfframpSession {
  idempotencyKey: string;
  anchorTxId: string;
  streamId: string;
  assetCode: string;
  amount: string;
  paymentTxHash: string | null;
  refunds: RefundPaymentRecord[];
  seenRefundTxHashes: Set<string>;
  totalRefunded: number;
  status: string;
}

/**
 * In-memory idempotency and refund-deduplication coordinator.
 * Prevents double-payment on retry and double-crediting on repeated refund polls.
 */
export class OfframpSessionManager {
  private readonly byIdempotencyKey = new Map<string, OfframpSession>();
  private readonly byAnchorTxId = new Map<string, OfframpSession>();

  /**
   * Idempotently registers or returns an existing off-ramp session for `idempotencyKey`.
   */
  registerSession(params: {
    idempotencyKey: string;
    anchorTxId: string;
    streamId: string;
    assetCode: string;
    amount: string;
    status?: string;
  }): { session: OfframpSession; replayed: boolean } {
    const existing = this.byIdempotencyKey.get(params.idempotencyKey);
    if (existing) {
      return { session: existing, replayed: true };
    }
    const session: OfframpSession = {
      idempotencyKey: params.idempotencyKey,
      anchorTxId: params.anchorTxId,
      streamId: params.streamId,
      assetCode: params.assetCode,
      amount: params.amount,
      paymentTxHash: null,
      refunds: [],
      seenRefundTxHashes: new Set(),
      totalRefunded: 0,
      status: params.status ?? "incomplete",
    };
    this.byIdempotencyKey.set(params.idempotencyKey, session);
    this.byAnchorTxId.set(params.anchorTxId, session);
    return { session, replayed: false };
  }

  /**
   * Guards Stellar payment submission so retrying after an ambiguous failure
   * cannot submit a second payment for the same off-ramp session.
   */
  recordPaymentSubmission(idempotencyKey: string, txHash: string): OfframpSession {
    const session = this.byIdempotencyKey.get(idempotencyKey);
    if (!session) {
      throw new Error(`Unknown off-ramp session for idempotencyKey "${idempotencyKey}".`);
    }
    if (session.paymentTxHash !== null) {
      throw new Error(
        `Duplicate payment blocked: session "${idempotencyKey}" already submitted Stellar tx "${session.paymentTxHash}".`
      );
    }
    session.paymentTxHash = txHash;
    session.status = "pending_anchor";
    return session;
  }

  /**
   * Reconciles detected refund payments against the original off-ramp session.
   * Deduplicates by `refund.txHash` so repeated polls/events never double-credit.
   */
  reconcileRefunds(
    anchorTxId: string,
    incomingRefunds: RefundPaymentRecord[]
  ): { session: OfframpSession; newlyCredited: RefundPaymentRecord[] } {
    const session = this.byAnchorTxId.get(anchorTxId);
    if (!session) {
      throw new Error(`Unknown off-ramp anchorTxId "${anchorTxId}".`);
    }
    const newlyCredited: RefundPaymentRecord[] = [];
    for (const refund of incomingRefunds) {
      if (session.seenRefundTxHashes.has(refund.txHash)) continue;
      session.seenRefundTxHashes.add(refund.txHash);
      session.refunds.push(refund);
      session.totalRefunded += Number(refund.amount || 0);
      session.status = "refunded";
      newlyCredited.push(refund);
    }
    return { session, newlyCredited };
  }
}
