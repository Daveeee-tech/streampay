import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type Database from "better-sqlite3";

/**
 * Scoped API keys for the indexer HTTP API (issue #811).
 *
 * A key is `spk_<prefix>_<secret>`: the prefix is a public lookup handle,
 * the secret carries 256 bits of entropy, and only the SHA-256 digest of
 * the whole key is stored — a database dump never hands back a usable
 * credential. Authentication looks candidates up by prefix (collisions are
 * possible and handled by checking every candidate) and compares digests
 * in constant time. There is deliberately no auth-decision cache: every
 * request reads the row, so revocation and expiry take effect on the very
 * next request.
 */

export const API_KEY_SCOPES = [
  "streams:read",
  "analytics:read",
  // Mutating analytics operations (rebuild/refresh). A read key must never
  // be able to change data, so these sit behind their own scope.
  "analytics:admin",
  "webhooks:admin",
  "outbox:replay",
  "keys:admin",
  "operator:admin",
] as const;

/**
 * Hard ceilings for per-key budgets. Defaults are 300/minute and
 * 10,000/hour (see middleware); a key may be given more headroom than the
 * default, but never an unbounded budget — one leaked or misconfigured
 * key must not be able to monopolise the indexer. Enforced at creation
 * and clamped again at enforcement time so rows minted before the caps
 * existed are bounded too.
 */
export const MAX_RATE_LIMIT_PER_MINUTE = 10_000;
export const MAX_HOURLY_QUOTA = 1_000_000;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return typeof value === "string" && (API_KEY_SCOPES as readonly string[]).includes(value);
}

/** Who an authenticated request belongs to. */
export interface ApiKeyPrincipal {
  /** Key row id, or a `legacy-*` / `admin-token` synthetic id. */
  keyId: string;
  tenantId: string;
  scopes: ApiKeyScope[];
  /** True for migration credentials (analytics bearer token, webhook tenant key, admin token). */
  legacy: boolean;
  /** Per-key limits; null means "use the deployment default". Legacy principals are unlimited here. */
  rateLimitPerMinute: number | null;
  hourlyQuota: number | null;
}

export interface ApiKeyView {
  id: string;
  tenant_id: string;
  name: string;
  /** Public lookup handle, safe to log and display: `spk_<prefix>_…`. */
  prefix: string;
  scopes: ApiKeyScope[];
  rate_limit_per_minute: number | null;
  hourly_quota: number | null;
  status: "active" | "revoked" | "expired";
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  rotated_at: string | null;
  last_used_at: string | null;
}

export interface CreateApiKeyInput {
  tenantId: string;
  name: string;
  scopes: ApiKeyScope[];
  /** Epoch ms; null/undefined means the key does not expire. */
  expiresAtMs?: number | null;
  rateLimitPerMinute?: number | null;
  hourlyQuota?: number | null;
}

export interface UsageBucket {
  key_id: string;
  tenant_id: string;
  /** ISO timestamp of the hour bucket start (UTC). */
  hour: string;
  /** Method + route template, e.g. `GET /streams/:id` — never an address or amount. */
  route: string;
  status: number;
  requests: number;
}

export interface AuditEntry {
  id: number;
  tenant_id: string;
  key_id: string | null;
  action: string;
  actor: string;
  detail: Record<string, unknown>;
  created_at: string;
}

export class ApiKeyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ApiKeyError";
  }
}

const TENANT_ID = /^[a-z0-9][a-z0-9._-]{1,62}$/;
const KEY_PATTERN = /^spk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
const HOUR_MS = 3_600_000;

function digest(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

function mintSecret(): { prefix: string; plaintext: string } {
  const prefix = randomBytes(8).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  return { prefix, plaintext: `spk_${prefix}_${secret}` };
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

interface KeyRow {
  id: string;
  tenant_id: string;
  name: string;
  prefix: string;
  key_hash: string;
  scopes: string;
  rate_limit_per_minute: number | null;
  hourly_quota: number | null;
  created_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  rotated_at: number | null;
  last_used_at: number | null;
}

function positiveLimit(name: string, value: number | null | undefined, max: number): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new ApiKeyError(400, "invalid_limit", `${name} must be an integer between 1 and ${max}, or null for the deployment default`);
  }
  return value;
}

export class ApiKeyStore {
  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        scopes TEXT NOT NULL,
        rate_limit_per_minute INTEGER,
        hourly_quota INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        rotated_at INTEGER,
        last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS api_keys_prefix ON api_keys(prefix);
      CREATE INDEX IF NOT EXISTS api_keys_tenant ON api_keys(tenant_id, created_at);
      CREATE TABLE IF NOT EXISTS api_key_usage (
        key_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        hour_bucket INTEGER NOT NULL,
        route TEXT NOT NULL,
        status INTEGER NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (key_id, hour_bucket, route, status)
      );
      CREATE INDEX IF NOT EXISTS api_key_usage_tenant ON api_key_usage(tenant_id, hour_bucket);
      CREATE TABLE IF NOT EXISTS api_key_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        key_id TEXT,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS api_key_audit_tenant ON api_key_audit(tenant_id, id);
    `);
  }

  private view(row: KeyRow, nowMs: number): ApiKeyView {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      name: row.name,
      prefix: `spk_${row.prefix}_…`,
      scopes: JSON.parse(row.scopes) as ApiKeyScope[],
      rate_limit_per_minute: row.rate_limit_per_minute,
      hourly_quota: row.hourly_quota,
      status: row.revoked_at !== null ? "revoked" : row.expires_at !== null && row.expires_at <= nowMs ? "expired" : "active",
      created_at: iso(row.created_at)!,
      expires_at: iso(row.expires_at),
      revoked_at: iso(row.revoked_at),
      rotated_at: iso(row.rotated_at),
      last_used_at: iso(row.last_used_at),
    };
  }

  private audit(tenantId: string, keyId: string | null, action: string, actor: string, detail: Record<string, unknown>, nowMs: number): void {
    this.db
      .prepare("INSERT INTO api_key_audit (tenant_id, key_id, action, actor, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(tenantId, keyId, action, actor, JSON.stringify(detail), nowMs);
  }

  /**
   * Mint a key. The plaintext is returned exactly once, here; only its
   * digest is kept, so it cannot be recovered or re-displayed later.
   */
  createKey(input: CreateApiKeyInput, actor: string, nowMs: number): { key: ApiKeyView; plaintext: string } {
    if (!TENANT_ID.test(input.tenantId)) {
      throw new ApiKeyError(400, "invalid_tenant", `tenant_id must match ${TENANT_ID}`);
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length < 1 || name.length > 128) {
      throw new ApiKeyError(400, "invalid_name", "name must be 1-128 characters");
    }
    const scopes = [...new Set(input.scopes ?? [])];
    if (scopes.length === 0 || scopes.some((scope) => !isApiKeyScope(scope))) {
      throw new ApiKeyError(400, "invalid_scopes", `scopes must be a non-empty subset of ${API_KEY_SCOPES.join(", ")}`);
    }
    const expiresAt = input.expiresAtMs ?? null;
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= nowMs)) {
      throw new ApiKeyError(400, "invalid_expiry", "expires_at must be a future timestamp");
    }
    const { prefix, plaintext } = mintSecret();
    const id = `key_${randomBytes(9).toString("hex")}`;
    this.db
      .prepare(
        `INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, scopes, rate_limit_per_minute, hourly_quota, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.tenantId,
        name,
        prefix,
        digest(plaintext),
        JSON.stringify(scopes),
        positiveLimit("rate_limit_per_minute", input.rateLimitPerMinute, MAX_RATE_LIMIT_PER_MINUTE),
        positiveLimit("hourly_quota", input.hourlyQuota, MAX_HOURLY_QUOTA),
        nowMs,
        expiresAt
      );
    this.audit(input.tenantId, id, "key.created", actor, { name, scopes }, nowMs);
    return { key: this.getKey(id, input.tenantId, nowMs)!, plaintext };
  }

  listKeys(tenantId: string, nowMs: number): ApiKeyView[] {
    const rows = this.db
      .prepare("SELECT * FROM api_keys WHERE tenant_id = ? ORDER BY created_at, id")
      .all(tenantId) as KeyRow[];
    return rows.map((row) => this.view(row, nowMs));
  }

  /** Tenant-scoped read: another tenant's key id reads as missing, never as forbidden. */
  getKey(id: string, tenantId: string | null, nowMs: number): ApiKeyView | undefined {
    const row = (
      tenantId === null
        ? this.db.prepare("SELECT * FROM api_keys WHERE id = ?").get(id)
        : this.db.prepare("SELECT * FROM api_keys WHERE id = ? AND tenant_id = ?").get(id, tenantId)
    ) as KeyRow | undefined;
    return row ? this.view(row, nowMs) : undefined;
  }

  /**
   * Replace a key's secret in place. The old plaintext stops working on the
   * next request; the id, scopes, limits and usage history carry over.
   */
  rotateKey(id: string, tenantId: string | null, actor: string, nowMs: number): { key: ApiKeyView; plaintext: string } {
    const existing = this.getKey(id, tenantId, nowMs);
    if (!existing) throw new ApiKeyError(404, "not_found", "api key not found");
    if (existing.status === "revoked") throw new ApiKeyError(409, "key_revoked", "a revoked key cannot be rotated; create a new key");
    const { prefix, plaintext } = mintSecret();
    this.db
      .prepare("UPDATE api_keys SET prefix = ?, key_hash = ?, rotated_at = ? WHERE id = ?")
      .run(prefix, digest(plaintext), nowMs, id);
    this.audit(existing.tenant_id, id, "key.rotated", actor, {}, nowMs);
    return { key: this.getKey(id, existing.tenant_id, nowMs)!, plaintext };
  }

  revokeKey(id: string, tenantId: string | null, actor: string, nowMs: number): ApiKeyView {
    const existing = this.getKey(id, tenantId, nowMs);
    if (!existing) throw new ApiKeyError(404, "not_found", "api key not found");
    if (existing.status !== "revoked") {
      this.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(nowMs, id);
      this.audit(existing.tenant_id, id, "key.revoked", actor, {}, nowMs);
    }
    return this.getKey(id, existing.tenant_id, nowMs)!;
  }

  /**
   * Resolve a presented key. Prefix lookup narrows to a handful of rows;
   * every candidate digest is compared in constant time, including a dummy
   * comparison when the prefix is unknown, so timing does not reveal which
   * prefixes exist.
   */
  authenticate(
    presented: string | undefined | null,
    nowMs: number
  ): { ok: true; principal: ApiKeyPrincipal } | { ok: false; reason: "invalid" | "revoked" | "expired" } {
    const match = typeof presented === "string" ? KEY_PATTERN.exec(presented.trim()) : null;
    if (!match) return { ok: false, reason: "invalid" };
    const presentedDigest = Buffer.from(digest(presented!.trim()), "hex");
    const rows = this.db.prepare("SELECT * FROM api_keys WHERE prefix = ?").all(match[1]) as KeyRow[];
    let found: KeyRow | undefined;
    if (rows.length === 0) {
      timingSafeEqual(presentedDigest, Buffer.alloc(32));
    }
    for (const row of rows) {
      if (timingSafeEqual(presentedDigest, Buffer.from(row.key_hash, "hex"))) found = row;
    }
    if (!found) return { ok: false, reason: "invalid" };
    if (found.revoked_at !== null) return { ok: false, reason: "revoked" };
    if (found.expires_at !== null && found.expires_at <= nowMs) return { ok: false, reason: "expired" };
    // Last-used is operational metadata, not worth a write per request:
    // refresh it at most once a minute per key.
    if (found.last_used_at === null || nowMs - found.last_used_at >= 60_000) {
      this.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(nowMs, found.id);
    }
    return {
      ok: true,
      principal: {
        keyId: found.id,
        tenantId: found.tenant_id,
        scopes: JSON.parse(found.scopes) as ApiKeyScope[],
        legacy: false,
        rateLimitPerMinute: found.rate_limit_per_minute,
        hourlyQuota: found.hourly_quota,
      },
    };
  }

  /** Persist one flushed metering batch, aggregated into hourly buckets. */
  recordUsage(rows: Array<{ keyId: string; tenantId: string; atMs: number; route: string; status: number; requests: number }>): void {
    if (rows.length === 0) return;
    const insert = this.db.prepare(
      `INSERT INTO api_key_usage (key_id, tenant_id, hour_bucket, route, status, requests)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(key_id, hour_bucket, route, status) DO UPDATE SET requests = requests + excluded.requests`
    );
    this.db.transaction(() => {
      for (const row of rows) {
        insert.run(row.keyId, row.tenantId, Math.floor(row.atMs / HOUR_MS) * HOUR_MS, row.route, row.status, row.requests);
      }
    })();
  }

  /** Requests already metered for a key in the current hour (quota seeding after a restart). */
  usageThisHour(keyId: string, nowMs: number): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(requests), 0) AS total FROM api_key_usage WHERE key_id = ? AND hour_bucket = ?")
      .get(keyId, Math.floor(nowMs / HOUR_MS) * HOUR_MS) as { total: number };
    return row.total;
  }

  queryUsage(opts: { tenantId: string; keyId?: string; fromMs?: number; toMs?: number }): UsageBucket[] {
    const clauses = ["tenant_id = ?"];
    const params: unknown[] = [opts.tenantId];
    if (opts.keyId) {
      clauses.push("key_id = ?");
      params.push(opts.keyId);
    }
    if (opts.fromMs !== undefined) {
      clauses.push("hour_bucket >= ?");
      params.push(Math.floor(opts.fromMs / HOUR_MS) * HOUR_MS);
    }
    if (opts.toMs !== undefined) {
      clauses.push("hour_bucket <= ?");
      params.push(Math.floor(opts.toMs / HOUR_MS) * HOUR_MS);
    }
    const rows = this.db
      .prepare(
        `SELECT key_id, tenant_id, hour_bucket, route, status, requests FROM api_key_usage
         WHERE ${clauses.join(" AND ")} ORDER BY hour_bucket, key_id, route, status LIMIT 5000`
      )
      .all(...params) as Array<{ key_id: string; tenant_id: string; hour_bucket: number; route: string; status: number; requests: number }>;
    return rows.map((row) => ({
      key_id: row.key_id,
      tenant_id: row.tenant_id,
      hour: new Date(row.hour_bucket).toISOString(),
      route: row.route,
      status: row.status,
      requests: row.requests,
    }));
  }

  listAudit(tenantId: string, limit = 100): AuditEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM api_key_audit WHERE tenant_id = ? ORDER BY id DESC LIMIT ?")
      .all(tenantId, Math.min(500, Math.max(1, limit))) as Array<{
      id: number;
      tenant_id: string;
      key_id: string | null;
      action: string;
      actor: string;
      detail: string;
      created_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      tenant_id: row.tenant_id,
      key_id: row.key_id,
      action: row.action,
      actor: row.actor,
      detail: JSON.parse(row.detail) as Record<string, unknown>,
      created_at: new Date(row.created_at).toISOString(),
    }));
  }
}

interface MeterEvent {
  keyId: string;
  tenantId: string;
  atMs: number;
  route: string;
  status: number;
}

/**
 * Bounded, non-blocking usage metering. `record` only appends to an
 * in-memory buffer — it never touches SQLite on the request path — and a
 * timer (plus every usage query) flushes the buffer in one transaction.
 * When the buffer is full, events are dropped and counted rather than
 * slowing or failing the read path; the drop count is reported with usage
 * so under-counting is visible, never silent.
 */
export class UsageMeter {
  private buffer: MeterEvent[] = [];
  private timer: NodeJS.Timeout | undefined;
  dropped = 0;

  constructor(
    private readonly store: ApiKeyStore,
    private readonly capacity = 10_000,
    flushIntervalMs = 5_000
  ) {
    if (flushIntervalMs > 0) {
      this.timer = setInterval(() => this.flush(), flushIntervalMs);
      this.timer.unref();
    }
  }

  record(event: MeterEvent): void {
    if (this.buffer.length >= this.capacity) {
      this.dropped += 1;
      return;
    }
    this.buffer.push(event);
  }

  get buffered(): number {
    return this.buffer.length;
  }

  flush(): void {
    if (this.buffer.length === 0) return;
    const events = this.buffer;
    this.buffer = [];
    const aggregated = new Map<string, MeterEvent & { requests: number }>();
    for (const event of events) {
      const hour = Math.floor(event.atMs / HOUR_MS) * HOUR_MS;
      const id = `${event.keyId}|${hour}|${event.route}|${event.status}`;
      const existing = aggregated.get(id);
      if (existing) existing.requests += 1;
      else aggregated.set(id, { ...event, requests: 1 });
    }
    try {
      this.store.recordUsage([...aggregated.values()]);
    } catch {
      // Metering must never fail the read path; a lost batch is counted as
      // dropped so the gap stays visible in usage responses.
      this.dropped += events.length;
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.flush();
  }
}
