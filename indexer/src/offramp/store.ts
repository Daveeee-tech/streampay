import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

export type OfframpBreakType =
  | "claimed_but_never_initiated"
  | "paid_but_anchor_unknown"
  | "amount_mismatch"
  | "refunded_but_not_recorded"
  | "duplicate_payment"
  | "stale_non_terminal";

export type OfframpBreakSeverity = "critical" | "high" | "medium" | "low";

const SEVERITY_RANK: Record<OfframpBreakSeverity, number> = {
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
};

const DEFAULT_SEVERITY: Record<OfframpBreakType, OfframpBreakSeverity> = {
  paid_but_anchor_unknown: "critical",
  duplicate_payment: "critical",
  claimed_but_never_initiated: "high",
  amount_mismatch: "high",
  refunded_but_not_recorded: "high",
  stale_non_terminal: "medium",
};

const TERMINAL_ANCHOR_STATUSES = new Set(["completed", "refunded", "error", "expired"]);

const FORBIDDEN_PII_KEYS = new Set([
  "kyc",
  "kyc_status",
  "bank_account",
  "iban",
  "bic",
  "swift",
  "routing_number",
  "account_number",
  "ssn",
  "tax_id",
  "passport",
  "email",
  "phone",
  "full_name",
  "home_address",
  "dob",
]);

export interface OfframpRecordInput {
  offrampId: string;
  streamId: string;
  claimTxHash?: string;
  anchorDomain: string;
  anchorTxId: string;
  asset: string;
  decimals?: number;
  expectedAmount: string;
  statedFee?: string;
  memo?: string;
  initiatedAt: string;
  refundedRecorded?: boolean;
}

export interface OfframpPaymentInput {
  txHash: string;
  memo?: string;
  fromAddr: string;
  toAddr: string;
  asset: string;
  decimals?: number;
  amount: string;
  paidAt: string;
  ledger: number;
  isRefund?: boolean;
}

export interface OfframpAnchorStatusInput {
  anchorDomain: string;
  anchorTxId: string;
  status: string;
  statusHistory: Array<{ status: string; at: string; message?: string }>;
  amountIn: string;
  fee?: string;
  asset: string;
  decimals?: number;
  stellarTxId?: string;
  memo?: string;
  fiatSettlementRef?: string;
  updatedAt: string;
}

export interface PersistedOfframpBreak {
  breakId: string;
  type: OfframpBreakType;
  severity: OfframpBreakSeverity;
  severityRank: number;
  streamId: string | null;
  offrampId: string | null;
  anchorDomain: string | null;
  anchorTxId: string | null;
  asset: string | null;
  ageMs: number;
  message: string;
  evidence: Array<{ leg: string; id: string; summary: string }>;
  detectedAt: string;
}

export interface PersistedOfframpRecord {
  reconciliationId: string;
  streamId: string;
  claimTxHash: string | null;
  offrampId: string | null;
  anchorDomain: string | null;
  anchorTxId: string | null;
  paymentTxHashes: string[];
  asset: string;
  decimals: number;
  claimedSmallestUnits: string | null;
  claimedDecimal: string | null;
  paidSmallestUnits: string | null;
  paidDecimal: string | null;
  statedFeeSmallestUnits: string | null;
  statedFeeDecimal: string | null;
  anchorAmountInSmallestUnits: string | null;
  anchorAmountInDecimal: string | null;
  anchorStatus: string | null;
  fiatSettlementRef: string | null;
  status: "reconciled" | "broken";
  breakIds: string[];
  timeline: Array<{ at: string; leg: string; label: string; refId: string }>;
}

export function formatSmallestToDecimal(smallest: string | bigint, decimals = 7): string {
  const raw = typeof smallest === "bigint" ? smallest : BigInt(smallest || "0");
  if (decimals <= 0) return raw.toString();
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const div = 10n ** BigInt(decimals);
  const whole = abs / div;
  const frac = (abs % div).toString().padStart(decimals, "0");
  return `${neg ? "-" : ""}${whole.toString()}.${frac}`;
}

export function assertNoPiiFields(value: unknown, path = "$"): void {
  if (value === null || value === undefined || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoPiiFields(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PII_KEYS.has(k.toLowerCase())) {
      throw new Error(`Forbidden KYC/bank/PII field "${k}" at ${path}.${k}`);
    }
    assertNoPiiFields(v, `${path}.${k}`);
  }
}

function deterministicId(parts: string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 24);
}

/**
 * SQLite-backed store for off-ramp tracking, break persistence (idempotent),
 * and append-only audit trail export.
 */
export class OfframpStore {
  constructor(private readonly db: Database.Database) {
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS offramp_records (
        offramp_id TEXT PRIMARY KEY,
        stream_id TEXT NOT NULL,
        claim_tx_hash TEXT,
        anchor_domain TEXT NOT NULL,
        anchor_tx_id TEXT NOT NULL,
        asset TEXT NOT NULL,
        decimals INTEGER NOT NULL DEFAULT 7,
        expected_amount TEXT NOT NULL,
        stated_fee TEXT NOT NULL DEFAULT '0',
        memo TEXT,
        initiated_at TEXT NOT NULL,
        refunded_recorded INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS offramp_payments (
        tx_hash TEXT PRIMARY KEY,
        memo TEXT,
        from_addr TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        asset TEXT NOT NULL,
        decimals INTEGER NOT NULL DEFAULT 7,
        amount TEXT NOT NULL,
        paid_at TEXT NOT NULL,
        ledger INTEGER NOT NULL,
        is_refund INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS offramp_anchor_txs (
        anchor_domain TEXT NOT NULL,
        anchor_tx_id TEXT NOT NULL,
        status TEXT NOT NULL,
        status_history TEXT NOT NULL,
        amount_in TEXT NOT NULL,
        fee TEXT NOT NULL DEFAULT '0',
        asset TEXT NOT NULL,
        decimals INTEGER NOT NULL DEFAULT 7,
        stellar_tx_id TEXT,
        memo TEXT,
        fiat_settlement_ref TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (anchor_domain, anchor_tx_id)
      );

      CREATE TABLE IF NOT EXISTS offramp_breaks (
        break_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        severity_rank INTEGER NOT NULL,
        stream_id TEXT,
        offramp_id TEXT,
        anchor_domain TEXT,
        anchor_tx_id TEXT,
        asset TEXT,
        age_ms INTEGER NOT NULL,
        message TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        detected_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS offramp_audit_trail (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        reconciliation_id TEXT NOT NULL UNIQUE,
        record_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
    `);
  }

  upsertOfframp(input: OfframpRecordInput): void {
    assertNoPiiFields(input);
    this.db
      .prepare(
        `INSERT INTO offramp_records (
          offramp_id, stream_id, claim_tx_hash, anchor_domain, anchor_tx_id,
          asset, decimals, expected_amount, stated_fee, memo, initiated_at, refunded_recorded
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(offramp_id) DO UPDATE SET
          claim_tx_hash = COALESCE(excluded.claim_tx_hash, offramp_records.claim_tx_hash),
          memo = COALESCE(excluded.memo, offramp_records.memo),
          refunded_recorded = MAX(offramp_records.refunded_recorded, excluded.refunded_recorded)`
      )
      .run(
        input.offrampId,
        input.streamId,
        input.claimTxHash ?? null,
        input.anchorDomain,
        input.anchorTxId,
        input.asset,
        input.decimals ?? 7,
        input.expectedAmount,
        input.statedFee ?? "0",
        input.memo ?? null,
        input.initiatedAt,
        input.refundedRecorded ? 1 : 0
      );
  }

  upsertPayment(input: OfframpPaymentInput): void {
    assertNoPiiFields(input);
    this.db
      .prepare(
        `INSERT INTO offramp_payments (
          tx_hash, memo, from_addr, to_addr, asset, decimals, amount, paid_at, ledger, is_refund
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tx_hash) DO NOTHING`
      )
      .run(
        input.txHash,
        input.memo ?? null,
        input.fromAddr,
        input.toAddr,
        input.asset,
        input.decimals ?? 7,
        input.amount,
        input.paidAt,
        input.ledger,
        input.isRefund ? 1 : 0
      );
  }

  upsertAnchorStatus(input: OfframpAnchorStatusInput): void {
    assertNoPiiFields(input);
    this.db
      .prepare(
        `INSERT INTO offramp_anchor_txs (
          anchor_domain, anchor_tx_id, status, status_history, amount_in, fee,
          asset, decimals, stellar_tx_id, memo, fiat_settlement_ref, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(anchor_domain, anchor_tx_id) DO UPDATE SET
          status = excluded.status,
          status_history = excluded.status_history,
          amount_in = excluded.amount_in,
          fee = excluded.fee,
          stellar_tx_id = COALESCE(excluded.stellar_tx_id, offramp_anchor_txs.stellar_tx_id),
          fiat_settlement_ref = COALESCE(excluded.fiat_settlement_ref, offramp_anchor_txs.fiat_settlement_ref),
          updated_at = excluded.updated_at`
      )
      .run(
        input.anchorDomain,
        input.anchorTxId,
        input.status,
        JSON.stringify(input.statusHistory),
        input.amountIn,
        input.fee ?? "0",
        input.asset,
        input.decimals ?? 7,
        input.stellarTxId ?? null,
        input.memo ?? null,
        input.fiatSettlementRef ?? null,
        input.updatedAt
      );
  }

  /**
   * Reconciles all indexed claim events + off-ramp records + payments + anchor
   * statuses idempotently, persisting breaks and append-only audit records.
   */
  reconcile(options: { now?: string; staleThresholdMs?: number } = {}): {
    records: PersistedOfframpRecord[];
    breaks: PersistedOfframpBreak[];
  } {
    const nowIso = options.now ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const staleMs = options.staleThresholdMs ?? 24 * 60 * 60 * 1000;

    // Pull claim events from indexer's `events` table if present
    const claimsByStream = new Map<string, { txHash: string; amount: string; at: string; asset: string }>();
    const hasEventsTable = Boolean(
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'")
        .get()
    );
    if (hasEventsTable) {
      const claimRows = this.db
        .prepare(
          `SELECT e.stream_id, e.tx_hash, e.ledger_closed_at, e.payload, s.token
           FROM events e
           LEFT JOIN streams s ON s.stream_id = e.stream_id
           WHERE e.name = 'withdrawn'
           ORDER BY e.ledger ASC, e.id ASC`
        )
        .all() as Array<{
        stream_id: string;
        tx_hash: string;
        ledger_closed_at: string;
        payload: string;
        token: string | null;
      }>;
      for (const row of claimRows) {
        let amount = "0";
        try {
          const parsed = JSON.parse(row.payload) as Record<string, unknown>;
          if (parsed.amount !== undefined) amount = String(parsed.amount);
        } catch {
          // ignore malformed payload
        }
        claimsByStream.set(row.stream_id, {
          txHash: row.tx_hash,
          amount,
          at: row.ledger_closed_at,
          asset: row.token ?? "UNKNOWN",
        });
      }
    }

    const offramps = this.db
      .prepare("SELECT * FROM offramp_records ORDER BY offramp_id ASC")
      .all() as Array<{
      offramp_id: string;
      stream_id: string;
      claim_tx_hash: string | null;
      anchor_domain: string;
      anchor_tx_id: string;
      asset: string;
      decimals: number;
      expected_amount: string;
      stated_fee: string;
      memo: string | null;
      initiated_at: string;
      refunded_recorded: number;
    }>;

    const payments = this.db
      .prepare("SELECT * FROM offramp_payments ORDER BY tx_hash ASC")
      .all() as Array<{
      tx_hash: string;
      memo: string | null;
      asset: string;
      decimals: number;
      amount: string;
      paid_at: string;
      is_refund: number;
    }>;

    const anchorRows = this.db
      .prepare("SELECT * FROM offramp_anchor_txs")
      .all() as Array<{
      anchor_domain: string;
      anchor_tx_id: string;
      status: string;
      status_history: string;
      amount_in: string;
      fee: string;
      asset: string;
      decimals: number;
      stellar_tx_id: string | null;
      memo: string | null;
      fiat_settlement_ref: string | null;
      updated_at: string;
    }>;

    const anchorMap = new Map(
      anchorRows.map((a) => [`${a.anchor_domain.toLowerCase()}::${a.anchor_tx_id}`, a])
    );

    const insertBreak = this.db.prepare(
      `INSERT INTO offramp_breaks (
        break_id, type, severity, severity_rank, stream_id, offramp_id,
        anchor_domain, anchor_tx_id, asset, age_ms, message, evidence_json, detected_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(break_id) DO NOTHING`
    );

    const insertAudit = this.db.prepare(
      `INSERT INTO offramp_audit_trail (reconciliation_id, record_json, recorded_at)
       VALUES (?, ?, ?)
       ON CONFLICT(reconciliation_id) DO NOTHING`
    );

    const records: PersistedOfframpRecord[] = [];
    const breaks: PersistedOfframpBreak[] = [];
    const handledStreams = new Set<string>();

    const tx = this.db.transaction(() => {
      for (const o of offramps) {
        handledStreams.add(o.stream_id);
        const claim = claimsByStream.get(o.stream_id);
        const anchor = anchorMap.get(`${o.anchor_domain.toLowerCase()}::${o.anchor_tx_id}`);
        const matchingPayments = payments.filter(
          (p) => (o.memo && p.memo === o.memo) || (anchor?.stellar_tx_id && p.tx_hash === anchor.stellar_tx_id)
        );
        const outbound = matchingPayments.filter((p) => p.is_refund === 0);
        const refunds = matchingPayments.filter((p) => p.is_refund === 1);
        const recordBreakIds: string[] = [];

        const recordBreak = (
          type: OfframpBreakType,
          ageMs: number,
          message: string,
          evidence: Array<{ leg: string; id: string; summary: string }>
        ) => {
          const sev = DEFAULT_SEVERITY[type];
          const evidenceKeys = evidence.map((e) => `${e.leg}:${e.id}`).sort();
          const breakId = deterministicId([type, ...evidenceKeys]);
          const b: PersistedOfframpBreak = {
            breakId,
            type,
            severity: sev,
            severityRank: SEVERITY_RANK[sev],
            streamId: o.stream_id,
            offrampId: o.offramp_id,
            anchorDomain: o.anchor_domain,
            anchorTxId: o.anchor_tx_id,
            asset: o.asset,
            ageMs: Math.max(0, ageMs),
            message,
            evidence,
            detectedAt: nowIso,
          };
          insertBreak.run(
            b.breakId,
            b.type,
            b.severity,
            b.severityRank,
            b.streamId,
            b.offrampId,
            b.anchorDomain,
            b.anchorTxId,
            b.asset,
            b.ageMs,
            b.message,
            JSON.stringify(b.evidence),
            b.detectedAt
          );
          breaks.push(b);
          recordBreakIds.push(b.breakId);
        };

        if (outbound.length > 1) {
          recordBreak(
            "duplicate_payment",
            nowMs - Date.parse(outbound[0]!.paid_at),
            `Multiple Stellar payments (${outbound.length}) for anchor tx ${o.anchor_tx_id}`,
            outbound.map((p) => ({
              leg: "stellar_payment",
              id: p.tx_hash,
              summary: `${formatSmallestToDecimal(p.amount, p.decimals)} ${p.asset}`,
            }))
          );
        }

        if (outbound.length > 0 && !anchor) {
          recordBreak(
            "paid_but_anchor_unknown",
            nowMs - Date.parse(outbound[0]!.paid_at),
            `Payment ${outbound[0]!.tx_hash} sent but anchor ${o.anchor_domain}/${o.anchor_tx_id} unknown`,
            [
              { leg: "stellar_payment", id: outbound[0]!.tx_hash, summary: outbound[0]!.amount },
              { leg: "offramp_tracking", id: o.offramp_id, summary: o.anchor_tx_id },
            ]
          );
        }

        const totalPaid = outbound.reduce((acc, p) => acc + BigInt(p.amount), 0n);
        if (outbound.length > 0 && anchor) {
          const anchorIn = BigInt(anchor.amount_in);
          const fee = BigInt(o.stated_fee);
          const diff = totalPaid > anchorIn ? totalPaid - anchorIn : anchorIn - totalPaid;
          if (diff > fee) {
            recordBreak(
              "amount_mismatch",
              nowMs - Date.parse(anchor.updated_at),
              `Amount mismatch beyond fee: paid=${totalPaid}, anchorIn=${anchorIn}, fee=${fee}`,
              [
                { leg: "stellar_payment", id: outbound[0]!.tx_hash, summary: totalPaid.toString() },
                { leg: "anchor_status", id: anchor.anchor_tx_id, summary: anchorIn.toString() },
              ]
            );
          }
        }

        if ((anchor?.status === "refunded" || refunds.length > 0) && o.refunded_recorded === 0) {
          recordBreak(
            "refunded_but_not_recorded",
            nowMs - Date.parse(anchor?.updated_at ?? refunds[0]!.paid_at),
            `Refund not recorded on off-ramp ${o.offramp_id}`,
            [
              { leg: "offramp_tracking", id: o.offramp_id, summary: "refunded_recorded=0" },
              ...(anchor
                ? [{ leg: "anchor_status", id: anchor.anchor_tx_id, summary: anchor.status }]
                : []),
            ]
          );
        }

        if (anchor && !TERMINAL_ANCHOR_STATUSES.has(anchor.status)) {
          const age = nowMs - Date.parse(anchor.updated_at);
          if (age > staleMs) {
            recordBreak(
              "stale_non_terminal",
              age,
              `Anchor tx ${anchor.anchor_tx_id} stale in ${anchor.status}`,
              [{ leg: "anchor_status", id: anchor.anchor_tx_id, summary: anchor.status }]
            );
          }
        }

        const timeline: Array<{ at: string; leg: string; label: string; refId: string }> = [];
        if (claim) {
          timeline.push({
            at: claim.at,
            leg: "stream_claim",
            label: `Claimed ${formatSmallestToDecimal(claim.amount, o.decimals)} ${o.asset}`,
            refId: claim.txHash,
          });
        }
        timeline.push({
          at: o.initiated_at,
          leg: "offramp_tracking",
          label: `Off-ramp initiated (${o.anchor_domain})`,
          refId: o.offramp_id,
        });
        for (const p of matchingPayments) {
          timeline.push({
            at: p.paid_at,
            leg: "stellar_payment",
            label: `${p.is_refund ? "Refund" : "Payment"} ${formatSmallestToDecimal(p.amount, p.decimals)} ${p.asset}`,
            refId: p.tx_hash,
          });
        }
        if (anchor) {
          const hist = JSON.parse(anchor.status_history) as Array<{ status: string; at: string }>;
          for (const h of hist) {
            timeline.push({
              at: h.at,
              leg: "anchor_status",
              label: `Anchor ${h.status}`,
              refId: anchor.anchor_tx_id,
            });
          }
        }
        timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

        const rec: PersistedOfframpRecord = {
          reconciliationId: deterministicId([o.stream_id, o.offramp_id, o.anchor_domain, o.anchor_tx_id]),
          streamId: o.stream_id,
          claimTxHash: claim?.txHash ?? o.claim_tx_hash,
          offrampId: o.offramp_id,
          anchorDomain: o.anchor_domain,
          anchorTxId: o.anchor_tx_id,
          paymentTxHashes: matchingPayments.map((p) => p.tx_hash),
          asset: o.asset,
          decimals: o.decimals,
          claimedSmallestUnits: claim ? claim.amount : null,
          claimedDecimal: claim ? formatSmallestToDecimal(claim.amount, o.decimals) : null,
          paidSmallestUnits: outbound.length > 0 ? totalPaid.toString() : null,
          paidDecimal: outbound.length > 0 ? formatSmallestToDecimal(totalPaid, o.decimals) : null,
          statedFeeSmallestUnits: o.stated_fee,
          statedFeeDecimal: formatSmallestToDecimal(o.stated_fee, o.decimals),
          anchorAmountInSmallestUnits: anchor ? anchor.amount_in : null,
          anchorAmountInDecimal: anchor ? formatSmallestToDecimal(anchor.amount_in, anchor.decimals) : null,
          anchorStatus: anchor?.status ?? null,
          fiatSettlementRef: anchor?.fiat_settlement_ref ?? null,
          status: recordBreakIds.length === 0 ? "reconciled" : "broken",
          breakIds: recordBreakIds.sort(),
          timeline,
        };
        assertNoPiiFields(rec);
        records.push(rec);
        insertAudit.run(rec.reconciliationId, JSON.stringify(rec), nowIso);
      }

      // Claims without off-ramp
      for (const [streamId, claim] of claimsByStream.entries()) {
        if (handledStreams.has(streamId)) continue;
        const breakId = deterministicId(["claimed_but_never_initiated", `stream_claim:${claim.txHash}`]);
        const b: PersistedOfframpBreak = {
          breakId,
          type: "claimed_but_never_initiated",
          severity: "high",
          severityRank: SEVERITY_RANK.high,
          streamId,
          offrampId: null,
          anchorDomain: null,
          anchorTxId: null,
          asset: claim.asset,
          ageMs: Math.max(0, nowMs - Date.parse(claim.at)),
          message: `Stream ${streamId} claimed (${claim.txHash}) without off-ramp initiation`,
          evidence: [{ leg: "stream_claim", id: claim.txHash, summary: claim.amount }],
          detectedAt: nowIso,
        };
        insertBreak.run(
          b.breakId,
          b.type,
          b.severity,
          b.severityRank,
          b.streamId,
          null,
          null,
          null,
          b.asset,
          b.ageMs,
          b.message,
          JSON.stringify(b.evidence),
          b.detectedAt
        );
        breaks.push(b);
      }
    });

    tx();
    return { records, breaks };
  }

  listBreaks(filters: {
    anchor?: string;
    asset?: string;
    minAgeMs?: number;
    type?: string;
    severity?: string;
  } = {}): PersistedOfframpBreak[] {
    const rows = this.db
      .prepare("SELECT * FROM offramp_breaks ORDER BY severity_rank ASC, break_id ASC")
      .all() as Array<{
      break_id: string;
      type: OfframpBreakType;
      severity: OfframpBreakSeverity;
      severity_rank: number;
      stream_id: string | null;
      offramp_id: string | null;
      anchor_domain: string | null;
      anchor_tx_id: string | null;
      asset: string | null;
      age_ms: number;
      message: string;
      evidence_json: string;
      detected_at: string;
    }>;

    return rows
      .map((r) => ({
        breakId: r.break_id,
        type: r.type,
        severity: r.severity,
        severityRank: r.severity_rank,
        streamId: r.stream_id,
        offrampId: r.offramp_id,
        anchorDomain: r.anchor_domain,
        anchorTxId: r.anchor_tx_id,
        asset: r.asset,
        ageMs: r.age_ms,
        message: r.message,
        evidence: JSON.parse(r.evidence_json) as Array<{ leg: string; id: string; summary: string }>,
        detectedAt: r.detected_at,
      }))
      .filter((b) => {
        if (filters.anchor && b.anchorDomain?.toLowerCase() !== filters.anchor.toLowerCase()) return false;
        if (filters.asset && b.asset?.toUpperCase() !== filters.asset.toUpperCase()) return false;
        if (filters.type && b.type !== filters.type) return false;
        if (filters.severity && b.severity !== filters.severity) return false;
        if (filters.minAgeMs !== undefined && b.ageMs < filters.minAgeMs) return false;
        return true;
      });
  }

  /** Row counts per ingested leg, so empty-state responses stay honest. */
  ingestionCounts(): { records: number; payments: number; anchorStatuses: number } {
    const count = (table: string): number =>
      (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    return {
      records: count("offramp_records"),
      payments: count("offramp_payments"),
      anchorStatuses: count("offramp_anchor_txs"),
    };
  }

  listAuditRecords(): PersistedOfframpRecord[] {
    const rows = this.db
      .prepare("SELECT record_json FROM offramp_audit_trail ORDER BY seq ASC")
      .all() as Array<{ record_json: string }>;
    return rows
      .map((r) => JSON.parse(r.record_json) as PersistedOfframpRecord)
      .sort((a, b) => a.reconciliationId.localeCompare(b.reconciliationId));
  }

  exportAudit(format: "json" | "csv"): { contentHash: string; payload: string; recordCount: number } {
    const records = this.listAuditRecords();
    for (const r of records) assertNoPiiFields(r);

    if (format === "csv") {
      const headers = [
        "reconciliation_id",
        "stream_id",
        "claim_tx_hash",
        "offramp_id",
        "anchor_domain",
        "anchor_tx_id",
        "asset",
        "claimed_smallest_units",
        "claimed_decimal",
        "paid_smallest_units",
        "paid_decimal",
        "anchor_status",
        "fiat_settlement_ref",
        "status",
      ];
      const lines = [headers.join(",")];
      for (const r of records) {
        lines.push(
          [
            r.reconciliationId,
            r.streamId,
            r.claimTxHash ?? "",
            r.offrampId ?? "",
            r.anchorDomain ?? "",
            r.anchorTxId ?? "",
            r.asset,
            r.claimedSmallestUnits ?? "",
            r.claimedDecimal ?? "",
            r.paidSmallestUnits ?? "",
            r.paidDecimal ?? "",
            r.anchorStatus ?? "",
            r.fiatSettlementRef ?? "",
            r.status,
          ].join(",")
        );
      }
      const payload = lines.join("\n") + "\n";
      const contentHash = createHash("sha256").update(payload, "utf8").digest("hex");
      return { contentHash, payload, recordCount: records.length };
    }

    const body = JSON.stringify({ schema: "streampay.offramp-audit/v1", records }, null, 2);
    const contentHash = createHash("sha256").update(body, "utf8").digest("hex");
    const payload = JSON.stringify(
      { schema: "streampay.offramp-audit/v1", contentHash, recordCount: records.length, records },
      null,
      2
    );
    return { contentHash, payload, recordCount: records.length };
  }
}
