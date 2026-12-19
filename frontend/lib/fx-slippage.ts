/**
 * FX Slippage Guards (#801) — client-side tolerance model, BigInt deviation math,
 * signing-time re-check, and on-chain min-received bound derivation.
 *
 * Design invariants:
 * - Integer/BigInt arithmetic only — never IEEE-754 floats.
 * - Default tolerance (50 bps = 0.50%) is explicit and editable, never hidden.
 * - Guards enforce user bounds client-side and encode on-chain operation bounds
 *   (`minReceived`) — they are NOT a price guarantee.
 * - Changing tolerance re-derives `minReceived` and requires user re-confirmation.
 * - Applies uniformly to `path_payment` and `sep38_quote` flows.
 * - Audit summary contains zero PII.
 */

export const BPS_DENOMINATOR = 10_000n;
export const DEFAULT_SLIPPAGE_TOLERANCE_BPS = 50n; // 0.50%
export const MAX_SLIPPAGE_TOLERANCE_BPS = 5_000n; // 50.00%

export type ConversionFlowType = "path_payment" | "sep38_quote";

export interface SlippageGuardInput {
  flowType: ConversionFlowType;
  sendAsset: string;
  receiveAsset: string;
  sendAmount: bigint;
  previewedReceiveAmount: bigint;
  toleranceBps?: bigint;
}

export interface SlippageGuardState {
  flowType: ConversionFlowType;
  sendAsset: string;
  receiveAsset: string;
  sendAmount: bigint;
  previewedReceiveAmount: bigint;
  toleranceBps: bigint;
  minReceived: bigint;
  confirmed: boolean;
}

export interface SignedSlippageBounds {
  flowType: ConversionFlowType;
  sendAsset: string;
  receiveAsset: string;
  sendAmount: string;
  minReceived: string;
  toleranceBps: string;
}

export interface SlippageAuditSummary {
  flowType: ConversionFlowType;
  sendAsset: string;
  receiveAsset: string;
  sendAmount: string;
  previewedReceiveAmount: string;
  executableReceiveAmount: string;
  toleranceBps: string;
  minReceived: string;
  unfavorableDeviationBps: string;
  decision: "allowed" | "blocked_slippage_exceeded" | "blocked_reconfirmation_required";
  checkedAt: string;
  disclaimer: string;
}

export type SigningCheckResult =
  | {
      allowed: true;
      minReceived: bigint;
      unfavorableDeviationBps: bigint;
      bounds: SignedSlippageBounds;
      auditSummary: SlippageAuditSummary;
    }
  | {
      allowed: false;
      reason: "slippage_exceeded" | "reconfirmation_required";
      requiresRePreview: boolean;
      message: string;
      minReceived: bigint;
      unfavorableDeviationBps: bigint;
      auditSummary: SlippageAuditSummary;
    };

export function validateToleranceBps(toleranceBps: bigint): void {
  if (toleranceBps < 0n || toleranceBps > MAX_SLIPPAGE_TOLERANCE_BPS) {
    throw new RangeError(
      `Slippage tolerance must be between 0 and ${MAX_SLIPPAGE_TOLERANCE_BPS} bps (got ${toleranceBps}).`
    );
  }
}

/**
 * Computes the on-chain minimum received bound using integer floor division:
 * `floor(previewedReceiveAmount * (10_000 - toleranceBps) / 10_000)`.
 */
export function computeMinReceived(
  previewedReceiveAmount: bigint,
  toleranceBps: bigint
): bigint {
  if (previewedReceiveAmount <= 0n) {
    throw new RangeError("previewedReceiveAmount must be greater than 0.");
  }
  validateToleranceBps(toleranceBps);
  return (previewedReceiveAmount * (BPS_DENOMINATOR - toleranceBps)) / BPS_DENOMINATOR;
}

/**
 * Computes unfavorable deviation in integer basis points (floored).
 * Returns 0n if the executable quote is equal to or better than previewed.
 */
export function computeUnfavorableDeviationBps(
  previewedReceiveAmount: bigint,
  executableReceiveAmount: bigint
): bigint {
  if (previewedReceiveAmount <= 0n) {
    throw new RangeError("previewedReceiveAmount must be greater than 0.");
  }
  if (executableReceiveAmount < 0n) {
    throw new RangeError("executableReceiveAmount cannot be negative.");
  }
  if (executableReceiveAmount >= previewedReceiveAmount) {
    return 0n;
  }
  const shortfall = previewedReceiveAmount - executableReceiveAmount;
  // Ceiling division when non-zero fractional bps? Wait: let's check exactness!
  // For exact boundary check we use cross-multiplication:
  // shortfall * 10_000n <= previewedReceiveAmount * toleranceBps.
  // For display/audit bps, floor(shortfall * 10_000n / previewedReceiveAmount) gives integer bps,
  // or if there is a remainder and we want to show > tolerance, we can round up if > 0 remainder.
  const numerator = shortfall * BPS_DENOMINATOR;
  const quotient = numerator / previewedReceiveAmount;
  const remainder = numerator % previewedReceiveAmount;
  return remainder > 0n ? quotient + 1n : quotient;
}

/**
 * Exact BigInt tolerance check using cross-multiplication (zero rounding ambiguity):
 * Passes iff `executableReceiveAmount >= previewedReceiveAmount` OR
 * `(previewedReceiveAmount - executableReceiveAmount) * 10_000n <= previewedReceiveAmount * toleranceBps`.
 *
 * Deviation exactly at `toleranceBps` passes; 1 bp beyond blocks.
 */
export function isWithinSlippageTolerance(
  previewedReceiveAmount: bigint,
  executableReceiveAmount: bigint,
  toleranceBps: bigint
): boolean {
  if (previewedReceiveAmount <= 0n) {
    throw new RangeError("previewedReceiveAmount must be greater than 0.");
  }
  if (executableReceiveAmount < 0n) {
    throw new RangeError("executableReceiveAmount cannot be negative.");
  }
  validateToleranceBps(toleranceBps);

  if (executableReceiveAmount >= previewedReceiveAmount) {
    return true;
  }
  const shortfall = previewedReceiveAmount - executableReceiveAmount;
  return shortfall * BPS_DENOMINATOR <= previewedReceiveAmount * toleranceBps;
}

/**
 * Creates a new slippage guard state from a previewed quote/path.
 * User must explicitly confirm (`confirmSlippagePreview`) before signing.
 */
export function createSlippageGuard(input: SlippageGuardInput): SlippageGuardState {
  if (input.sendAmount <= 0n) {
    throw new RangeError("sendAmount must be greater than 0.");
  }
  const toleranceBps = input.toleranceBps ?? DEFAULT_SLIPPAGE_TOLERANCE_BPS;
  const minReceived = computeMinReceived(input.previewedReceiveAmount, toleranceBps);
  return {
    flowType: input.flowType,
    sendAsset: input.sendAsset,
    receiveAsset: input.receiveAsset,
    sendAmount: input.sendAmount,
    previewedReceiveAmount: input.previewedReceiveAmount,
    toleranceBps,
    minReceived,
    confirmed: false,
  };
}

/**
 * Updates tolerance bps, re-derives `minReceived`, and clears confirmation so the
 * user must re-confirm the updated bound before signing.
 */
export function updateSlippageTolerance(
  state: SlippageGuardState,
  newToleranceBps: bigint
): SlippageGuardState {
  const minReceived = computeMinReceived(state.previewedReceiveAmount, newToleranceBps);
  return {
    ...state,
    toleranceBps: newToleranceBps,
    minReceived,
    confirmed: false,
  };
}

/**
 * Updates the previewed rate/amount after a re-preview prompt and clears confirmation.
 */
export function updatePreviewedQuote(
  state: SlippageGuardState,
  newPreviewedReceiveAmount: bigint
): SlippageGuardState {
  const minReceived = computeMinReceived(newPreviewedReceiveAmount, state.toleranceBps);
  return {
    ...state,
    previewedReceiveAmount: newPreviewedReceiveAmount,
    minReceived,
    confirmed: false,
  };
}

/** Marks the current preview + tolerance bounds as confirmed by the user. */
export function confirmSlippagePreview(state: SlippageGuardState): SlippageGuardState {
  return {
    ...state,
    confirmed: true,
  };
}

/** Builds the on-chain / SEP-38 operation bound payload encoding `minReceived`. */
export function buildSignedSlippageBounds(state: SlippageGuardState): SignedSlippageBounds {
  return {
    flowType: state.flowType,
    sendAsset: state.sendAsset,
    receiveAsset: state.receiveAsset,
    sendAmount: state.sendAmount.toString(),
    minReceived: state.minReceived.toString(),
    toleranceBps: state.toleranceBps.toString(),
  };
}

/**
 * Re-checks a fresh executable quote/path at signing time against the user's
 * confirmed preview and tolerance.
 */
export function checkSlippageAtSigning(
  state: SlippageGuardState,
  executableReceiveAmount: bigint,
  nowIso: string = new Date().toISOString()
): SigningCheckResult {
  const unfavorableDeviationBps = computeUnfavorableDeviationBps(
    state.previewedReceiveAmount,
    executableReceiveAmount
  );

  if (!state.confirmed) {
    const auditSummary: SlippageAuditSummary = {
      flowType: state.flowType,
      sendAsset: state.sendAsset,
      receiveAsset: state.receiveAsset,
      sendAmount: state.sendAmount.toString(),
      previewedReceiveAmount: state.previewedReceiveAmount.toString(),
      executableReceiveAmount: executableReceiveAmount.toString(),
      toleranceBps: state.toleranceBps.toString(),
      minReceived: state.minReceived.toString(),
      unfavorableDeviationBps: unfavorableDeviationBps.toString(),
      decision: "blocked_reconfirmation_required",
      checkedAt: nowIso,
      disclaimer: "Client-side tolerance + on-chain min-received bound; not a price guarantee.",
    };
    return {
      allowed: false,
      reason: "reconfirmation_required",
      requiresRePreview: false,
      message: "Tolerance or quote changed. Please re-confirm the derived min-received bound before signing.",
      minReceived: state.minReceived,
      unfavorableDeviationBps,
      auditSummary,
    };
  }

  const within = isWithinSlippageTolerance(
    state.previewedReceiveAmount,
    executableReceiveAmount,
    state.toleranceBps
  );

  if (!within) {
    const auditSummary: SlippageAuditSummary = {
      flowType: state.flowType,
      sendAsset: state.sendAsset,
      receiveAsset: state.receiveAsset,
      sendAmount: state.sendAmount.toString(),
      previewedReceiveAmount: state.previewedReceiveAmount.toString(),
      executableReceiveAmount: executableReceiveAmount.toString(),
      toleranceBps: state.toleranceBps.toString(),
      minReceived: state.minReceived.toString(),
      unfavorableDeviationBps: unfavorableDeviationBps.toString(),
      decision: "blocked_slippage_exceeded",
      checkedAt: nowIso,
      disclaimer: "Client-side tolerance + on-chain min-received bound; not a price guarantee.",
    };
    return {
      allowed: false,
      reason: "slippage_exceeded",
      requiresRePreview: true,
      message: `Rate deviated by ${unfavorableDeviationBps} bps, exceeding your ${state.toleranceBps} bps tolerance. Re-preview and re-confirm to proceed.`,
      minReceived: state.minReceived,
      unfavorableDeviationBps,
      auditSummary,
    };
  }

  const bounds = buildSignedSlippageBounds(state);
  const auditSummary: SlippageAuditSummary = {
    flowType: state.flowType,
    sendAsset: state.sendAsset,
    receiveAsset: state.receiveAsset,
    sendAmount: state.sendAmount.toString(),
    previewedReceiveAmount: state.previewedReceiveAmount.toString(),
    executableReceiveAmount: executableReceiveAmount.toString(),
    toleranceBps: state.toleranceBps.toString(),
    minReceived: state.minReceived.toString(),
    unfavorableDeviationBps: unfavorableDeviationBps.toString(),
    decision: "allowed",
    checkedAt: nowIso,
    disclaimer: "Client-side tolerance + on-chain min-received bound; not a price guarantee.",
  };

  return {
    allowed: true,
    minReceived: state.minReceived,
    unfavorableDeviationBps,
    bounds,
    auditSummary,
  };
}
