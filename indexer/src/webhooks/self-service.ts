import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import type { Principal } from "./tenants.js";
import { SecretCipher, secretContext } from "./secrets.js";
import { SubscriptionError, type WebhookSubscriptionRegistry } from "./registry.js";
import { DEFAULT_ROTATION_OVERLAP_MS, type WebhookStore } from "./store.js";
import type { WebhookDispatcher } from "./dispatcher.js";
import type { WebhookAttemptRecord } from "./types.js";

export type SigningKeyStatus = "active" | "rotating" | "revoked";

export interface WebhookSigningKeyView {
  key_id: string;
  endpoint_id: string;
  tenant_id: string;
  label: string | null;
  fingerprint: string;
  status: SigningKeyStatus;
  overlap_expires_at: number | null;
  created_at: string;
  revoked_at: string | null;
}

export interface WebhookSigningKeyCreated extends WebhookSigningKeyView {
  /** Plaintext signing secret returned exactly once at creation/rotation. */
  secret: string;
}

export type SelfServiceAuditAction =
  | "key_create"
  | "key_rotate"
  | "key_revoke"
  | "test_fire"
  | "delivery_replay";

export interface WebhookAuditEntry {
  id: string;
  action: SelfServiceAuditAction;
  actor: string;
  tenant_id: string;
  endpoint_id: string;
  key_id: string | null;
  delivery_id: string | null;
  event_id: string | null;
  timestamp: string;
  metadata: Record<string, unknown>;
}

export interface DeliveryInspectorItem {
  delivery_id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  stream_id: string | null;
  outcome: "pending" | "delivered" | "failed" | "dead_letter";
  status_code: number | null;
  latency_ms: number | null;
  response_snippet: string | null;
  next_retry_at: number | null;
  dead_letter: boolean;
  attempt_count: number;
  attempts: WebhookAttemptRecord[];
  created_at: string;
  completed_at: string | null;
}

export interface TestFireResult {
  success: boolean;
  delivery_id?: string;
  event_id?: string;
  key_id?: string;
  key_fingerprint?: string;
  status_code?: number;
  error?: string;
}

export interface WebhookSelfServiceOptions {
  db: Database.Database;
  store: WebhookStore;
  registry: WebhookSubscriptionRegistry;
  dispatcher?: WebhookDispatcher;
  cipher?: SecretCipher | null;
  now?: () => number;
  /** Max test-fire calls per endpoint per window. Default: 10 per 60s. */
  testFireRateLimit?: { maxRequests: number; windowMs: number };
}

interface SigningKeyRow {
  key_id: string;
  endpoint_id: string;
  tenant_id: string;
  label: string | null;
  secret_encrypted: string;
  fingerprint: string;
  status: SigningKeyStatus;
  overlap_expires_at: number | null;
  created_at: string;
  revoked_at: string | null;
}

interface DeliveryRow {
  id: string;
  endpoint_id: string;
  event_id: string;
  stream_id: string | null;
  event_type: string;
  attempt: number;
  status: "pending" | "delivered" | "failed" | "dead_letter";
  status_code: number | null;
  error: string | null;
  next_retry_at: number;
  history: string;
  created_at: string;
  completed_at: string | null;
}

export class WebhookSelfService {
  private readonly db: Database.Database;
  private readonly store: WebhookStore;
  private readonly registry: WebhookSubscriptionRegistry;
  private readonly dispatcher?: WebhookDispatcher;
  private readonly cipher: SecretCipher | null;
  private readonly now: () => number;
  private readonly testFireLimit: { maxRequests: number; windowMs: number };
  private readonly testFireTimestamps = new Map<string, number[]>();

  constructor(options: WebhookSelfServiceOptions) {
    this.db = options.db;
    this.store = options.store;
    this.registry = options.registry;
    this.dispatcher = options.dispatcher;
    this.cipher = options.cipher ?? null;
    this.now = options.now ?? Date.now;
    this.testFireLimit = options.testFireRateLimit ?? { maxRequests: 10, windowMs: 60_000 };
    this.initTables();
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_signing_keys (
        key_id TEXT PRIMARY KEY,
        endpoint_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        label TEXT,
        secret_encrypted TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        overlap_expires_at INTEGER,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_signing_keys_endpoint
        ON webhook_signing_keys(endpoint_id, status);

      CREATE TABLE IF NOT EXISTS webhook_self_service_audit (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        key_id TEXT,
        delivery_id TEXT,
        event_id TEXT,
        timestamp TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_self_service_audit_tenant
        ON webhook_self_service_audit(tenant_id, timestamp DESC);
    `);
  }

  private seal(secret: string, tenantId: string, endpointId: string): string {
    return this.cipher ? this.cipher.encrypt(secret, secretContext(tenantId, endpointId)) : secret;
  }

  private unseal(stored: string, tenantId: string, endpointId: string): string {
    return this.cipher ? this.cipher.decrypt(stored, secretContext(tenantId, endpointId)) : stored;
  }

  private toKeyView(row: SigningKeyRow): WebhookSigningKeyView {
    return {
      key_id: row.key_id,
      endpoint_id: row.endpoint_id,
      tenant_id: row.tenant_id,
      label: row.label,
      fingerprint: row.fingerprint,
      status: row.status,
      overlap_expires_at: row.overlap_expires_at,
      created_at: row.created_at,
      revoked_at: row.revoked_at,
    };
  }

  /** Ensures an existing endpoint created via registry has its initial signing key indexed. */
  private ensureInitialKey(tenantId: string, endpointId: string): void {
    const count = (
      this.db
        .prepare("SELECT COUNT(*) as c FROM webhook_signing_keys WHERE endpoint_id = ?")
        .get(endpointId) as { c: number }
    ).c;
    if (count > 0) return;

    const endpoint = this.store.getEndpointForTenant(endpointId, tenantId);
    if (!endpoint) return;
    const keyId = `wkey_${randomBytes(8).toString("hex")}`;
    const fingerprint = endpoint.secret_fingerprint ?? SecretCipher.fingerprint(endpoint.secret);
    this.db
      .prepare(
        `INSERT INTO webhook_signing_keys
          (key_id, endpoint_id, tenant_id, label, secret_encrypted, fingerprint, status, overlap_expires_at, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, NULL)`,
      )
      .run(
        keyId,
        endpointId,
        tenantId,
        "primary",
        this.seal(endpoint.secret, tenantId, endpointId),
        fingerprint,
        endpoint.created_at,
      );
  }

  private expireOverlaps(endpointId: string, nowMs: number): void {
    this.db
      .prepare(
        `UPDATE webhook_signing_keys
         SET status = 'revoked', revoked_at = ?
         WHERE endpoint_id = ? AND status = 'rotating'
           AND overlap_expires_at IS NOT NULL AND overlap_expires_at <= ?`,
      )
      .run(new Date(nowMs).toISOString(), endpointId, nowMs);
  }

  /** Synchronizes the endpoint's active + previous secret columns in webhook_endpoints for the dispatcher. */
  private syncEndpointSecrets(tenantId: string, endpointId: string, nowMs: number): void {
    this.expireOverlaps(endpointId, nowMs);
    const activeRows = this.db
      .prepare(
        `SELECT * FROM webhook_signing_keys
         WHERE endpoint_id = ? AND tenant_id = ? AND status IN ('active', 'rotating')
         ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at DESC`,
      )
      .all(endpointId, tenantId) as SigningKeyRow[];

    const primary = activeRows[0];
    const secondary = activeRows[1];

    if (!primary) return;

    const primaryPlain = this.unseal(primary.secret_encrypted, tenantId, endpointId);
    const secondaryPlain = secondary
      ? this.unseal(secondary.secret_encrypted, tenantId, endpointId)
      : null;

    this.db
      .prepare(
        `UPDATE webhook_endpoints
         SET secret = ?,
             secret_fingerprint = ?,
             previous_secret = ?,
             previous_secret_fingerprint = ?,
             previous_secret_expires_at = ?,
             status = 'active',
             updated_at = ?
         WHERE id = ? AND tenant_id = ?`,
      )
      .run(
        this.seal(primaryPlain, tenantId, endpointId),
        primary.fingerprint,
        secondaryPlain ? this.seal(secondaryPlain, tenantId, endpointId) : null,
        secondary ? secondary.fingerprint : null,
        secondary?.overlap_expires_at ?? null,
        new Date(nowMs).toISOString(),
        endpointId,
        tenantId,
      );
  }

  private recordAudit(
    action: SelfServiceAuditAction,
    principal: Principal,
    endpointId: string,
    fields: {
      keyId?: string | null;
      deliveryId?: string | null;
      eventId?: string | null;
      metadata?: Record<string, unknown>;
    } = {},
  ): void {
    const id = `aud_${randomBytes(8).toString("hex")}`;
    const timestamp = new Date(this.now()).toISOString();
    // Strip any accidental secret fields from metadata before persisting
    const safeMeta: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields.metadata ?? {})) {
      if (k.toLowerCase().includes("secret")) continue;
      safeMeta[k] = v;
    }

    this.db
      .prepare(
        `INSERT INTO webhook_self_service_audit
          (id, action, actor, tenant_id, endpoint_id, key_id, delivery_id, event_id, timestamp, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        action,
        principal.keyId,
        principal.tenantId,
        endpointId,
        fields.keyId ?? null,
        fields.deliveryId ?? null,
        fields.eventId ?? null,
        timestamp,
        JSON.stringify(safeMeta),
      );
  }

  listKeys(principal: Principal, endpointId: string): WebhookSigningKeyView[] {
    this.registry.get(principal, endpointId);
    this.ensureInitialKey(principal.tenantId, endpointId);
    this.expireOverlaps(endpointId, this.now());

    const rows = this.db
      .prepare(
        `SELECT * FROM webhook_signing_keys
         WHERE endpoint_id = ? AND tenant_id = ?
         ORDER BY created_at DESC`,
      )
      .all(endpointId, principal.tenantId) as SigningKeyRow[];

    return rows.map((r) => this.toKeyView(r));
  }

  createKey(principal: Principal, endpointId: string, label?: string): WebhookSigningKeyCreated {
    this.registry.get(principal, endpointId);
    this.ensureInitialKey(principal.tenantId, endpointId);

    const nowMs = this.now();
    const keyId = `wkey_${randomBytes(8).toString("hex")}`;
    const secret = SecretCipher.generateSecret();
    const fingerprint = SecretCipher.fingerprint(secret);
    const createdAt = new Date(nowMs).toISOString();

    this.db
      .prepare(
        `INSERT INTO webhook_signing_keys
          (key_id, endpoint_id, tenant_id, label, secret_encrypted, fingerprint, status, overlap_expires_at, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, NULL)`,
      )
      .run(
        keyId,
        endpointId,
        principal.tenantId,
        label?.trim() || null,
        this.seal(secret, principal.tenantId, endpointId),
        fingerprint,
        createdAt,
      );

    this.syncEndpointSecrets(principal.tenantId, endpointId, nowMs);
    this.recordAudit("key_create", principal, endpointId, {
      keyId,
      metadata: { fingerprint, label: label?.trim() || null },
    });

    return {
      key_id: keyId,
      endpoint_id: endpointId,
      tenant_id: principal.tenantId,
      label: label?.trim() || null,
      fingerprint,
      status: "active",
      overlap_expires_at: null,
      created_at: createdAt,
      revoked_at: null,
      secret,
    };
  }

  rotateKey(
    principal: Principal,
    endpointId: string,
    overlapSeconds?: number,
    label?: string,
  ): {
    new_key: WebhookSigningKeyCreated;
    previous_key_ids: string[];
    overlap_expires_at: number;
  } {
    this.registry.get(principal, endpointId);
    this.ensureInitialKey(principal.tenantId, endpointId);

    const nowMs = this.now();
    const overlapMs =
      overlapSeconds !== undefined && Number.isFinite(overlapSeconds) && overlapSeconds >= 0
        ? Math.min(overlapSeconds * 1000, 7 * 24 * 60 * 60 * 1000)
        : DEFAULT_ROTATION_OVERLAP_MS;
    const overlapExpiresAt = nowMs + overlapMs;

    const activeRows = this.db
      .prepare(
        `SELECT key_id FROM webhook_signing_keys
         WHERE endpoint_id = ? AND tenant_id = ? AND status = 'active'`,
      )
      .all(endpointId, principal.tenantId) as Array<{ key_id: string }>;

    const previousKeyIds = activeRows.map((r) => r.key_id);

    if (overlapMs === 0) {
      this.db
        .prepare(
          `UPDATE webhook_signing_keys
           SET status = 'revoked', revoked_at = ?, overlap_expires_at = ?
           WHERE endpoint_id = ? AND tenant_id = ? AND status = 'active'`,
        )
        .run(new Date(nowMs).toISOString(), overlapExpiresAt, endpointId, principal.tenantId);
    } else {
      this.db
        .prepare(
          `UPDATE webhook_signing_keys
           SET status = 'rotating', overlap_expires_at = ?
           WHERE endpoint_id = ? AND tenant_id = ? AND status = 'active'`,
        )
        .run(overlapExpiresAt, endpointId, principal.tenantId);
    }

    const keyId = `wkey_${randomBytes(8).toString("hex")}`;
    const secret = SecretCipher.generateSecret();
    const fingerprint = SecretCipher.fingerprint(secret);
    const createdAt = new Date(nowMs).toISOString();

    this.db
      .prepare(
        `INSERT INTO webhook_signing_keys
          (key_id, endpoint_id, tenant_id, label, secret_encrypted, fingerprint, status, overlap_expires_at, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, NULL)`,
      )
      .run(
        keyId,
        endpointId,
        principal.tenantId,
        label?.trim() || null,
        this.seal(secret, principal.tenantId, endpointId),
        fingerprint,
        createdAt,
      );

    this.syncEndpointSecrets(principal.tenantId, endpointId, nowMs);
    this.recordAudit("key_rotate", principal, endpointId, {
      keyId,
      metadata: {
        fingerprint,
        previous_key_ids: previousKeyIds,
        overlap_expires_at: overlapExpiresAt,
      },
    });

    return {
      new_key: {
        key_id: keyId,
        endpoint_id: endpointId,
        tenant_id: principal.tenantId,
        label: label?.trim() || null,
        fingerprint,
        status: "active",
        overlap_expires_at: null,
        created_at: createdAt,
        revoked_at: null,
        secret,
      },
      previous_key_ids: previousKeyIds,
      overlap_expires_at: overlapExpiresAt,
    };
  }

  revokeKey(principal: Principal, endpointId: string, keyId: string): WebhookSigningKeyView {
    this.registry.get(principal, endpointId);
    this.ensureInitialKey(principal.tenantId, endpointId);

    const row = this.db
      .prepare(
        `SELECT * FROM webhook_signing_keys
         WHERE key_id = ? AND endpoint_id = ? AND tenant_id = ?`,
      )
      .get(keyId, endpointId, principal.tenantId) as SigningKeyRow | undefined;

    if (!row) {
      throw new SubscriptionError("not_found", `signing key '${keyId}' not found`, {
        key_id: keyId,
        endpoint_id: endpointId,
      });
    }

    const nowMs = this.now();
    const revokedAt = new Date(nowMs).toISOString();

    this.db
      .prepare(
        `UPDATE webhook_signing_keys
         SET status = 'revoked', revoked_at = ?, overlap_expires_at = NULL
         WHERE key_id = ?`,
      )
      .run(revokedAt, keyId);

    // Clear previous_secret if no rotating/active secondary remains
    const remaining = this.db
      .prepare(
        `SELECT * FROM webhook_signing_keys
         WHERE endpoint_id = ? AND tenant_id = ? AND status IN ('active', 'rotating')
         ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at DESC`,
      )
      .all(endpointId, principal.tenantId) as SigningKeyRow[];

    if (remaining.length > 0) {
      this.syncEndpointSecrets(principal.tenantId, endpointId, nowMs);
    } else {
      // All keys revoked: the revoked secret must stop signing immediately.
      // Rotate the endpoint secret to a random sentinel nobody holds, clear
      // the overlap secret, and disable the endpoint so the dispatcher and
      // delivery queue skip it entirely. Minting a new key (create/rotate)
      // re-enables it via syncEndpointSecrets.
      const sentinel = SecretCipher.generateSecret();
      this.db
        .prepare(
          `UPDATE webhook_endpoints
           SET secret = ?,
               secret_fingerprint = ?,
               previous_secret = NULL,
               previous_secret_fingerprint = NULL,
               previous_secret_expires_at = NULL,
               status = 'disabled',
               updated_at = ?
           WHERE id = ? AND tenant_id = ?`,
        )
        .run(
          this.seal(sentinel, principal.tenantId, endpointId),
          SecretCipher.fingerprint(sentinel),
          revokedAt,
          endpointId,
          principal.tenantId,
        );
    }

    this.recordAudit("key_revoke", principal, endpointId, {
      keyId,
      metadata: { fingerprint: row.fingerprint },
    });

    return {
      ...this.toKeyView(row),
      status: "revoked",
      overlap_expires_at: null,
      revoked_at: revokedAt,
    };
  }

  async testFire(
    principal: Principal,
    endpointId: string,
    options: { keyId?: string } = {},
  ): Promise<TestFireResult> {
    this.registry.get(principal, endpointId);
    this.ensureInitialKey(principal.tenantId, endpointId);

    if (!this.dispatcher) {
      throw new SubscriptionError("forbidden", "Webhook dispatcher is not configured");
    }

    // Per-endpoint rate limit to prevent SSRF/open-relay abuse
    const nowMs = this.now();
    const windowStart = nowMs - this.testFireLimit.windowMs;
    const recent = (this.testFireTimestamps.get(endpointId) ?? []).filter((t) => t > windowStart);
    if (recent.length >= this.testFireLimit.maxRequests) {
      throw new SubscriptionError(
        "quota_rotations",
        `test-fire rate limit exceeded (max ${this.testFireLimit.maxRequests} per ${Math.round(this.testFireLimit.windowMs / 1000)}s)`,
        { endpoint_id: endpointId },
      );
    }
    recent.push(nowMs);
    this.testFireTimestamps.set(endpointId, recent);

    let selectedKey: SigningKeyRow | undefined;
    if (options.keyId) {
      this.expireOverlaps(endpointId, nowMs);
      selectedKey = this.db
        .prepare(
          `SELECT * FROM webhook_signing_keys
           WHERE key_id = ? AND endpoint_id = ? AND tenant_id = ?`,
        )
        .get(options.keyId, endpointId, principal.tenantId) as SigningKeyRow | undefined;

      if (!selectedKey) {
        throw new SubscriptionError("not_found", `signing key '${options.keyId}' not found`, {
          key_id: options.keyId,
        });
      }
      if (selectedKey.status === "revoked") {
        throw new SubscriptionError(
          "invalid_secret",
          `signing key '${options.keyId}' is revoked and cannot sign test events`,
          { key_id: options.keyId },
        );
      }
    }

    if (!selectedKey) {
      this.expireOverlaps(endpointId, nowMs);
      const usable = this.db
        .prepare(
          `SELECT COUNT(*) as c FROM webhook_signing_keys
           WHERE endpoint_id = ? AND tenant_id = ? AND status IN ('active', 'rotating')`,
        )
        .get(endpointId, principal.tenantId) as { c: number };
      if (usable.c === 0) {
        throw new SubscriptionError(
          "invalid_secret",
          "all signing keys for this endpoint are revoked; mint a new key before test-firing",
          { endpoint_id: endpointId },
        );
      }
    }

    const outcome = await this.dispatcher.testFireEndpoint(endpointId);

    this.recordAudit("test_fire", principal, endpointId, {
      keyId: selectedKey?.key_id ?? null,
      deliveryId: outcome.deliveryId ?? null,
      metadata: {
        success: outcome.success,
        status_code: outcome.statusCode ?? null,
        key_fingerprint: selectedKey?.fingerprint ?? null,
      },
    });

    return {
      success: outcome.success,
      delivery_id: outcome.deliveryId,
      key_id: selectedKey?.key_id,
      key_fingerprint: selectedKey?.fingerprint,
      status_code: outcome.statusCode,
      error: outcome.error,
    };
  }

  inspectDeliveries(
    principal: Principal,
    endpointId: string,
    options: { eventId?: string; limit?: number } = {},
  ): DeliveryInspectorItem[] {
    this.registry.get(principal, endpointId);
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));

    const rows = options.eventId
      ? (this.db
          .prepare(
            `SELECT * FROM webhook_deliveries
             WHERE endpoint_id = ? AND event_id = ?
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(endpointId, options.eventId, limit) as DeliveryRow[])
      : (this.db
          .prepare(
            `SELECT * FROM webhook_deliveries
             WHERE endpoint_id = ?
             ORDER BY created_at DESC LIMIT ?`,
          )
          .all(endpointId, limit) as DeliveryRow[]);

    return rows.map((row) => {
      let attempts: WebhookAttemptRecord[] = [];
      try {
        attempts = JSON.parse(row.history || "[]") as WebhookAttemptRecord[];
      } catch {
        attempts = [];
      }
      const lastAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : undefined;
      return {
        delivery_id: row.id,
        endpoint_id: row.endpoint_id,
        event_id: row.event_id,
        event_type: row.event_type,
        stream_id: row.stream_id,
        outcome: row.status,
        status_code: row.status_code ?? lastAttempt?.status_code ?? null,
        latency_ms: lastAttempt?.duration_ms ?? null,
        response_snippet: row.error ? row.error.slice(0, 200) : null,
        next_retry_at: row.status === "pending" || row.status === "failed" ? row.next_retry_at : null,
        dead_letter: row.status === "dead_letter",
        attempt_count: attempts.length || row.attempt,
        attempts,
        created_at: row.created_at,
        completed_at: row.completed_at,
      };
    });
  }

  /**
   * Manually replays a failed/dead-lettered delivery without duplicating its logical event_id.
   */
  replayDelivery(
    principal: Principal,
    deliveryId: string,
  ): { ok: true; delivery_id: string; event_id: string; replayed: true } {
    const row = this.db
      .prepare("SELECT * FROM webhook_deliveries WHERE id = ?")
      .get(deliveryId) as DeliveryRow | undefined;

    if (!row) {
      throw new SubscriptionError("not_found", `delivery '${deliveryId}' not found`, {
        delivery_id: deliveryId,
      });
    }

    // Enforce tenant isolation via registry ownership check
    this.registry.get(principal, row.endpoint_id);

    const nowMs = this.now();
    this.db
      .prepare(
        `UPDATE webhook_deliveries
         SET status = 'pending', next_retry_at = ?, completed_at = NULL
         WHERE id = ?`,
      )
      .run(nowMs, deliveryId);

    this.db
      .prepare(
        `UPDATE webhook_dead_letter
         SET replayed_at = ?
         WHERE delivery_id = ?`,
      )
      .run(new Date(nowMs).toISOString(), deliveryId);

    this.recordAudit("delivery_replay", principal, row.endpoint_id, {
      deliveryId,
      eventId: row.event_id,
      metadata: { previous_status: row.status },
    });

    return {
      ok: true,
      delivery_id: deliveryId,
      event_id: row.event_id,
      replayed: true,
    };
  }

  listAuditLogs(principal: Principal, limit = 50): WebhookAuditEntry[] {
    const bounded = Math.min(200, Math.max(1, limit));
    const rows = this.db
      .prepare(
        `SELECT * FROM webhook_self_service_audit
         WHERE tenant_id = ?
         ORDER BY timestamp DESC LIMIT ?`,
      )
      .all(principal.tenantId, bounded) as Array<{
      id: string;
      action: SelfServiceAuditAction;
      actor: string;
      tenant_id: string;
      endpoint_id: string;
      key_id: string | null;
      delivery_id: string | null;
      event_id: string | null;
      timestamp: string;
      metadata: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      actor: r.actor,
      tenant_id: r.tenant_id,
      endpoint_id: r.endpoint_id,
      key_id: r.key_id,
      delivery_id: r.delivery_id,
      event_id: r.event_id,
      timestamp: r.timestamp,
      metadata: JSON.parse(r.metadata || "{}") as Record<string, unknown>,
    }));
  }
}

