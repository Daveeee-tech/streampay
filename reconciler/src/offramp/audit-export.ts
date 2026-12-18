//! Append-only, deterministic CSV/JSON audit trail export for off-ramp
//! reconciliation (issue #778).
//!
//! Guarantees:
//! - Deterministic ordering and SHA-256 content hash per export
//! - Amounts rendered in both smallest-units and decimal strings
//! - Zero KYC/bank/personal fields (enforced by runtime schema assertion)

import { createHash } from "node:crypto";
import {
  FORBIDDEN_PII_FIELDS,
  type OfframpReconciliationRecord,
} from "./types.js";

export const OFFRAMP_AUDIT_SCHEMA = "streampay.offramp-audit/v1";

export interface OfframpAuditEntry {
  seq: number;
  recordedAt: string;
  record: OfframpReconciliationRecord;
}

export interface OfframpAuditExportResult {
  schema: string;
  format: "json" | "csv";
  recordCount: number;
  contentHash: string;
  payload: string;
}

/**
 * Recursively asserts that no KYC, bank account, or personal-identity field
 * exists anywhere in an exported object graph.
 */
export function assertNoKycOrBankFields(value: unknown, path = "$"): void {
  if (value === null || value === undefined || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoKycOrBankFields(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase();
    if (FORBIDDEN_PII_FIELDS.has(normalized)) {
      throw new Error(`Forbidden KYC/bank/PII field "${key}" detected at ${path}.${key}`);
    }
    assertNoKycOrBankFields(val, `${path}.${key}`);
  }
}

/** Append-only in-memory audit trail (backed by SQLite in indexer/src/offramp/store.ts). */
export class OfframpAuditTrail {
  private readonly entries: OfframpAuditEntry[] = [];
  private readonly seenIds = new Set<string>();

  append(record: OfframpReconciliationRecord, recordedAt: string): OfframpAuditEntry {
    assertNoKycOrBankFields(record);
    if (this.seenIds.has(record.reconciliationId)) {
      const existing = this.entries.find(
        (e) => e.record.reconciliationId === record.reconciliationId
      );
      if (existing) return existing;
    }
    const entry: OfframpAuditEntry = {
      seq: this.entries.length + 1,
      recordedAt,
      record,
    };
    this.seenIds.add(record.reconciliationId);
    this.entries.push(entry);
    return entry;
  }

  list(): OfframpAuditEntry[] {
    return [...this.entries];
  }
}

function canonicalSortRecords(records: OfframpReconciliationRecord[]): OfframpReconciliationRecord[] {
  return [...records].sort((a, b) => {
    const byId = a.reconciliationId.localeCompare(b.reconciliationId);
    if (byId !== 0) return byId;
    return a.streamId.localeCompare(b.streamId);
  });
}

function toExportRow(r: OfframpReconciliationRecord): Record<string, string> {
  return {
    reconciliation_id: r.reconciliationId,
    stream_id: r.streamId,
    claim_tx_hash: r.claimTxHash ?? "",
    offramp_id: r.offrampId ?? "",
    anchor_domain: r.anchorDomain ?? "",
    anchor_tx_id: r.anchorTxId ?? "",
    payment_tx_hashes: [...r.paymentTxHashes].sort().join(";"),
    asset: r.asset,
    decimals: String(r.decimals),
    claimed_smallest_units: r.claimedAmount?.smallestUnits ?? "",
    claimed_decimal: r.claimedAmount?.decimal ?? "",
    paid_smallest_units: r.paidAmount?.smallestUnits ?? "",
    paid_decimal: r.paidAmount?.decimal ?? "",
    stated_fee_smallest_units: r.statedFee?.smallestUnits ?? "",
    stated_fee_decimal: r.statedFee?.decimal ?? "",
    anchor_amount_in_smallest_units: r.anchorAmountIn?.smallestUnits ?? "",
    anchor_amount_in_decimal: r.anchorAmountIn?.decimal ?? "",
    anchor_status: r.anchorStatus ?? "",
    fiat_settlement_ref: r.fiatSettlementRef ?? "",
    status: r.status,
    break_ids: [...r.breakIds].sort().join(";"),
  };
}

export const OFFRAMP_CSV_HEADERS = [
  "reconciliation_id",
  "stream_id",
  "claim_tx_hash",
  "offramp_id",
  "anchor_domain",
  "anchor_tx_id",
  "payment_tx_hashes",
  "asset",
  "decimals",
  "claimed_smallest_units",
  "claimed_decimal",
  "paid_smallest_units",
  "paid_decimal",
  "stated_fee_smallest_units",
  "stated_fee_decimal",
  "anchor_amount_in_smallest_units",
  "anchor_amount_in_decimal",
  "anchor_status",
  "fiat_settlement_ref",
  "status",
  "break_ids",
] as const;

function csvEscape(val: string): string {
  if (val.includes(",") || val.includes('"') || val.includes("\n") || val.includes("\r")) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

export function sha256Hex(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Exports reconciliation records in deterministic JSON with a stable SHA-256
 * content hash across runs.
 */
export function exportAuditJson(records: OfframpReconciliationRecord[]): OfframpAuditExportResult {
  const sorted = canonicalSortRecords(records);
  for (const r of sorted) {
    assertNoKycOrBankFields(r);
  }
  const rows = sorted.map(toExportRow);
  const canonicalBody = JSON.stringify({ schema: OFFRAMP_AUDIT_SCHEMA, records: rows }, null, 2);
  const contentHash = sha256Hex(canonicalBody);
  const payload = JSON.stringify(
    {
      schema: OFFRAMP_AUDIT_SCHEMA,
      contentHash,
      recordCount: rows.length,
      records: rows,
    },
    null,
    2
  );

  return {
    schema: OFFRAMP_AUDIT_SCHEMA,
    format: "json",
    recordCount: rows.length,
    contentHash,
    payload,
  };
}

/**
 * Exports reconciliation records in deterministic CSV with a stable SHA-256
 * content hash across runs.
 */
export function exportAuditCsv(records: OfframpReconciliationRecord[]): OfframpAuditExportResult {
  const sorted = canonicalSortRecords(records);
  for (const r of sorted) {
    assertNoKycOrBankFields(r);
  }
  const lines: string[] = [OFFRAMP_CSV_HEADERS.join(",")];
  for (const r of sorted) {
    const row = toExportRow(r);
    lines.push(OFFRAMP_CSV_HEADERS.map((h) => csvEscape(row[h] ?? "")).join(","));
  }
  const payload = lines.join("\n") + "\n";
  const contentHash = sha256Hex(payload);
  return {
    schema: OFFRAMP_AUDIT_SCHEMA,
    format: "csv",
    recordCount: sorted.length,
    contentHash,
    payload,
  };
}
