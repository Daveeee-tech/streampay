//! Anchor-agnostic fixtures for off-ramp reconciliation (issue #778).

import type { OfframpReconcileInput } from "./types.js";

export const CLEAN_OFFRAMP_FIXTURE: OfframpReconcileInput = {
  claims: [
    {
      streamId: "stream-clean-001",
      claimTxHash: "tx-claim-clean-001",
      claimer: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      asset: "USDC",
      decimals: 7,
      claimedAmount: "1000000000", // 100.0000000 USDC
      claimedAt: "2026-12-01T10:00:00.000Z",
      ledger: 500100,
    },
  ],
  offramps: [
    {
      offrampId: "offramp-clean-001",
      streamId: "stream-clean-001",
      claimTxHash: "tx-claim-clean-001",
      anchorDomain: "anchor-alpha.example",
      anchorTxId: "anc-tx-clean-001",
      asset: "USDC",
      decimals: 7,
      expectedAmount: "1000000000",
      statedFee: "10000000", // 1.0000000 USDC
      initiatedAt: "2026-12-01T10:01:00.000Z",
      memo: "sp-clean-001",
      memoType: "text",
    },
  ],
  payments: [
    {
      txHash: "tx-pay-clean-001",
      memo: "sp-clean-001",
      memoType: "text",
      from: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      to: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      asset: "USDC",
      decimals: 7,
      amount: "1000000000",
      paidAt: "2026-12-01T10:02:00.000Z",
      ledger: 500112,
    },
  ],
  anchorTxs: [
    {
      anchorDomain: "anchor-alpha.example",
      anchorTxId: "anc-tx-clean-001",
      status: "completed",
      statusHistory: [
        { status: "pending_user_transfer_start", at: "2026-12-01T10:01:05.000Z" },
        { status: "pending_anchor", at: "2026-12-01T10:02:15.000Z" },
        { status: "completed", at: "2026-12-01T10:15:00.000Z" },
      ],
      amountIn: "1000000000",
      amountOut: "990000000",
      fee: "10000000",
      asset: "USDC",
      decimals: 7,
      stellarTxId: "tx-pay-clean-001",
      memo: "sp-clean-001",
      fiatSettlementRef: "FIAT-SET-20261201-001",
      updatedAt: "2026-12-01T10:15:00.000Z",
    },
  ],
};

/**
 * Fixture containing exactly one instance of each of the 6 break types:
 * 1. claimed_but_never_initiated
 * 2. paid_but_anchor_unknown
 * 3. amount_mismatch
 * 4. refunded_but_not_recorded
 * 5. duplicate_payment
 * 6. stale_non_terminal
 */
export const ALL_BREAKS_OFFRAMP_FIXTURE: OfframpReconcileInput = {
  claims: [
    // 1. claimed_but_never_initiated
    {
      streamId: "stream-b1",
      claimTxHash: "tx-claim-b1",
      claimer: "GCLAIMER1",
      asset: "USDC",
      decimals: 7,
      claimedAmount: "500000000",
      claimedAt: "2026-12-01T08:00:00.000Z",
      ledger: 500001,
    },
    // 2..6 have matching claims
    {
      streamId: "stream-b2",
      claimTxHash: "tx-claim-b2",
      claimer: "GCLAIMER2",
      asset: "USDC",
      decimals: 7,
      claimedAmount: "500000000",
      claimedAt: "2026-12-01T08:00:00.000Z",
      ledger: 500002,
    },
    {
      streamId: "stream-b3",
      claimTxHash: "tx-claim-b3",
      claimer: "GCLAIMER3",
      asset: "EURC",
      decimals: 7,
      claimedAmount: "1000000000",
      claimedAt: "2026-12-01T08:00:00.000Z",
      ledger: 500003,
    },
    {
      streamId: "stream-b4",
      claimTxHash: "tx-claim-b4",
      claimer: "GCLAIMER4",
      asset: "USDC",
      decimals: 7,
      claimedAmount: "300000000",
      claimedAt: "2026-12-01T08:00:00.000Z",
      ledger: 500004,
    },
    {
      streamId: "stream-b5",
      claimTxHash: "tx-claim-b5",
      claimer: "GCLAIMER5",
      asset: "USDC",
      decimals: 7,
      claimedAmount: "400000000",
      claimedAt: "2026-12-01T08:00:00.000Z",
      ledger: 500005,
    },
    {
      streamId: "stream-b6",
      claimTxHash: "tx-claim-b6",
      claimer: "GCLAIMER6",
      asset: "XLM",
      decimals: 7,
      claimedAmount: "200000000",
      claimedAt: "2026-11-28T08:00:00.000Z",
      ledger: 499000,
    },
  ],
  offramps: [
    // 2. paid_but_anchor_unknown
    {
      offrampId: "offramp-b2",
      streamId: "stream-b2",
      claimTxHash: "tx-claim-b2",
      anchorDomain: "anchor-beta.example",
      anchorTxId: "anc-b2-unknown",
      asset: "USDC",
      decimals: 7,
      expectedAmount: "500000000",
      statedFee: "5000000",
      initiatedAt: "2026-12-01T08:05:00.000Z",
      memo: "memo-b2",
    },
    // 3. amount_mismatch (paid 100, anchor received 85, stated fee only 1)
    {
      offrampId: "offramp-b3",
      streamId: "stream-b3",
      claimTxHash: "tx-claim-b3",
      anchorDomain: "anchor-gamma.example",
      anchorTxId: "anc-b3-drift",
      asset: "EURC",
      decimals: 7,
      expectedAmount: "1000000000",
      statedFee: "10000000",
      initiatedAt: "2026-12-01T08:05:00.000Z",
      memo: "memo-b3",
    },
    // 4. refunded_but_not_recorded
    {
      offrampId: "offramp-b4",
      streamId: "stream-b4",
      claimTxHash: "tx-claim-b4",
      anchorDomain: "anchor-alpha.example",
      anchorTxId: "anc-b4-refund",
      asset: "USDC",
      decimals: 7,
      expectedAmount: "300000000",
      statedFee: "0",
      initiatedAt: "2026-12-01T08:05:00.000Z",
      memo: "memo-b4",
      refundedRecorded: false,
    },
    // 5. duplicate_payment
    {
      offrampId: "offramp-b5",
      streamId: "stream-b5",
      claimTxHash: "tx-claim-b5",
      anchorDomain: "anchor-beta.example",
      anchorTxId: "anc-b5-dup",
      asset: "USDC",
      decimals: 7,
      expectedAmount: "800000000", // matches 2x 400000000 so amount_mismatch doesn't also fire
      statedFee: "0",
      initiatedAt: "2026-12-01T08:05:00.000Z",
      memo: "memo-b5",
    },
    // 6. stale_non_terminal
    {
      offrampId: "offramp-b6",
      streamId: "stream-b6",
      claimTxHash: "tx-claim-b6",
      anchorDomain: "anchor-gamma.example",
      anchorTxId: "anc-b6-stale",
      asset: "XLM",
      decimals: 7,
      expectedAmount: "200000000",
      statedFee: "0",
      initiatedAt: "2026-11-28T08:05:00.000Z",
      memo: "memo-b6",
    },
  ],
  payments: [
    // 2. paid_but_anchor_unknown
    {
      txHash: "tx-pay-b2",
      memo: "memo-b2",
      from: "GCLAIMER2",
      to: "GANCHOR_BETA",
      asset: "USDC",
      decimals: 7,
      amount: "500000000",
      paidAt: "2026-12-01T08:06:00.000Z",
      ledger: 500010,
    },
    // 3. amount_mismatch
    {
      txHash: "tx-pay-b3",
      memo: "memo-b3",
      from: "GCLAIMER3",
      to: "GANCHOR_GAMMA",
      asset: "EURC",
      decimals: 7,
      amount: "1000000000",
      paidAt: "2026-12-01T08:06:00.000Z",
      ledger: 500011,
    },
    // 4. refunded_but_not_recorded
    {
      txHash: "tx-pay-b4",
      memo: "memo-b4",
      from: "GCLAIMER4",
      to: "GANCHOR_ALPHA",
      asset: "USDC",
      decimals: 7,
      amount: "300000000",
      paidAt: "2026-12-01T08:06:00.000Z",
      ledger: 500012,
    },
    // 5. duplicate_payment (2 payments for same anchor tx)
    {
      txHash: "tx-pay-b5-one",
      memo: "memo-b5",
      from: "GCLAIMER5",
      to: "GANCHOR_BETA",
      asset: "USDC",
      decimals: 7,
      amount: "400000000",
      paidAt: "2026-12-01T08:06:00.000Z",
      ledger: 500013,
    },
    {
      txHash: "tx-pay-b5-two",
      memo: "memo-b5",
      from: "GCLAIMER5",
      to: "GANCHOR_BETA",
      asset: "USDC",
      decimals: 7,
      amount: "400000000",
      paidAt: "2026-12-01T08:07:00.000Z",
      ledger: 500014,
    },
    // 6. stale_non_terminal
    {
      txHash: "tx-pay-b6",
      memo: "memo-b6",
      from: "GCLAIMER6",
      to: "GANCHOR_GAMMA",
      asset: "XLM",
      decimals: 7,
      amount: "200000000",
      paidAt: "2026-11-28T08:06:00.000Z",
      ledger: 499010,
    },
  ],
  anchorTxs: [
    // No anchor tx for b2 (paid_but_anchor_unknown)
    // b3: amount_mismatch
    {
      anchorDomain: "anchor-gamma.example",
      anchorTxId: "anc-b3-drift",
      status: "completed",
      statusHistory: [{ status: "completed", at: "2026-12-01T08:20:00.000Z" }],
      amountIn: "850000000",
      asset: "EURC",
      decimals: 7,
      stellarTxId: "tx-pay-b3",
      memo: "memo-b3",
      fiatSettlementRef: "FIAT-B3",
      updatedAt: "2026-12-01T08:20:00.000Z",
    },
    // b4: refunded_but_not_recorded
    {
      anchorDomain: "anchor-alpha.example",
      anchorTxId: "anc-b4-refund",
      status: "refunded",
      statusHistory: [
        { status: "pending_anchor", at: "2026-12-01T08:06:30.000Z" },
        { status: "refunded", at: "2026-12-01T08:30:00.000Z" },
      ],
      amountIn: "300000000",
      asset: "USDC",
      decimals: 7,
      stellarTxId: "tx-pay-b4",
      memo: "memo-b4",
      updatedAt: "2026-12-01T08:30:00.000Z",
    },
    // b5: duplicate_payment
    {
      anchorDomain: "anchor-beta.example",
      anchorTxId: "anc-b5-dup",
      status: "completed",
      statusHistory: [{ status: "completed", at: "2026-12-01T08:25:00.000Z" }],
      amountIn: "800000000",
      asset: "USDC",
      decimals: 7,
      memo: "memo-b5",
      fiatSettlementRef: "FIAT-B5",
      updatedAt: "2026-12-01T08:25:00.000Z",
    },
    // b6: stale_non_terminal (3 days old)
    {
      anchorDomain: "anchor-gamma.example",
      anchorTxId: "anc-b6-stale",
      status: "pending_external",
      statusHistory: [{ status: "pending_external", at: "2026-11-28T08:10:00.000Z" }],
      amountIn: "200000000",
      asset: "XLM",
      decimals: 7,
      stellarTxId: "tx-pay-b6",
      memo: "memo-b6",
      updatedAt: "2026-11-28T08:10:00.000Z",
    },
  ],
};
