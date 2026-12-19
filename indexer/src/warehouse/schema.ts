/**
 * Warehouse schema registry & privacy sanitizer (issue #827).
 *
 * Versioning policy:
 * - Additive fields only within a major version (1.x.y).
 * - Breaking changes (column removal, type change, semantic change) bump major
 *   version (2.0.0) and are documented in docs/INDEXER_OPERATIONS.md.
 */

export const WAREHOUSE_SCHEMA_VERSION = "1.0.0";

export interface WarehouseColumnDef {
  name: string;
  type: "STRING" | "INT64" | "TIMESTAMP" | "BOOL" | "JSON" | "DATE";
  nullable: boolean;
  description: string;
}

export interface WarehouseSchemaEntry {
  version: string;
  partitionBy: string[];
  columns: WarehouseColumnDef[];
}

export const WAREHOUSE_SCHEMA_REGISTRY: Record<string, WarehouseSchemaEntry> = {
  "events@1.0.0": {
    version: "1.0.0",
    partitionBy: ["dt", "token"],
    columns: [
      { name: "_op", type: "STRING", nullable: false, description: "upsert or retract" },
      { name: "seq", type: "INT64", nullable: false, description: "Monotonic outbox journal sequence" },
      { name: "event_id", type: "STRING", nullable: false, description: "Deterministic event ID" },
      { name: "stream_id", type: "STRING", nullable: true, description: "Soroban stream ID" },
      { name: "name", type: "STRING", nullable: false, description: "Contract event name" },
      { name: "ledger", type: "INT64", nullable: false, description: "Stellar ledger sequence" },
      { name: "token", type: "STRING", nullable: false, description: "Token contract or asset code" },
      { name: "dt", type: "DATE", nullable: false, description: "UTC partition date YYYY-MM-DD (BigQuery DAY partition field)" },
      { name: "ingested_at", type: "TIMESTAMP", nullable: false, description: "Indexer ingestion timestamp" },
      { name: "retracted_at", type: "TIMESTAMP", nullable: true, description: "Reorg tombstone timestamp" },
      { name: "retract_reason", type: "STRING", nullable: true, description: "Reorg tombstone reason" },
      { name: "payload", type: "JSON", nullable: false, description: "Sanitized on-chain event payload" },
    ],
  },
  "streams@1.0.0": {
    version: "1.0.0",
    partitionBy: ["dt", "token"],
    columns: [
      { name: "_op", type: "STRING", nullable: false, description: "upsert" },
      { name: "stream_id", type: "STRING", nullable: false, description: "Stream ID" },
      { name: "sender", type: "STRING", nullable: false, description: "Sender Stellar address" },
      { name: "recipient", type: "STRING", nullable: false, description: "Recipient Stellar address" },
      { name: "token", type: "STRING", nullable: false, description: "Token contract address" },
      { name: "deposit", type: "STRING", nullable: false, description: "Deposit in smallest units" },
      { name: "withdrawn", type: "STRING", nullable: false, description: "Withdrawn in smallest units" },
      { name: "status", type: "STRING", nullable: false, description: "Stream status" },
      { name: "last_ledger", type: "INT64", nullable: false, description: "Last updated ledger" },
      { name: "dt", type: "DATE", nullable: false, description: "UTC partition date YYYY-MM-DD (BigQuery DAY partition field)" },
    ],
  },
  "analytics@1.0.0": {
    version: "1.0.0",
    partitionBy: ["dt", "token"],
    columns: [
      { name: "_op", type: "STRING", nullable: false, description: "upsert" },
      { name: "token", type: "STRING", nullable: false, description: "Token contract address" },
      { name: "bucket_start_ms", type: "INT64", nullable: false, description: "Bucket epoch ms" },
      { name: "dt", type: "DATE", nullable: false, description: "UTC partition date YYYY-MM-DD (BigQuery DAY partition field)" },
      { name: "funded", type: "STRING", nullable: false, description: "Funded smallest units" },
      { name: "claimed", type: "STRING", nullable: false, description: "Claimed smallest units" },
      { name: "settled", type: "STRING", nullable: false, description: "Settled smallest units" },
      { name: "refunded", type: "STRING", nullable: false, description: "Refunded smallest units" },
      { name: "streams_created", type: "STRING", nullable: false, description: "Count of streams created" },
      { name: "withdrawals", type: "STRING", nullable: false, description: "Count of withdrawals" },
    ],
  },
};

/**
 * Keys stripped from exported JSON payloads per docs/PRIVACY.md so off-chain
 * telemetry and PII never leave the indexer into warehouse storage.
 */
const STRIPPED_TELEMETRY_PII_KEYS = new Set([
  "trace_id",
  "span_id",
  "traceparent",
  "ip",
  "ip_address",
  "email",
  "phone",
  "user_agent",
  "secret",
  "webhook_url",
  "kyc",
  "iban",
  "bank_account",
]);

export function sanitizeWarehousePayload(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeWarehousePayload);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (STRIPPED_TELEMETRY_PII_KEYS.has(k.toLowerCase())) {
      continue;
    }
    out[k] = sanitizeWarehousePayload(v);
  }
  return out;
}
