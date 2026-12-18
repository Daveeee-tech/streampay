import { describe, expect, it } from "vitest";
import {
  buildSignedSlippageBounds,
  checkSlippageAtSigning,
  computeMinReceived,
  confirmSlippagePreview,
  createSlippageGuard,
  DEFAULT_SLIPPAGE_TOLERANCE_BPS,
  isWithinSlippageTolerance,
  updatePreviewedQuote,
  updateSlippageTolerance,
} from "./fx-slippage";

describe("FX slippage guards (#801)", () => {
  it("uses explicit default tolerance of 50 bps and BigInt min-received math", () => {
    expect(DEFAULT_SLIPPAGE_TOLERANCE_BPS).toBe(50n);
    // 10_000 * (10_000 - 50) / 10_000 = 9_950
    expect(computeMinReceived(10_000n, 50n)).toBe(9_950n);
    // 1_000_000_000 * (10_000 - 50) / 10_000 = 995_000_000
    expect(computeMinReceived(1_000_000_000n, 50n)).toBe(995_000_000n);
  });

  it("allows deviation exactly at tolerance and blocks 1bp beyond", () => {
    const preview = 1_000_000n;
    const toleranceBps = 50n; // 0.50% -> minReceived = 995_000n

    // Exactly 50 bps unfavorable deviation -> passes
    expect(isWithinSlippageTolerance(preview, 995_000n, toleranceBps)).toBe(true);

    // 51 bps unfavorable deviation (1 bp beyond) -> blocks
    expect(isWithinSlippageTolerance(preview, 994_900n, toleranceBps)).toBe(false);

    // Even 1 stroop below exact tolerance boundary -> blocks
    expect(isWithinSlippageTolerance(preview, 994_999n, toleranceBps)).toBe(false);

    // Favorable rate improvement -> passes
    expect(isWithinSlippageTolerance(preview, 1_005_000n, toleranceBps)).toBe(true);
  });

  it("encodes min-received bounds correctly in signed payload for path_payment and sep38_quote", () => {
    for (const flowType of ["path_payment", "sep38_quote"] as const) {
      let guard = createSlippageGuard({
        flowType,
        sendAsset: "USDC",
        receiveAsset: "EURC",
        sendAmount: 2_000_000_000n,
        previewedReceiveAmount: 1_840_000_000n,
        toleranceBps: 75n, // 0.75% -> 1_840_000_000 * 9925 / 10000 = 1_826_200_000
      });
      guard = confirmSlippagePreview(guard);

      const bounds = buildSignedSlippageBounds(guard);
      expect(bounds).toEqual({
        flowType,
        sendAsset: "USDC",
        receiveAsset: "EURC",
        sendAmount: "2000000000",
        minReceived: "1826200000",
        toleranceBps: "75",
      });

      const signing = checkSlippageAtSigning(guard, 1_826_200_000n, "2026-12-17T00:00:00Z");
      expect(signing.allowed).toBe(true);
      if (signing.allowed) {
        expect(signing.bounds).toEqual(bounds);
        expect(signing.auditSummary.decision).toBe("allowed");
        expect(signing.auditSummary.minReceived).toBe("1826200000");
        expect(signing.auditSummary.toleranceBps).toBe("75");
      }
    }
  });

  it("re-derives bounds and requires re-confirmation when tolerance changes", () => {
    let guard = createSlippageGuard({
      flowType: "sep38_quote",
      sendAsset: "USDC",
      receiveAsset: "NGN",
      sendAmount: 1_000_000_000n,
      previewedReceiveAmount: 100_000n,
      toleranceBps: 50n,
    });
    guard = confirmSlippagePreview(guard);
    expect(guard.minReceived).toBe(99_500n);
    expect(guard.confirmed).toBe(true);

    // Changing tolerance must re-derive minReceived and clear confirmed flag
    guard = updateSlippageTolerance(guard, 100n);
    expect(guard.minReceived).toBe(99_000n);
    expect(guard.confirmed).toBe(false);

    // Signing must be blocked until user re-confirms
    const blocked = checkSlippageAtSigning(guard, 99_500n);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.reason).toBe("reconfirmation_required");
    }

    // Re-confirming allows signing
    guard = confirmSlippagePreview(guard);
    const allowed = checkSlippageAtSigning(guard, 99_000n);
    expect(allowed.allowed).toBe(true);
  });

  it("blocks signing with re-preview prompt when fresh quote exceeds tolerance", () => {
    let guard = createSlippageGuard({
      flowType: "path_payment",
      sendAsset: "USDC",
      receiveAsset: "EURC",
      sendAmount: 1_000_000_000n,
      previewedReceiveAmount: 1_000_000n,
      toleranceBps: 50n,
    });
    guard = confirmSlippagePreview(guard);

    const blocked = checkSlippageAtSigning(guard, 994_900n);
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.reason).toBe("slippage_exceeded");
      expect(blocked.requiresRePreview).toBe(true);
      expect(blocked.unfavorableDeviationBps).toBe(51n);
      expect(blocked.auditSummary.decision).toBe("blocked_slippage_exceeded");
    }

    // Re-previewing with the fresh quote resets confirmation; once confirmed, signing succeeds
    guard = updatePreviewedQuote(guard, 994_900n);
    expect(guard.confirmed).toBe(false);
    guard = confirmSlippagePreview(guard);
    const retried = checkSlippageAtSigning(guard, 994_900n);
    expect(retried.allowed).toBe(true);
  });
});
