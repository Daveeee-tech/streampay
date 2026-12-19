//! Types for anchor-agnostic off-ramp reconciliation and audit trail (issue #778).
//!
//! StreamPay never holds fiat, never collects or stores KYC/bank details, and
//! never custodies funds in this flow. All amounts are stored as exact
//! smallest-unit integer strings alongside deterministic decimal renderings.

export type OfframpBreakType =
  | "claimed_but_never_initiated"
  | "paid_but_anchor_unknown"
  | "amount_mismatch"
  | "refunded_but_not_recorded"
  | "duplicate_payment"
  | "stale_non_terminal";

export type OfframpBreakSeverity = "critical" | "high" | "medium" | "low";

export const BREAK_SEVERITY_RANK: Record<OfframpBreakSeverity, number> = {
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
};

export const BREAK_DEFAULT_SEVERITY: Record<OfframpBreakType, OfframpBreakSeverity> = {
  paid_but_anchor_unknown: "critical",
  duplicate_payment: "critical",
  claimed_but_never_initiated: "high",
  amount_mismatch: "high",
  refunded_but_not_recorded: "high",
  stale_non_terminal: "medium",
};

export type AnchorTransactionStatus =
  | "incomplete"
  | "pending_user_transfer_start"
  | "pending_anchor"
  | "pending_external"
  | "completed"
  | "refunded"
  | "error"
  | "expired";

export const TERMINAL_ANCHOR_STATUSES: ReadonlySet<AnchorTransactionStatus> = new Set([
  "completed",
  "refunded",
  "error",
  "expired",
]);

/** Leg 1: On-chain stream claim event sourced from indexer store/analytics. */
export interface StreamClaimLeg {
  streamId: string;
  claimTxHash: string;
  claimer: string;
  asset: string;
  decimals: number;
  /** Exact amount claimed in smallest units (integer string). */
  claimedAmount: string;
  claimedAt: string;
  ledger: number;
}

/** Leg 2: Off-ramp tracking record created when user initiates an anchor flow. */
export interface OfframpTrackingRecord {
  offrampId: string;
  streamId: string;
  claimTxHash?: string;
  anchorDomain: string;
  anchorTxId: string;
  asset: string;
  decimals: number;
  /** Expected payout amount in smallest units. */
  expectedAmount: string;
  /** Stated anchor + network fee in smallest units. */
  statedFee: string;
  initiatedAt: string;
  memo?: string;
  memoType?: "text" | "id" | "hash";
  refundedRecorded?: boolean;
  refundTxHash?: string;
}

/** Leg 3: Stellar payment to (or refund from) the anchor's Stellar account. */
export interface StellarPaymentLeg {
  txHash: string;
  memo?: string;
  memoType?: "text" | "id" | "hash";
  from: string;
  to: string;
  asset: string;
  decimals: number;
  /** Exact amount transferred in smallest units. */
  amount: string;
  paidAt: string;
  ledger: number;
  isRefund?: boolean;
}

export interface AnchorStatusHistoryEntry {
  status: AnchorTransactionStatus;
  at: string;
  message?: string;
}

/** Leg 4: Generic SEP-6/SEP-24 anchor transaction status & settlement reference. */
export interface AnchorTransactionRecord {
  anchorDomain: string;
  anchorTxId: string;
  status: AnchorTransactionStatus;
  statusHistory: AnchorStatusHistoryEntry[];
  /** Gross amount received by anchor in smallest units (or decimal if reported). */
  amountIn: string;
  /** Net amount settled by anchor in smallest units (optional). */
  amountOut?: string;
  /** Anchor-reported fee in smallest units. */
  fee?: string;
  asset: string;
  decimals: number;
  stellarTxId?: string;
  memo?: string;
  /** Opaque non-PII fiat settlement reference id when reported by anchor. */
  fiatSettlementRef?: string;
  updatedAt: string;
}

export type OfframpLegName = "stream_claim" | "offramp_tracking" | "stellar_payment" | "anchor_status";

export interface BreakEvidence {
  leg: OfframpLegName;
  id: string;
  summary: string;
  data: Record<string, unknown>;
}

export interface OfframpBreak {
  /** Deterministic SHA-256 prefix over (type, sorted evidence ids) for idempotency. */
  breakId: string;
  type: OfframpBreakType;
  severity: OfframpBreakSeverity;
  severityRank: number;
  streamId?: string;
  offrampId?: string;
  anchorDomain?: string;
  anchorTxId?: string;
  asset?: string;
  detectedAt: string;
  ageMs: number;
  message: string;
  evidence: BreakEvidence[];
}

export interface TimelineEvent {
  at: string;
  leg: OfframpLegName;
  label: string;
  txOrRefId: string;
  details?: Record<string, unknown>;
}

export interface AmountRendering {
  smallestUnits: string;
  decimal: string;
  asset: string;
  decimals: number;
}

export interface OfframpReconciliationRecord {
  reconciliationId: string;
  streamId: string;
  claimTxHash: string | null;
  offrampId: string | null;
  anchorDomain: string | null;
  anchorTxId: string | null;
  paymentTxHashes: string[];
  asset: string;
  decimals: number;
  claimedAmount: AmountRendering | null;
  paidAmount: AmountRendering | null;
  statedFee: AmountRendering | null;
  anchorAmountIn: AmountRendering | null;
  anchorStatus: AnchorTransactionStatus | null;
  anchorStatusHistory: AnchorStatusHistoryEntry[];
  fiatSettlementRef: string | null;
  timeline: TimelineEvent[];
  breakIds: string[];
  status: "reconciled" | "broken";
}

export interface OfframpReconcileInput {
  claims: StreamClaimLeg[];
  offramps: OfframpTrackingRecord[];
  payments: StellarPaymentLeg[];
  anchorTxs: AnchorTransactionRecord[];
}

export interface OfframpReconcileOptions {
  /** Reference clock in ISO or epoch ms for deterministic age/staleness checks. */
  now?: string | number;
  /** Threshold in ms before a non-terminal anchor transaction is flagged stale. Default: 24h. */
  staleThresholdMs?: number;
  /** Grace window in ms after claim before flagging claimed_but_never_initiated. Default: 0. */
  claimInitiationGraceMs?: number;
  /** Allowed rounding/fee tolerance in smallest units. Default: 0n. */
  amountToleranceSmallestUnits?: bigint;
  /** Existing breaks from prior runs to preserve idempotency without duplicating. */
  existingBreaks?: OfframpBreak[];
}

export interface OfframpReconciliationResult {
  records: OfframpReconciliationRecord[];
  breaks: OfframpBreak[];
  summary: {
    totalRecords: number;
    reconciledCount: number;
    brokenCount: number;
    totalBreaks: number;
    breaksByType: Record<OfframpBreakType, number>;
  };
}

export interface OfframpBreakFilter {
  anchor?: string;
  asset?: string;
  minAgeMs?: number;
  maxAgeMs?: number;
  type?: OfframpBreakType;
  severity?: OfframpBreakSeverity;
}

/**
 * Forbidden KYC, banking, and personal-identity field names.
 * StreamPay never collects, stores, or exports any of these fields.
 */
export const FORBIDDEN_PII_FIELDS: ReadonlySet<string> = new Set([
  "kyc",
  "kyc_status",
  "kyc_level",
  "bank_account",
  "bank_name",
  "iban",
  "bic",
  "swift",
  "routing_number",
  "account_number",
  "sort_code",
  "ssn",
  "tax_id",
  "passport",
  "national_id",
  "email",
  "phone",
  "phone_number",
  "full_name",
  "first_name",
  "last_name",
  "home_address",
  "street_address",
  "dob",
  "date_of_birth",
]);
