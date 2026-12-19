import { describe, expect, it } from "vitest";
import {
  classifyOfframpFailure,
  OfframpSessionManager,
  type OfframpFailureClass,
} from "./offramp";

describe("off-ramp failure taxonomy & idempotency (#776)", () => {
  it("maps every failure class to a clear recovery state with moneyLocation and userAction", () => {
    const cases: Array<{
      label: string;
      input: Parameters<typeof classifyOfframpFailure>[0];
      expectedClass: OfframpFailureClass;
      expectedLocation: string;
      retryable: boolean;
    }> = [
      {
        label: "hosted flow expired while still in stream",
        input: {
          offrampId: "tx_1",
          sep24Status: "expired",
          paymentSubmittedOnChain: false,
          streamWithdrawn: false,
        },
        expectedClass: "hosted_flow_expired",
        expectedLocation: "in_stream",
        retryable: true,
      },
      {
        label: "kyc rejected after stream withdrawal (funds in wallet)",
        input: {
          offrampId: "tx_2",
          sep24Status: "error",
          errorCode: "customer_jurisdiction_unsupported",
          paymentSubmittedOnChain: false,
          streamWithdrawn: true,
        },
        expectedClass: "kyc_rejected",
        expectedLocation: "in_wallet",
        retryable: false,
      },
      {
        label: "payment sent but anchor errors",
        input: {
          offrampId: "tx_3",
          sep24Status: "error",
          errorCode: "anchor_processing_error",
          paymentSubmittedOnChain: true,
          streamWithdrawn: true,
        },
        expectedClass: "payment_sent_anchor_error",
        expectedLocation: "with_anchor",
        retryable: false,
      },
      {
        label: "refunded status links refund payment",
        input: {
          offrampId: "tx_4",
          sep24Status: "refunded",
          paymentSubmittedOnChain: true,
          streamWithdrawn: true,
          assetCode: "USDC",
          refunds: [
            {
              id: "r".repeat(64),
              amount: "250.00",
              refunded_at: "2026-12-17T12:00:00Z",
              reason: "anchor_payout_cancelled",
            },
          ],
        },
        expectedClass: "refunded",
        expectedLocation: "refunded",
        retryable: true,
      },
      {
        label: "amount/asset mismatch refund",
        input: {
          offrampId: "tx_5",
          sep24Status: "refunded",
          errorCode: "amount_asset_mismatch",
          paymentSubmittedOnChain: true,
          streamWithdrawn: true,
          assetCode: "USDC",
          refunds: [
            {
              id: "m".repeat(64),
              amount: "200.00",
              reason: "amount_asset_mismatch",
            },
          ],
        },
        expectedClass: "amount_asset_mismatch_refund",
        expectedLocation: "refunded",
        retryable: true,
      },
      {
        label: "anchor downtime mid-flow after payment",
        input: {
          offrampId: "tx_6",
          httpStatus: 503,
          paymentSubmittedOnChain: true,
          streamWithdrawn: true,
        },
        expectedClass: "anchor_downtime",
        expectedLocation: "with_anchor",
        retryable: true,
      },
    ];

    for (const c of cases) {
      const state = classifyOfframpFailure(c.input);
      expect(state.failureClass, c.label).toBe(c.expectedClass);
      expect(state.moneyLocation, c.label).toBe(c.expectedLocation);
      expect(state.retryable, c.label).toBe(c.retryable);
      expect(state.headline.length).toBeGreaterThan(0);
      expect(state.explanation.length).toBeGreaterThan(0);
      expect(state.nextSteps.length).toBeGreaterThan(0);
      expect(state.userAction.length).toBeGreaterThan(0);
    }
  });

  it("prevents duplicate initiation and double-payment on retry", () => {
    const mgr = new OfframpSessionManager();
    const first = mgr.registerSession({
      idempotencyKey: "idem-stream-42-1",
      anchorTxId: "tx_abc",
      streamId: "42",
      assetCode: "USDC",
      amount: "250.00",
    });
    expect(first.replayed).toBe(false);

    // Retrying initiation with same idempotencyKey returns existing session
    const replay = mgr.registerSession({
      idempotencyKey: "idem-stream-42-1",
      anchorTxId: "tx_should_ignore",
      streamId: "42",
      assetCode: "USDC",
      amount: "250.00",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.session.anchorTxId).toBe("tx_abc");

    // First payment submission succeeds
    mgr.recordPaymentSubmission("idem-stream-42-1", "a".repeat(64));

    // Second payment submission for the same session is blocked
    expect(() =>
      mgr.recordPaymentSubmission("idem-stream-42-1", "b".repeat(64))
    ).toThrow(/Duplicate payment blocked/);
  });

  it("deduplicates refund detection so repeated polls cannot double-credit", () => {
    const mgr = new OfframpSessionManager();
    mgr.registerSession({
      idempotencyKey: "idem-stream-43-1",
      anchorTxId: "tx_refund_1",
      streamId: "43",
      assetCode: "USDC",
      amount: "100.00",
    });
    mgr.recordPaymentSubmission("idem-stream-43-1", "c".repeat(64));

    const refundRecord = {
      txHash: "d".repeat(64),
      amount: "100.00",
      assetCode: "USDC",
      refundedAt: "2026-12-17T12:05:00Z",
      reason: "anchor_payout_cancelled",
    };

    const firstPoll = mgr.reconcileRefunds("tx_refund_1", [refundRecord]);
    expect(firstPoll.newlyCredited).toHaveLength(1);
    expect(firstPoll.session.totalRefunded).toBe(100);

    // Second poll with the same refund txHash must not double-credit
    const secondPoll = mgr.reconcileRefunds("tx_refund_1", [refundRecord]);
    expect(secondPoll.newlyCredited).toHaveLength(0);
    expect(secondPoll.session.totalRefunded).toBe(100);
    expect(secondPoll.session.refunds).toHaveLength(1);
  });
});
