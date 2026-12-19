//! Anchor-agnostic off-ramp reconciliation engine (issue #778).
//!
//! Extends `reconciler/` by reusing `parseAmountToBaseUnits` and
//! `computeAmountDiff` from `../engine/diff.js` rather than duplicating
//! amount-comparison primitives. Joins stream claims, off-ramp tracking
//! records, Stellar payments, and SEP anchor status histories into auditable
//! records and classifies all 6 break rules idempotently.

import { createHash } from "node:crypto";
import { computeAmountDiff, parseAmountToBaseUnits } from "../engine/diff.js";
import {
  BREAK_DEFAULT_SEVERITY,
  BREAK_SEVERITY_RANK,
  TERMINAL_ANCHOR_STATUSES,
  type AmountRendering,
  type AnchorTransactionRecord,
  type BreakEvidence,
  type OfframpBreak,
  type OfframpBreakFilter,
  type OfframpBreakType,
  type OfframpReconcileInput,
  type OfframpReconcileOptions,
  type OfframpReconciliationRecord,
  type OfframpReconciliationResult,
  type StellarPaymentLeg,
  type StreamClaimLeg,
  type OfframpTrackingRecord,
  type TimelineEvent,
} from "./types.js";

const DEFAULT_STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

/** Exact BigInt conversion from smallest units to decimal string without floats. */
export function formatSmallestUnitsToDecimal(
  amount: string | bigint,
  decimals: number = 7
): string {
  const raw = typeof amount === "bigint" ? amount : BigInt(amount.trim() || "0");
  if (decimals <= 0) return raw.toString();

  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

export function renderAmount(
  smallestUnits: string | bigint,
  asset: string,
  decimals: number = 7
): AmountRendering {
  const normalized =
    typeof smallestUnits === "bigint"
      ? smallestUnits.toString()
      : parseAmountToBaseUnits(smallestUnits, decimals).toString();
  return {
    smallestUnits: normalized,
    decimal: formatSmallestUnitsToDecimal(normalized, decimals),
    asset,
    decimals,
  };
}

function toEpochMs(isoOrMs: string | number | undefined, fallbackMs: number): number {
  if (isoOrMs === undefined) return fallbackMs;
  if (typeof isoOrMs === "number") return isoOrMs;
  const parsed = Date.parse(isoOrMs);
  return Number.isNaN(parsed) ? fallbackMs : parsed;
}

function deterministicBreakId(type: OfframpBreakType, evidence: BreakEvidence[]): string {
  const keys = evidence
    .map((e) => `${e.leg}:${e.id}`)
    .sort()
    .join("|");
  return createHash("sha256").update(`${type}|${keys}`).digest("hex").slice(0, 24);
}

function deterministicRecordId(parts: Array<string | null | undefined>): string {
  const raw = parts.map((p) => p ?? "").join("|");
  return createHash("sha256").update(raw).digest("hex").slice(0, 24);
}

function anchorKey(anchorDomain: string, anchorTxId: string): string {
  return `${anchorDomain.toLowerCase()}::${anchorTxId}`;
}

function makeBreak(params: {
  type: OfframpBreakType;
  streamId?: string;
  offrampId?: string;
  anchorDomain?: string;
  anchorTxId?: string;
  asset?: string;
  detectedAt: string;
  ageMs: number;
  message: string;
  evidence: BreakEvidence[];
}): OfframpBreak {
  const severity = BREAK_DEFAULT_SEVERITY[params.type];
  return {
    breakId: deterministicBreakId(params.type, params.evidence),
    type: params.type,
    severity,
    severityRank: BREAK_SEVERITY_RANK[severity],
    streamId: params.streamId,
    offrampId: params.offrampId,
    anchorDomain: params.anchorDomain,
    anchorTxId: params.anchorTxId,
    asset: params.asset,
    detectedAt: params.detectedAt,
    ageMs: Math.max(0, params.ageMs),
    message: params.message,
    evidence: params.evidence,
  };
}

function buildTimeline(
  claim: StreamClaimLeg | undefined,
  offramp: OfframpTrackingRecord | undefined,
  payments: StellarPaymentLeg[],
  anchorTx: AnchorTransactionRecord | undefined
): TimelineEvent[] {
  const events: TimelineEvent[] = [];

  if (claim) {
    events.push({
      at: claim.claimedAt,
      leg: "stream_claim",
      label: `Stream ${claim.streamId} claimed ${formatSmallestUnitsToDecimal(claim.claimedAmount, claim.decimals)} ${claim.asset}`,
      txOrRefId: claim.claimTxHash,
      details: { ledger: claim.ledger, claimer: claim.claimer },
    });
  }

  if (offramp) {
    events.push({
      at: offramp.initiatedAt,
      leg: "offramp_tracking",
      label: `Off-ramp initiated with ${offramp.anchorDomain} (${offramp.anchorTxId})`,
      txOrRefId: offramp.offrampId,
      details: {
        expectedAmount: offramp.expectedAmount,
        statedFee: offramp.statedFee,
        memo: offramp.memo,
      },
    });
  }

  for (const p of payments) {
    events.push({
      at: p.paidAt,
      leg: "stellar_payment",
      label: p.isRefund
        ? `Stellar refund received (${formatSmallestUnitsToDecimal(p.amount, p.decimals)} ${p.asset})`
        : `Stellar payment sent to anchor (${formatSmallestUnitsToDecimal(p.amount, p.decimals)} ${p.asset})`,
      txOrRefId: p.txHash,
      details: { ledger: p.ledger, memo: p.memo, isRefund: Boolean(p.isRefund) },
    });
  }

  if (anchorTx) {
    for (const h of anchorTx.statusHistory) {
      events.push({
        at: h.at,
        leg: "anchor_status",
        label: `Anchor status: ${h.status}${h.message ? ` (${h.message})` : ""}`,
        txOrRefId: anchorTx.anchorTxId,
        details: {
          anchorDomain: anchorTx.anchorDomain,
          fiatSettlementRef: anchorTx.fiatSettlementRef,
        },
      });
    }
  }

  return events.sort((a, b) => {
    const dt = Date.parse(a.at) - Date.parse(b.at);
    if (dt !== 0) return dt;
    return a.txOrRefId.localeCompare(b.txOrRefId);
  });
}

/**
 * Reconciles stream claims, off-ramp tracking records, Stellar payments, and
 * generic SEP anchor transaction records into auditable records and typed breaks.
 */
export function reconcileOfframp(
  input: OfframpReconcileInput,
  options: OfframpReconcileOptions = {}
): OfframpReconciliationResult {
  const nowMs = toEpochMs(options.now, Date.now());
  const detectedAt = new Date(nowMs).toISOString();
  const staleThresholdMs = options.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  const claimGraceMs = options.claimInitiationGraceMs ?? 0;
  const tolerance = options.amountToleranceSmallestUnits ?? 0n;

  // Index inputs deterministically
  const claims = [...input.claims].sort((a, b) => a.claimTxHash.localeCompare(b.claimTxHash));
  const offramps = [...input.offramps].sort((a, b) => a.offrampId.localeCompare(b.offrampId));
  const payments = [...input.payments].sort((a, b) => a.txHash.localeCompare(b.txHash));
  const anchorTxs = [...input.anchorTxs].sort((a, b) =>
    anchorKey(a.anchorDomain, a.anchorTxId).localeCompare(anchorKey(b.anchorDomain, b.anchorTxId))
  );

  const offrampByClaimTx = new Map<string, OfframpTrackingRecord>();
  const offrampByStreamId = new Map<string, OfframpTrackingRecord>();
  const offrampByMemo = new Map<string, OfframpTrackingRecord>();
  const offrampByAnchorKey = new Map<string, OfframpTrackingRecord>();

  for (const o of offramps) {
    if (o.claimTxHash) offrampByClaimTx.set(o.claimTxHash, o);
    if (!offrampByStreamId.has(o.streamId)) offrampByStreamId.set(o.streamId, o);
    if (o.memo) offrampByMemo.set(o.memo, o);
    offrampByAnchorKey.set(anchorKey(o.anchorDomain, o.anchorTxId), o);
  }

  const anchorByKey = new Map<string, AnchorTransactionRecord>();
  const anchorByStellarTx = new Map<string, AnchorTransactionRecord>();
  const anchorByMemo = new Map<string, AnchorTransactionRecord>();
  for (const a of anchorTxs) {
    anchorByKey.set(anchorKey(a.anchorDomain, a.anchorTxId), a);
    if (a.stellarTxId) anchorByStellarTx.set(a.stellarTxId, a);
    if (a.memo) anchorByMemo.set(a.memo, a);
  }

  const claimByTx = new Map<string, StreamClaimLeg>();
  const claimByStream = new Map<string, StreamClaimLeg>();
  for (const c of claims) {
    claimByTx.set(c.claimTxHash, c);
    if (!claimByStream.has(c.streamId)) claimByStream.set(c.streamId, c);
  }

  // Map payments to offramp/anchor
  const outboundPaymentsByOfframp = new Map<string, StellarPaymentLeg[]>();
  const refundPaymentsByOfframp = new Map<string, StellarPaymentLeg[]>();
  const matchedPaymentTxs = new Set<string>();

  for (const p of payments) {
    const anchorMatch =
      anchorByStellarTx.get(p.txHash) ?? (p.memo ? anchorByMemo.get(p.memo) : undefined);
    const offramp =
      (p.memo ? offrampByMemo.get(p.memo) : undefined) ??
      (anchorMatch
        ? offrampByAnchorKey.get(anchorKey(anchorMatch.anchorDomain, anchorMatch.anchorTxId))
        : undefined);

    if (offramp) {
      matchedPaymentTxs.add(p.txHash);
      const targetMap = p.isRefund ? refundPaymentsByOfframp : outboundPaymentsByOfframp;
      const list = targetMap.get(offramp.offrampId) ?? [];
      list.push(p);
      targetMap.set(offramp.offrampId, list);
    }
  }

  const breakMap = new Map<string, OfframpBreak>();
  for (const existing of options.existingBreaks ?? []) {
    breakMap.set(existing.breakId, existing);
  }

  const addBreak = (b: OfframpBreak): string => {
    if (!breakMap.has(b.breakId)) {
      breakMap.set(b.breakId, b);
    }
    return b.breakId;
  };

  const records: OfframpReconciliationRecord[] = [];
  const handledClaimTxs = new Set<string>();

  // 1. Evaluate every tracked off-ramp record (joining claim + payment + anchor)
  for (const offramp of offramps) {
    const claim =
      (offramp.claimTxHash ? claimByTx.get(offramp.claimTxHash) : undefined) ??
      claimByStream.get(offramp.streamId);
    if (claim) handledClaimTxs.add(claim.claimTxHash);

    const anchorTx = anchorByKey.get(anchorKey(offramp.anchorDomain, offramp.anchorTxId));
    const outboundPayments = outboundPaymentsByOfframp.get(offramp.offrampId) ?? [];
    const refundPayments = refundPaymentsByOfframp.get(offramp.offrampId) ?? [];
    const allPayments = [...outboundPayments, ...refundPayments];
    const recordBreakIds: string[] = [];

    // Rule: duplicate_payment (>1 outbound Stellar payment for one anchor tx)
    if (outboundPayments.length > 1) {
      const id = addBreak(
        makeBreak({
          type: "duplicate_payment",
          streamId: offramp.streamId,
          offrampId: offramp.offrampId,
          anchorDomain: offramp.anchorDomain,
          anchorTxId: offramp.anchorTxId,
          asset: offramp.asset,
          detectedAt,
          ageMs: nowMs - toEpochMs(outboundPayments[0].paidAt, nowMs),
          message: `Detected ${outboundPayments.length} Stellar payments for anchor transaction ${offramp.anchorTxId}`,
          evidence: outboundPayments.map((p) => ({
            leg: "stellar_payment",
            id: p.txHash,
            summary: `Payment ${p.txHash} of ${formatSmallestUnitsToDecimal(p.amount, p.decimals)} ${p.asset}`,
            data: { txHash: p.txHash, amount: p.amount, paidAt: p.paidAt, memo: p.memo },
          })),
        })
      );
      recordBreakIds.push(id);
    }

    // Rule: paid_but_anchor_unknown (outbound payment exists, anchor has no record)
    if (outboundPayments.length > 0 && !anchorTx) {
      const primaryPayment = outboundPayments[0];
      const id = addBreak(
        makeBreak({
          type: "paid_but_anchor_unknown",
          streamId: offramp.streamId,
          offrampId: offramp.offrampId,
          anchorDomain: offramp.anchorDomain,
          anchorTxId: offramp.anchorTxId,
          asset: offramp.asset,
          detectedAt,
          ageMs: nowMs - toEpochMs(primaryPayment.paidAt, nowMs),
          message: `Stellar payment ${primaryPayment.txHash} sent, but anchor ${offramp.anchorDomain} reports no transaction ${offramp.anchorTxId}`,
          evidence: [
            {
              leg: "stellar_payment",
              id: primaryPayment.txHash,
              summary: `Payment ${primaryPayment.txHash} of ${primaryPayment.amount}`,
              data: { txHash: primaryPayment.txHash, amount: primaryPayment.amount, memo: primaryPayment.memo },
            },
            {
              leg: "offramp_tracking",
              id: offramp.offrampId,
              summary: `Off-ramp ${offramp.offrampId} targeting ${offramp.anchorDomain}/${offramp.anchorTxId}`,
              data: { anchorDomain: offramp.anchorDomain, anchorTxId: offramp.anchorTxId },
            },
          ],
        })
      );
      recordBreakIds.push(id);
    }

    // Rule: amount_mismatch beyond stated fees
    if (outboundPayments.length > 0 && anchorTx) {
      const totalPaid = outboundPayments.reduce(
        (acc, p) => acc + parseAmountToBaseUnits(p.amount, p.decimals),
        0n
      );
      const anchorInBase = parseAmountToBaseUnits(anchorTx.amountIn, anchorTx.decimals);
      const statedFeeBase = parseAmountToBaseUnits(offramp.statedFee, offramp.decimals);
      const expectedBase = parseAmountToBaseUnits(offramp.expectedAmount, offramp.decimals);

      const diffVsAnchor = computeAmountDiff(
        totalPaid.toString(),
        anchorInBase.toString(),
        offramp.decimals
      );
      const diffVsExpected = computeAmountDiff(
        totalPaid.toString(),
        expectedBase.toString(),
        offramp.decimals
      );

      if (diffVsAnchor > statedFeeBase + tolerance || diffVsExpected > statedFeeBase + tolerance) {
        const primaryPayment = outboundPayments[0];
        const id = addBreak(
          makeBreak({
            type: "amount_mismatch",
            streamId: offramp.streamId,
            offrampId: offramp.offrampId,
            anchorDomain: offramp.anchorDomain,
            anchorTxId: offramp.anchorTxId,
            asset: offramp.asset,
            detectedAt,
            ageMs: nowMs - toEpochMs(anchorTx.updatedAt, nowMs),
            message: `Amount mismatch beyond stated fee (${offramp.statedFee}): paid=${totalPaid.toString()}, anchorIn=${anchorInBase.toString()}, expected=${expectedBase.toString()}`,
            evidence: [
              {
                leg: "stellar_payment",
                id: primaryPayment.txHash,
                summary: `Paid ${formatSmallestUnitsToDecimal(totalPaid, offramp.decimals)} ${offramp.asset}`,
                data: {
                  txHash: primaryPayment.txHash,
                  paidSmallestUnits: totalPaid.toString(),
                  expectedSmallestUnits: expectedBase.toString(),
                  statedFeeSmallestUnits: statedFeeBase.toString(),
                },
              },
              {
                leg: "anchor_status",
                id: anchorTx.anchorTxId,
                summary: `Anchor reported amountIn=${formatSmallestUnitsToDecimal(anchorInBase, anchorTx.decimals)} ${anchorTx.asset}`,
                data: {
                  anchorDomain: anchorTx.anchorDomain,
                  anchorTxId: anchorTx.anchorTxId,
                  anchorAmountInSmallestUnits: anchorInBase.toString(),
                  anchorFee: anchorTx.fee ?? "0",
                },
              },
            ],
          })
        );
        recordBreakIds.push(id);
      }
    }

    // Rule: refunded_but_not_recorded
    const anchorRefunded = anchorTx?.status === "refunded";
    const hasRefundPayment = refundPayments.length > 0;
    if ((anchorRefunded || hasRefundPayment) && !offramp.refundedRecorded) {
      const evidence: BreakEvidence[] = [
        {
          leg: "offramp_tracking",
          id: offramp.offrampId,
          summary: `Off-ramp ${offramp.offrampId} has refundedRecorded=${Boolean(offramp.refundedRecorded)}`,
          data: { offrampId: offramp.offrampId, refundedRecorded: Boolean(offramp.refundedRecorded) },
        },
      ];
      if (anchorTx) {
        evidence.push({
          leg: "anchor_status",
          id: anchorTx.anchorTxId,
          summary: `Anchor status is ${anchorTx.status}`,
          data: { anchorDomain: anchorTx.anchorDomain, status: anchorTx.status },
        });
      }
      if (refundPayments[0]) {
        evidence.push({
          leg: "stellar_payment",
          id: refundPayments[0].txHash,
          summary: `Refund Stellar payment ${refundPayments[0].txHash}`,
          data: { txHash: refundPayments[0].txHash, amount: refundPayments[0].amount },
        });
      }

      const id = addBreak(
        makeBreak({
          type: "refunded_but_not_recorded",
          streamId: offramp.streamId,
          offrampId: offramp.offrampId,
          anchorDomain: offramp.anchorDomain,
          anchorTxId: offramp.anchorTxId,
          asset: offramp.asset,
          detectedAt,
          ageMs: nowMs - toEpochMs(anchorTx?.updatedAt ?? refundPayments[0]?.paidAt, nowMs),
          message: `Refund occurred for ${offramp.anchorTxId} but was not recorded on off-ramp ${offramp.offrampId}`,
          evidence,
        })
      );
      recordBreakIds.push(id);
    }

    // Rule: stale_non_terminal
    if (anchorTx && !TERMINAL_ANCHOR_STATUSES.has(anchorTx.status)) {
      const ageMs = nowMs - toEpochMs(anchorTx.updatedAt, nowMs);
      if (ageMs > staleThresholdMs) {
        const id = addBreak(
          makeBreak({
            type: "stale_non_terminal",
            streamId: offramp.streamId,
            offrampId: offramp.offrampId,
            anchorDomain: offramp.anchorDomain,
            anchorTxId: offramp.anchorTxId,
            asset: offramp.asset,
            detectedAt,
            ageMs,
            message: `Anchor transaction ${anchorTx.anchorTxId} stuck in non-terminal status "${anchorTx.status}" for ${Math.round(ageMs / 3600000)}h`,
            evidence: [
              {
                leg: "anchor_status",
                id: anchorTx.anchorTxId,
                summary: `Status ${anchorTx.status} last updated at ${anchorTx.updatedAt}`,
                data: {
                  anchorDomain: anchorTx.anchorDomain,
                  status: anchorTx.status,
                  updatedAt: anchorTx.updatedAt,
                },
              },
            ],
          })
        );
        recordBreakIds.push(id);
      }
    }

    const totalPaidSmallest = outboundPayments.reduce(
      (acc, p) => acc + parseAmountToBaseUnits(p.amount, p.decimals),
      0n
    );

    records.push({
      reconciliationId: deterministicRecordId([
        offramp.streamId,
        offramp.offrampId,
        offramp.anchorDomain,
        offramp.anchorTxId,
      ]),
      streamId: offramp.streamId,
      claimTxHash: claim?.claimTxHash ?? offramp.claimTxHash ?? null,
      offrampId: offramp.offrampId,
      anchorDomain: offramp.anchorDomain,
      anchorTxId: offramp.anchorTxId,
      paymentTxHashes: allPayments.map((p) => p.txHash),
      asset: offramp.asset,
      decimals: offramp.decimals,
      claimedAmount: claim ? renderAmount(claim.claimedAmount, claim.asset, claim.decimals) : null,
      paidAmount:
        outboundPayments.length > 0
          ? renderAmount(totalPaidSmallest, offramp.asset, offramp.decimals)
          : null,
      statedFee: renderAmount(offramp.statedFee, offramp.asset, offramp.decimals),
      anchorAmountIn: anchorTx
        ? renderAmount(anchorTx.amountIn, anchorTx.asset, anchorTx.decimals)
        : null,
      anchorStatus: anchorTx?.status ?? null,
      anchorStatusHistory: anchorTx?.statusHistory ?? [],
      fiatSettlementRef: anchorTx?.fiatSettlementRef ?? null,
      timeline: buildTimeline(claim, offramp, allPayments, anchorTx),
      breakIds: [...new Set(recordBreakIds)].sort(),
      status: recordBreakIds.length === 0 ? "reconciled" : "broken",
    });
  }

  // 2. Evaluate claims that never initiated an off-ramp
  for (const claim of claims) {
    if (handledClaimTxs.has(claim.claimTxHash)) continue;
    if (offrampByClaimTx.has(claim.claimTxHash) || offrampByStreamId.has(claim.streamId)) continue;

    const ageMs = nowMs - toEpochMs(claim.claimedAt, nowMs);
    if (ageMs < claimGraceMs) continue;

    const breakId = addBreak(
      makeBreak({
        type: "claimed_but_never_initiated",
        streamId: claim.streamId,
        asset: claim.asset,
        detectedAt,
        ageMs,
        message: `Stream ${claim.streamId} claimed (${claim.claimTxHash}) but no off-ramp was initiated`,
        evidence: [
          {
            leg: "stream_claim",
            id: claim.claimTxHash,
            summary: `Claimed ${formatSmallestUnitsToDecimal(claim.claimedAmount, claim.decimals)} ${claim.asset}`,
            data: {
              streamId: claim.streamId,
              claimTxHash: claim.claimTxHash,
              claimedAmount: claim.claimedAmount,
              claimedAt: claim.claimedAt,
            },
          },
        ],
      })
    );

    records.push({
      reconciliationId: deterministicRecordId([claim.streamId, claim.claimTxHash, "uninitiated"]),
      streamId: claim.streamId,
      claimTxHash: claim.claimTxHash,
      offrampId: null,
      anchorDomain: null,
      anchorTxId: null,
      paymentTxHashes: [],
      asset: claim.asset,
      decimals: claim.decimals,
      claimedAmount: renderAmount(claim.claimedAmount, claim.asset, claim.decimals),
      paidAmount: null,
      statedFee: null,
      anchorAmountIn: null,
      anchorStatus: null,
      anchorStatusHistory: [],
      fiatSettlementRef: null,
      timeline: buildTimeline(claim, undefined, [], undefined),
      breakIds: [breakId],
      status: "broken",
    });
  }

  // 3. Evaluate orphan Stellar payments not matched to any off-ramp
  for (const p of payments) {
    if (matchedPaymentTxs.has(p.txHash)) continue;
    const anchorMatch =
      anchorByStellarTx.get(p.txHash) ?? (p.memo ? anchorByMemo.get(p.memo) : undefined);
    if (anchorMatch) continue;

    const ageMs = nowMs - toEpochMs(p.paidAt, nowMs);
    const breakId = addBreak(
      makeBreak({
        type: "paid_but_anchor_unknown",
        asset: p.asset,
        detectedAt,
        ageMs,
        message: `Stellar payment ${p.txHash} (memo=${p.memo ?? "none"}) has no matching off-ramp or anchor transaction`,
        evidence: [
          {
            leg: "stellar_payment",
            id: p.txHash,
            summary: `Orphan payment ${p.txHash} of ${formatSmallestUnitsToDecimal(p.amount, p.decimals)} ${p.asset}`,
            data: { txHash: p.txHash, amount: p.amount, memo: p.memo, to: p.to },
          },
        ],
      })
    );

    records.push({
      reconciliationId: deterministicRecordId(["orphan-payment", p.txHash]),
      streamId: "unknown",
      claimTxHash: null,
      offrampId: null,
      anchorDomain: null,
      anchorTxId: null,
      paymentTxHashes: [p.txHash],
      asset: p.asset,
      decimals: p.decimals,
      claimedAmount: null,
      paidAmount: renderAmount(p.amount, p.asset, p.decimals),
      statedFee: null,
      anchorAmountIn: null,
      anchorStatus: null,
      anchorStatusHistory: [],
      fiatSettlementRef: null,
      timeline: buildTimeline(undefined, undefined, [p], undefined),
      breakIds: [breakId],
      status: "broken",
    });
  }

  // Deterministic ordering
  records.sort((a, b) => a.reconciliationId.localeCompare(b.reconciliationId));
  const breaks = [...breakMap.values()].sort((a, b) => {
    if (a.severityRank !== b.severityRank) return a.severityRank - b.severityRank;
    return a.breakId.localeCompare(b.breakId);
  });

  const breaksByType: Record<OfframpBreakType, number> = {
    claimed_but_never_initiated: 0,
    paid_but_anchor_unknown: 0,
    amount_mismatch: 0,
    refunded_but_not_recorded: 0,
    duplicate_payment: 0,
    stale_non_terminal: 0,
  };
  for (const b of breaks) {
    breaksByType[b.type] += 1;
  }

  const brokenCount = records.filter((r) => r.status === "broken").length;

  return {
    records,
    breaks,
    summary: {
      totalRecords: records.length,
      reconciledCount: records.length - brokenCount,
      brokenCount,
      totalBreaks: breaks.length,
      breaksByType,
    },
  };
}

/** Operator view filter for breaks list. */
export function filterBreaks(breaks: OfframpBreak[], filter: OfframpBreakFilter): OfframpBreak[] {
  return breaks.filter((b) => {
    if (filter.anchor && b.anchorDomain?.toLowerCase() !== filter.anchor.toLowerCase()) {
      return false;
    }
    if (filter.asset && b.asset?.toUpperCase() !== filter.asset.toUpperCase()) {
      return false;
    }
    if (filter.type && b.type !== filter.type) {
      return false;
    }
    if (filter.severity && b.severity !== filter.severity) {
      return false;
    }
    if (filter.minAgeMs !== undefined && b.ageMs < filter.minAgeMs) {
      return false;
    }
    if (filter.maxAgeMs !== undefined && b.ageMs > filter.maxAgeMs) {
      return false;
    }
    return true;
  });
}
