import { timingSafeEqual } from "node:crypto";
import type express from "express";
import type {
  OfframpAnchorStatusInput,
  OfframpPaymentInput,
  OfframpRecordInput,
  OfframpStore,
} from "./store.js";

export interface OfframpApiConfig {
  /**
   * Operator credential for every off-ramp route. When unset the routes are
   * fail-closed (503) unless the scoped-API-key middleware (#811) already
   * authenticated the caller with the `operator:admin` scope. There is no
   * unauthenticated mode: these routes expose payout evidence and accept
   * ingestion writes.
   */
  apiKey?: string;
}

const MAX_INGEST_PER_KIND = 1000;

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function presentedKey(req: express.Request): string | undefined {
  const header = req.headers["x-api-key"];
  if (typeof header === "string" && header.trim() !== "") return header.trim();
  const auth = req.headers.authorization;
  const match = typeof auth === "string" ? /^Bearer\s+(.+)$/i.exec(auth.trim()) : null;
  return match ? match[1].trim() : undefined;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(record: JsonRecord, field: string, where: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim() === "" || value.length > 512) {
    throw new Error(`${where}.${field} must be a non-empty string of at most 512 characters`);
  }
  return value;
}

function optionalString(record: JsonRecord, field: string, where: string): string | undefined {
  const value = record[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > 512) {
    throw new Error(`${where}.${field} must be a string of at most 512 characters`);
  }
  return value;
}

function optionalDecimals(record: JsonRecord, where: string): number | undefined {
  const value = record.decimals;
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 30) {
    throw new Error(`${where}.decimals must be an integer between 0 and 30`);
  }
  return value as number;
}

function parseRecords(value: unknown): OfframpRecordInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_INGEST_PER_KIND) {
    throw new Error(`records must be an array of at most ${MAX_INGEST_PER_KIND} items`);
  }
  return value.map((item, i) => {
    const where = `records[${i}]`;
    if (!isRecord(item)) throw new Error(`${where} must be an object`);
    return {
      offrampId: requireString(item, "offrampId", where),
      streamId: requireString(item, "streamId", where),
      claimTxHash: optionalString(item, "claimTxHash", where),
      anchorDomain: requireString(item, "anchorDomain", where),
      anchorTxId: requireString(item, "anchorTxId", where),
      asset: requireString(item, "asset", where),
      decimals: optionalDecimals(item, where),
      expectedAmount: requireString(item, "expectedAmount", where),
      statedFee: optionalString(item, "statedFee", where),
      memo: optionalString(item, "memo", where),
      initiatedAt: requireString(item, "initiatedAt", where),
      refundedRecorded: item.refundedRecorded === true,
    };
  });
}

function parsePayments(value: unknown): OfframpPaymentInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_INGEST_PER_KIND) {
    throw new Error(`payments must be an array of at most ${MAX_INGEST_PER_KIND} items`);
  }
  return value.map((item, i) => {
    const where = `payments[${i}]`;
    if (!isRecord(item)) throw new Error(`${where} must be an object`);
    if (!Number.isInteger(item.ledger) || (item.ledger as number) < 0) {
      throw new Error(`${where}.ledger must be a non-negative integer`);
    }
    return {
      txHash: requireString(item, "txHash", where),
      memo: optionalString(item, "memo", where),
      fromAddr: requireString(item, "fromAddr", where),
      toAddr: requireString(item, "toAddr", where),
      asset: requireString(item, "asset", where),
      decimals: optionalDecimals(item, where),
      amount: requireString(item, "amount", where),
      paidAt: requireString(item, "paidAt", where),
      ledger: item.ledger as number,
      isRefund: item.isRefund === true,
    };
  });
}

function parseAnchorStatuses(value: unknown): OfframpAnchorStatusInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_INGEST_PER_KIND) {
    throw new Error(`anchorStatuses must be an array of at most ${MAX_INGEST_PER_KIND} items`);
  }
  return value.map((item, i) => {
    const where = `anchorStatuses[${i}]`;
    if (!isRecord(item)) throw new Error(`${where} must be an object`);
    if (!Array.isArray(item.statusHistory) || item.statusHistory.length > 100) {
      throw new Error(`${where}.statusHistory must be an array of at most 100 items`);
    }
    const statusHistory = item.statusHistory.map((entry, j) => {
      if (!isRecord(entry)) throw new Error(`${where}.statusHistory[${j}] must be an object`);
      return {
        status: requireString(entry, "status", `${where}.statusHistory[${j}]`),
        at: requireString(entry, "at", `${where}.statusHistory[${j}]`),
        message: optionalString(entry, "message", `${where}.statusHistory[${j}]`),
      };
    });
    return {
      anchorDomain: requireString(item, "anchorDomain", where),
      anchorTxId: requireString(item, "anchorTxId", where),
      status: requireString(item, "status", where),
      statusHistory,
      amountIn: requireString(item, "amountIn", where),
      fee: optionalString(item, "fee", where),
      asset: requireString(item, "asset", where),
      decimals: optionalDecimals(item, where),
      stellarTxId: optionalString(item, "stellarTxId", where),
      memo: optionalString(item, "memo", where),
      fiatSettlementRef: optionalString(item, "fiatSettlementRef", where),
      updatedAt: requireString(item, "updatedAt", where),
    };
  });
}

/**
 * Registers operator view, ingestion, and audit export endpoints for
 * off-ramp reconciliation. Fail-closed: without a configured API key (and
 * without an `operator:admin` scoped key) every route returns 503 instead
 * of serving payout evidence unauthenticated.
 */
export function registerOfframpRoutes(
  app: express.Application,
  store: OfframpStore,
  config: OfframpApiConfig = {}
): void {
  const configuredKey =
    config.apiKey?.trim() ||
    process.env.INDEXER_OFFRAMP_API_KEY?.trim() ||
    process.env.INDEXER_API_ADMIN_TOKEN?.trim() ||
    undefined;

  const authorize = (req: express.Request, res: express.Response): boolean => {
    // Scoped API keys (#811): the middleware already required
    // `operator:admin` for /api/offramp/* before this handler ran.
    if (req.apiKeyPrincipal?.scopes.includes("operator:admin")) return true;
    if (!configuredKey) {
      res.status(503).json({
        code: "offramp_not_configured",
        error:
          "off-ramp operator API is not configured: set INDEXER_OFFRAMP_API_KEY " +
          "(or INDEXER_API_ADMIN_TOKEN, or enable scoped API keys with an operator:admin key)",
      });
      return false;
    }
    const supplied = presentedKey(req);
    if (!supplied || !constantTimeEquals(supplied, configuredKey)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({ code: "unauthorized", error: "a valid off-ramp operator API key is required" });
      return false;
    }
    return true;
  };

  const route =
    (handler: (req: express.Request, res: express.Response) => void) =>
    (req: express.Request, res: express.Response): void => {
      if (!authorize(req, res)) return;
      try {
        handler(req, res);
      } catch (err) {
        res.status(400).json({ code: "invalid_request", error: err instanceof Error ? err.message : String(err) });
      }
    };

  // Ingestion: the only production write path into the off-ramp store.
  // Operators (or an anchor-status poller they run) push tracking records,
  // Stellar payments, and anchor statuses here; nothing is auto-sourced
  // from an anchor, so reconcile refuses to report a fake zero success
  // before any data has been ingested.
  app.post(
    "/api/offramp/ingest",
    route((req, res) => {
      if (!isRecord(req.body)) throw new Error("request body must be a JSON object");
      const records = parseRecords(req.body.records);
      const payments = parsePayments(req.body.payments);
      const anchorStatuses = parseAnchorStatuses(req.body.anchorStatuses);
      if (records.length + payments.length + anchorStatuses.length === 0) {
        throw new Error("provide at least one of records, payments, anchorStatuses");
      }
      for (const record of records) store.upsertOfframp(record);
      for (const payment of payments) store.upsertPayment(payment);
      for (const status of anchorStatuses) store.upsertAnchorStatus(status);
      res.status(201).json({
        ingested: {
          records: records.length,
          payments: payments.length,
          anchorStatuses: anchorStatuses.length,
        },
        ingestion: store.ingestionCounts(),
      });
    })
  );

  app.get(
    "/api/offramp/breaks",
    route((req, res) => {
      const minAgeRaw = req.query.min_age_ms;
      const minAgeMs = typeof minAgeRaw === "string" && /^\d+$/.test(minAgeRaw) ? Number(minAgeRaw) : undefined;
      const breaks = store.listBreaks({
        anchor: typeof req.query.anchor === "string" ? req.query.anchor : undefined,
        asset: typeof req.query.asset === "string" ? req.query.asset : undefined,
        type: typeof req.query.type === "string" ? req.query.type : undefined,
        severity: typeof req.query.severity === "string" ? req.query.severity : undefined,
        minAgeMs,
      });
      res.json({ count: breaks.length, breaks, ingestion: store.ingestionCounts() });
    })
  );

  app.get(
    "/api/offramp/records",
    route((_req, res) => {
      const records = store.listAuditRecords();
      res.json({ count: records.length, records, ingestion: store.ingestionCounts() });
    })
  );

  app.get(
    "/api/offramp/records/:id",
    route((req, res) => {
      const id = String(req.params.id ?? "");
      const record = store.listAuditRecords().find((r) => r.reconciliationId === id || r.offrampId === id);
      if (!record) {
        res.status(404).json({ error: "Off-ramp reconciliation record not found" });
        return;
      }
      res.json(record);
    })
  );

  app.post(
    "/api/offramp/reconcile",
    route((_req, res) => {
      const ingestion = store.ingestionCounts();
      if (ingestion.records + ingestion.payments + ingestion.anchorStatuses === 0) {
        res.status(503).json({
          code: "offramp_no_data",
          error:
            "no off-ramp data has been ingested yet (POST /api/offramp/ingest); " +
            "refusing to report an empty reconciliation as success",
          ingestion,
        });
        return;
      }
      const result = store.reconcile();
      res.json({
        recordCount: result.records.length,
        breakCount: result.breaks.length,
        breaks: result.breaks,
        ingestion,
      });
    })
  );

  app.get(
    "/api/offramp/audit/export",
    route((req, res) => {
      if (store.listAuditRecords().length === 0) {
        res.status(503).json({
          code: "offramp_no_data",
          error:
            "no reconciled off-ramp records to export yet: ingest data and run " +
            "POST /api/offramp/reconcile first",
          ingestion: store.ingestionCounts(),
        });
        return;
      }
      const format = req.query.format === "csv" ? "csv" : "json";
      const exported = store.exportAudit(format);
      res.setHeader("X-StreamPay-Content-Hash", exported.contentHash);
      if (format === "csv") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.send(exported.payload);
        return;
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.send(exported.payload);
    })
  );
}
