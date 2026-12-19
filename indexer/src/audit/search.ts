/**
 * Audit log search and filter API (#869).
 *
 * A bounded, read-only search over the indexer's existing event journal so
 * an operator investigating an incident can locate specific records in one
 * query ("cancellations for this stream/asset in this window") instead of
 * paging raw history or grepping logs.
 *
 * This is search over records the indexer already stores and already serves
 * through its read paths — not audit export, proof generation or regulatory
 * reporting (that is the signed export in `audit-export.ts`, and the
 * separate audit-proof system under `reconciler/src/audit/`). No contract
 * change and no new personal-data collection: results pass through the same
 * redaction (`redaction.ts`) and privacy sanitisation (`privacy.ts`) as the
 * existing read paths, so search is never a redaction bypass.
 *
 * Bounds, so no query scans unboundedly:
 * - the ledger window spans at most {@link MAX_LEDGER_SPAN} ledgers and the
 *   time window at most {@link MAX_TIME_SPAN_MS}; an omitted window defaults
 *   to the most recent maximum-size ledger window;
 * - `limit` is capped at {@link MAX_LIMIT} and an oversized limit is
 *   rejected, not silently clamped;
 * - pagination is cursor-based over the deterministic `(ledger, id)` order
 *   the audit export also uses, and the cursor carries the resolved window
 *   so pages stay stable while ingestion advances.
 *
 * Auth and rate limiting match the analytics/operator routes: a scoped API
 * key carrying `operator:admin` (enforced by the API-key middleware when it
 * is configured), the legacy analytics bearer token when one is configured,
 * and a per-client fixed-window rate limit either way.
 */
import { timingSafeEqual } from "node:crypto";
import type express from "express";
import { sanitizeError } from "../privacy.js";
import { ADDRESS_KEYS, STELLAR_ADDRESS_REGEX, redactPayload } from "../redaction.js";
import type { StreamStore } from "../store.js";

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 500;
export const MAX_LEDGER_SPAN = 200_000;
export const MAX_TIME_SPAN_MS = 90 * 24 * 60 * 60 * 1000;

export interface AuditSearchConfig {
  /** Legacy analytics bearer token; required unless the caller already
   * carries an `operator:admin` API key. When neither is configured the
   * search fails closed with 503 — it is never served unauthenticated. */
  apiToken?: string;
  /** Per-client fixed-window budget, requests per minute. */
  rateLimitPerMinute?: number;
  /** Apply the shared address redaction, as the history read paths do. */
  redactAddresses?: boolean;
}

export interface AuditSearchFilters {
  eventType?: string;
  streamId?: string;
  token?: string;
  actor?: string;
  fromLedger: number;
  toLedger: number;
  fromTime?: string;
  toTime?: string;
  limit: number;
  cursor?: { afterLedger: number; afterId: string };
}

export interface AuditSearchEvent {
  id: string;
  event_type: string;
  stream_id: string | null;
  contract_id: string | null;
  ledger: number;
  ledger_closed_at: string;
  tx_hash: string | null;
  payload: Record<string, unknown>;
}

export interface AuditSearchPage {
  events: AuditSearchEvent[];
  next_cursor: string | null;
  /** True when the requested window reaches before the journal's coverage,
   * so the page must not be read as complete history. */
  truncated: boolean;
  journal_floor_ledger: number | null;
  limit: number;
}

export class SearchQueryError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const KNOWN_PARAMS = new Set([
  "event_type",
  "stream_id",
  "token",
  "actor",
  "from_ledger",
  "to_ledger",
  "from_time",
  "to_time",
  "limit",
  "cursor",
]);

/** Payload keys that name the actor of an event. `token` is the asset, not
 * an actor, so it is the one address key excluded here. */
const ACTOR_KEYS = [...ADDRESS_KEYS].filter((key) => key !== "token");

function queryString(query: Record<string, unknown>, name: string): string | undefined {
  const raw = query[name];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new SearchQueryError(400, `${name} must be a non-empty string`);
  }
  return raw.trim();
}

function queryLedger(query: Record<string, unknown>, name: string): number | undefined {
  const raw = queryString(query, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new SearchQueryError(400, `${name} must be a non-negative safe integer`);
  }
  return Number(raw);
}

function queryTime(query: Record<string, unknown>, name: string): string | undefined {
  const raw = queryString(query, name);
  if (raw === undefined) return undefined;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new SearchQueryError(400, `${name} must be an ISO-8601 timestamp`);
  }
  // Normalise so the lexicographic comparison against the journal's
  // ISO-8601 `ledger_closed_at` values is exact.
  return new Date(parsed).toISOString();
}

interface CursorPayload {
  v: 1;
  afterLedger: number;
  afterId: string;
  fromLedger: number;
  toLedger: number;
  fromTime?: string;
  toTime?: string;
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new SearchQueryError(400, "cursor is not a valid audit search cursor");
  }
  const cursor = parsed as Partial<CursorPayload> | null;
  if (
    cursor === null ||
    typeof cursor !== "object" ||
    cursor.v !== 1 ||
    !Number.isSafeInteger(cursor.afterLedger) ||
    typeof cursor.afterId !== "string" ||
    !Number.isSafeInteger(cursor.fromLedger) ||
    !Number.isSafeInteger(cursor.toLedger) ||
    (cursor.fromTime !== undefined && typeof cursor.fromTime !== "string") ||
    (cursor.toTime !== undefined && typeof cursor.toTime !== "string")
  ) {
    throw new SearchQueryError(400, "cursor is not a valid audit search cursor");
  }
  return cursor as CursorPayload;
}

/**
 * Validate the query string strictly (the analytics posture: unknown or
 * malformed parameters are clear 400s, never silently ignored) and resolve
 * the bounded window. `indexedThroughLedger` anchors the default window.
 */
export function parseAuditSearchQuery(
  query: Record<string, unknown>,
  indexedThroughLedger: number,
): AuditSearchFilters {
  for (const name of Object.keys(query)) {
    if (!KNOWN_PARAMS.has(name)) {
      throw new SearchQueryError(400, `unknown query parameter: ${name}`);
    }
  }

  const eventType = queryString(query, "event_type");
  if (eventType !== undefined && !/^[a-z][a-z0-9_]{0,127}$/.test(eventType)) {
    throw new SearchQueryError(400, "event_type must be a lowercase event name");
  }
  const streamId = queryString(query, "stream_id");
  if (streamId !== undefined && !/^\d+$/.test(streamId)) {
    throw new SearchQueryError(400, "stream_id must be an unsigned integer");
  }
  const token = queryString(query, "token");
  if (token !== undefined && !STELLAR_ADDRESS_REGEX.test(token)) {
    throw new SearchQueryError(400, "token must be a valid Stellar address");
  }
  const actor = queryString(query, "actor");
  if (actor !== undefined && !STELLAR_ADDRESS_REGEX.test(actor)) {
    throw new SearchQueryError(400, "actor must be a valid Stellar address");
  }

  const limitRaw = queryLedger(query, "limit");
  const limit = limitRaw ?? DEFAULT_LIMIT;
  if (limit < 1 || limit > MAX_LIMIT) {
    throw new SearchQueryError(400, `limit must be between 1 and ${MAX_LIMIT}`);
  }

  let fromLedger = queryLedger(query, "from_ledger");
  let toLedger = queryLedger(query, "to_ledger");
  let fromTime = queryTime(query, "from_time");
  let toTime = queryTime(query, "to_time");

  const cursorRaw = queryString(query, "cursor");
  let cursor: AuditSearchFilters["cursor"];
  if (cursorRaw !== undefined) {
    const decoded = decodeCursor(cursorRaw);
    // The cursor carries the window its page was resolved under. A caller
    // may resend the same window parameters, but a different window with a
    // cursor would silently skip or repeat records, so it is rejected.
    if (
      (fromLedger !== undefined && fromLedger !== decoded.fromLedger) ||
      (toLedger !== undefined && toLedger !== decoded.toLedger) ||
      (fromTime !== undefined && fromTime !== decoded.fromTime) ||
      (toTime !== undefined && toTime !== decoded.toTime)
    ) {
      throw new SearchQueryError(400, "window parameters must match the cursor's window; omit them or restart pagination");
    }
    fromLedger = decoded.fromLedger;
    toLedger = decoded.toLedger;
    fromTime = decoded.fromTime;
    toTime = decoded.toTime;
    cursor = { afterLedger: decoded.afterLedger, afterId: decoded.afterId };
  }

  if (fromLedger !== undefined && toLedger !== undefined && fromLedger > toLedger) {
    throw new SearchQueryError(400, "from_ledger must not exceed to_ledger");
  }
  if (fromTime !== undefined && toTime !== undefined && fromTime > toTime) {
    throw new SearchQueryError(400, "from_time must not exceed to_time");
  }
  if (
    fromTime !== undefined &&
    toTime !== undefined &&
    Date.parse(toTime) - Date.parse(fromTime) > MAX_TIME_SPAN_MS
  ) {
    throw new SearchQueryError(400, `time window must span at most ${MAX_TIME_SPAN_MS / 86_400_000} days`);
  }

  // Resolve the ledger window to a bounded range in every case: an omitted
  // bound is filled from the maximum span, never left open-ended.
  const resolvedTo = toLedger ?? (fromLedger !== undefined ? fromLedger + MAX_LEDGER_SPAN - 1 : indexedThroughLedger);
  const resolvedFrom = fromLedger ?? Math.max(0, resolvedTo - MAX_LEDGER_SPAN + 1);
  if (resolvedTo - resolvedFrom + 1 > MAX_LEDGER_SPAN) {
    throw new SearchQueryError(400, `ledger window must span at most ${MAX_LEDGER_SPAN} ledgers`);
  }

  return {
    eventType,
    streamId,
    token,
    actor,
    fromLedger: resolvedFrom,
    toLedger: resolvedTo,
    fromTime,
    toTime,
    limit,
    cursor,
  };
}

/**
 * One page of matching journal records in deterministic `(ledger, id)`
 * order. Duplicate deliveries never reach the journal twice (the event id
 * is the primary key), so search follows the store's existing dedupe
 * semantics by construction. Payloads are redacted exactly as the existing
 * read paths redact them.
 */
export function searchAuditEvents(
  store: StreamStore,
  filters: AuditSearchFilters,
  redactAddresses: boolean,
): AuditSearchPage {
  const clauses = ["ledger >= ?", "ledger <= ?"];
  const params: Array<string | number> = [filters.fromLedger, filters.toLedger];
  if (filters.fromTime !== undefined) {
    // datetime() normalises both sides: journal rows carry second-precision
    // ISO timestamps, the filter is normalised to milliseconds, and a raw
    // string comparison would misorder the boundary second.
    clauses.push("datetime(ledger_closed_at) >= datetime(?)");
    params.push(filters.fromTime);
  }
  if (filters.toTime !== undefined) {
    clauses.push("datetime(ledger_closed_at) <= datetime(?)");
    params.push(filters.toTime);
  }
  if (filters.eventType !== undefined) {
    clauses.push("name = ?");
    params.push(filters.eventType);
  }
  if (filters.streamId !== undefined) {
    clauses.push("stream_id = ?");
    params.push(filters.streamId);
  }
  if (filters.token !== undefined) {
    clauses.push("json_extract(payload, '$.token') = ?");
    params.push(filters.token);
  }
  if (filters.actor !== undefined) {
    // Exact match against any actor-bearing payload field. The keys are
    // this module's own constants, never caller input.
    clauses.push(`(${ACTOR_KEYS.map((key) => `json_extract(payload, '$.${key}') = ?`).join(" OR ")})`);
    for (let i = 0; i < ACTOR_KEYS.length; i += 1) params.push(filters.actor);
  }
  if (filters.cursor !== undefined) {
    clauses.push("(ledger > ? OR (ledger = ? AND id > ?))");
    params.push(filters.cursor.afterLedger, filters.cursor.afterLedger, filters.cursor.afterId);
  }

  const rows = store.db
    .prepare(
      `SELECT id, name, stream_id, contract_id, ledger, ledger_closed_at, tx_hash, payload
       FROM events WHERE ${clauses.join(" AND ")}
       ORDER BY ledger ASC, id ASC LIMIT ?`,
    )
    .all(...params, filters.limit + 1) as Array<{
    id: string;
    name: string;
    stream_id: string | null;
    contract_id: string | null;
    ledger: number;
    ledger_closed_at: string;
    tx_hash: string | null;
    payload: string;
  }>;

  const hasMore = rows.length > filters.limit;
  const page = rows.slice(0, filters.limit);
  const events = page.map((row) => {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (parsed !== null && typeof parsed === "object") payload = parsed as Record<string, unknown>;
    } catch {}
    return {
      id: row.id,
      event_type: row.name,
      stream_id: row.stream_id,
      contract_id: row.contract_id,
      ledger: Number(row.ledger),
      ledger_closed_at: row.ledger_closed_at,
      tx_hash: row.tx_hash,
      payload: redactPayload(payload, redactAddresses),
    };
  });

  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          v: 1,
          afterLedger: Number(last.ledger),
          afterId: last.id,
          fromLedger: filters.fromLedger,
          toLedger: filters.toLedger,
          fromTime: filters.fromTime,
          toTime: filters.toTime,
        })
      : null;

  const coverage = store.auditCoverage();
  const floor = coverage.journalFloorLedger;
  let truncated =
    (floor !== null && filters.fromLedger < floor) ||
    (coverage.completeHistoryStartLedger !== null &&
      filters.fromLedger < coverage.completeHistoryStartLedger);
  if (!truncated && filters.fromTime !== undefined) {
    const row = store.db
      .prepare("SELECT MIN(ledger_closed_at) AS earliest FROM events")
      .get() as { earliest: string | null };
    truncated =
      row.earliest !== null && Date.parse(filters.fromTime) < Date.parse(row.earliest);
  }

  return {
    events,
    next_cursor: nextCursor,
    truncated,
    journal_floor_ledger: floor,
    limit: filters.limit,
  };
}

/** Register `GET /api/audit/search` on the app. */
export function registerAuditSearchRoutes(
  app: express.Express,
  store: StreamStore,
  config: AuditSearchConfig = {},
): void {
  const counts = new Map<string, { startedMs: number; count: number }>();
  const limitPerMinute = Math.max(1, Math.floor(config.rateLimitPerMinute ?? 120));
  const allow = (req: express.Request): { allowed: boolean; retryAfterSeconds: number } => {
    const now = Date.now();
    for (const [key, entry] of counts) {
      if (now - entry.startedMs >= 60_000) counts.delete(key);
    }
    const key = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const entry = counts.get(key);
    if (!entry) {
      if (counts.size >= 1024) return { allowed: false, retryAfterSeconds: 60 };
      counts.set(key, { startedMs: now, count: 1 });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (entry.count >= limitPerMinute) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.startedMs + 60_000 - now) / 1000)),
      };
    }
    entry.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  };

  const authorize = (req: express.Request, res: express.Response): boolean => {
    // A scoped API key carrying operator:admin has already been checked by
    // the API-key middleware; the bearer token is the legacy operator path,
    // mirroring the analytics routes.
    if (req.apiKeyPrincipal?.scopes.includes("operator:admin")) return true;
    if (!config.apiToken) {
      // Fail closed: audit data must never be served unauthenticated, so
      // with neither an operator:admin API key nor a configured bearer
      // token the search is blocked rather than open.
      res.status(503).json({
        code: "audit_search_not_configured",
        error: "audit search requires an operator:admin API key or a configured bearer token",
      });
      return false;
    }
    const header = req.headers.authorization;
    const supplied = header?.startsWith("Bearer ") ? header.slice(7) : "";
    const expected = Buffer.from(config.apiToken);
    const actual = Buffer.from(supplied);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({ code: "unauthorized", error: "a valid operator bearer token is required" });
      return false;
    }
    return true;
  };

  app.get("/api/audit/search", (req, res) => {
    if (!authorize(req, res)) return;
    const gate = allow(req);
    if (!gate.allowed) {
      res.setHeader("Retry-After", String(gate.retryAfterSeconds));
      res.status(429).json({ code: "rate_limited", error: "audit search rate limit exceeded" });
      return;
    }
    try {
      const indexedThrough = Number(store.getState("lastLedger") ?? 0);
      const filters = parseAuditSearchQuery(
        req.query as Record<string, unknown>,
        Number.isSafeInteger(indexedThrough) && indexedThrough >= 0 ? indexedThrough : 0,
      );
      const page = searchAuditEvents(store, filters, config.redactAddresses ?? false);
      res.json(page);
    } catch (err) {
      if (err instanceof SearchQueryError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ code: "internal_error", error: sanitizeError(err) });
    }
  });
}
