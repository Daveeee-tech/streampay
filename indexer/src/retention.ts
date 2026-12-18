import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

export type DataClass =
  | "telemetry"
  | "webhook_logs"
  | "notification_endpoints"
  | "export_artifacts";

export interface DataClassInventoryEntry {
  dataClass: DataClass;
  action: "redact" | "erase";
  stores: {
    indexerDb: string[];
    frontendStorage: string[];
    logs: string[];
  };
  defaultRetentionDays: number;
  minRetentionDays: number;
  description: string;
}

export const DATA_CLASS_INVENTORY: readonly DataClassInventoryEntry[] = [
  {
    dataClass: "telemetry",
    action: "redact",
    stores: {
      indexerDb: ["events.trace_id", "events.span_id"],
      frontendStorage: [
        "localStorage:streampay:telemetryConsent",
        "in-memory:traceCorrelationRegistry",
      ],
      logs: ["OTLP span exports (sanitized via privacy.ts)"],
    },
    defaultRetentionDays: 30,
    minRetentionDays: 1,
    description:
      "Offchain OpenTelemetry trace/span correlation IDs. Redacted to NULL after retention window while preserving onchain event projections.",
  },
  {
    dataClass: "webhook_logs",
    action: "erase",
    stores: {
      indexerDb: [
        "webhook_deliveries (completed/failed/dead)",
        "webhook_dead_letter",
        "webhook_secret_rotations (expired)",
      ],
      frontendStorage: [],
      logs: ["webhook dispatcher delivery logs"],
    },
    defaultRetentionDays: 90,
    minRetentionDays: 7,
    description:
      "Offchain webhook delivery attempts, dead-letter records, and expired secret rotation metadata.",
  },
  {
    dataClass: "notification_endpoints",
    action: "erase",
    stores: {
      indexerDb: [
        "webhook_endpoints (disabled/inactive)",
        "outbox_consumers (disabled)",
      ],
      frontendStorage: ["localStorage:notificationPreferences"],
      logs: ["masked endpoint URLs in telemetry"],
    },
    defaultRetentionDays: 180,
    minRetentionDays: 7,
    description:
      "Disabled or revoked offchain webhook endpoints and pull/push outbox consumer registrations.",
  },
  {
    dataClass: "export_artifacts",
    action: "erase",
    stores: {
      indexerDb: ["export_artifacts"],
      frontendStorage: ["localStorage:streampay:*:streamIds (user-clearable cache)"],
      logs: ["audit export manifest generation logs"],
    },
    defaultRetentionDays: 30,
    minRetentionDays: 1,
    description:
      "Generated offchain audit/tax-lot export artifacts and manifests.",
  },
] as const;

export interface RetentionConfig {
  telemetryDays: number;
  webhookLogsDays: number;
  notificationEndpointsDays: number;
  exportArtifactsDays: number;
}

export const MIN_RETENTION_DAYS: Record<DataClass, number> = {
  telemetry: 1,
  webhook_logs: 7,
  notification_endpoints: 7,
  export_artifacts: 1,
};

export const DEFAULT_RETENTION_CONFIG: RetentionConfig = {
  telemetryDays: 30,
  webhookLogsDays: 90,
  notificationEndpointsDays: 180,
  exportArtifactsDays: 30,
};

export class RetentionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetentionConfigError";
  }
}

export function validateRetentionConfig(config: RetentionConfig): RetentionConfig {
  const checks: Array<[DataClass, number, string]> = [
    ["telemetry", config.telemetryDays, "telemetryDays"],
    ["webhook_logs", config.webhookLogsDays, "webhookLogsDays"],
    ["notification_endpoints", config.notificationEndpointsDays, "notificationEndpointsDays"],
    ["export_artifacts", config.exportArtifactsDays, "exportArtifactsDays"],
  ];

  for (const [dataClass, days, field] of checks) {
    const min = MIN_RETENTION_DAYS[dataClass];
    if (typeof days !== "number" || !Number.isFinite(days) || !Number.isInteger(days)) {
      throw new RetentionConfigError(`${field} must be a finite integer`);
    }
    if (days < min) {
      throw new RetentionConfigError(
        `${field} (${days}) is below the documented minimum of ${min} day(s) for ${dataClass}`
      );
    }
  }

  return { ...config };
}

export const RETENTION_ENV = {
  enabled: "RETENTION_SCHEDULER_ENABLED",
  intervalMs: "RETENTION_INTERVAL_MS",
  runOnStart: "RETENTION_RUN_ON_START",
  telemetryDays: "RETENTION_TELEMETRY_DAYS",
  webhookLogsDays: "RETENTION_WEBHOOK_LOGS_DAYS",
  notificationEndpointsDays: "RETENTION_NOTIFICATION_ENDPOINTS_DAYS",
  exportArtifactsDays: "RETENTION_EXPORT_ARTIFACTS_DAYS",
} as const;

export const DEFAULT_RETENTION_INTERVAL_MS = 3_600_000;
/** A destructive sweep more often than once a minute is a misconfiguration, not a policy. */
export const MIN_RETENTION_INTERVAL_MS = 60_000;

export interface RetentionSchedulerConfig {
  enabled: boolean;
  intervalMs: number;
  runOnStart: boolean;
  config: RetentionConfig;
}

function envFlag(env: Record<string, string | undefined>, name: string, def: boolean): boolean {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return def;
  if (raw === "1" || raw.toLowerCase() === "true") return true;
  if (raw === "0" || raw.toLowerCase() === "false") return false;
  throw new RetentionConfigError(`${name} must be 1/0 (or true/false), got ${JSON.stringify(raw)}`);
}

function envDays(env: Record<string, string | undefined>, name: string, def: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return def;
  if (!/^\d+$/.test(raw)) {
    throw new RetentionConfigError(`${name} must be a positive integer number of days`);
  }
  return Number(raw);
}

/**
 * Retention configuration from the environment, validated fail-closed:
 * any malformed value throws at boot instead of silently falling back to
 * defaults for a destructive job. The scheduler is on by default (that is
 * the point of a retention policy) with the documented default windows;
 * set RETENTION_SCHEDULER_ENABLED=0 to disable the automatic sweep while
 * keeping the operator routes.
 */
export function retentionConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): RetentionSchedulerConfig {
  const intervalRaw = env[RETENTION_ENV.intervalMs]?.trim();
  let intervalMs = DEFAULT_RETENTION_INTERVAL_MS;
  if (intervalRaw !== undefined && intervalRaw !== "") {
    if (!/^\d+$/.test(intervalRaw)) {
      throw new RetentionConfigError(`${RETENTION_ENV.intervalMs} must be a positive integer`);
    }
    intervalMs = Number(intervalRaw);
    if (intervalMs < MIN_RETENTION_INTERVAL_MS) {
      throw new RetentionConfigError(
        `${RETENTION_ENV.intervalMs} (${intervalMs}) is below the minimum of ${MIN_RETENTION_INTERVAL_MS}ms`
      );
    }
  }
  const config = validateRetentionConfig({
    telemetryDays: envDays(env, RETENTION_ENV.telemetryDays, DEFAULT_RETENTION_CONFIG.telemetryDays),
    webhookLogsDays: envDays(env, RETENTION_ENV.webhookLogsDays, DEFAULT_RETENTION_CONFIG.webhookLogsDays),
    notificationEndpointsDays: envDays(
      env,
      RETENTION_ENV.notificationEndpointsDays,
      DEFAULT_RETENTION_CONFIG.notificationEndpointsDays
    ),
    exportArtifactsDays: envDays(
      env,
      RETENTION_ENV.exportArtifactsDays,
      DEFAULT_RETENTION_CONFIG.exportArtifactsDays
    ),
  });
  return {
    enabled: envFlag(env, RETENTION_ENV.enabled, true),
    intervalMs,
    runOnStart: envFlag(env, RETENTION_ENV.runOnStart, true),
    config,
  };
}

export interface RetentionCounts {
  telemetry: number;
  webhook_logs: number;
  notification_endpoints: number;
  export_artifacts: number;
}

/** Who/what initiated a retention action. Destructive runs are always audited with both. */
export type RetentionTrigger = "manual" | "scheduler";
export type RetentionAuditAction = "run" | "config_update";

export interface RetentionRunReport {
  runId: string;
  executedAt: string;
  dryRun: boolean;
  trigger: RetentionTrigger;
  /** Operator key id for manual runs, "system" for the scheduler; never a secret. */
  actor: string;
  counts: RetentionCounts;
  totalAffected: number;
  config: RetentionConfig;
}

export interface RetentionAuditEntry {
  id: string;
  executedAt: string;
  dryRun: boolean;
  action: RetentionAuditAction;
  trigger: RetentionTrigger;
  actor: string;
  counts: RetentionCounts;
  totalAffected: number;
  config: RetentionConfig;
}

export interface RetentionOperatorReport {
  inventory: readonly DataClassInventoryEntry[];
  config: RetentionConfig;
  pendingDryRun: RetentionRunReport;
  recentRuns: RetentionAuditEntry[];
  onchainImmutabilityNotice: string;
}

export interface ExportArtifactInput {
  id: string;
  format: string;
  createdAt?: string;
  expiresAt?: string | null;
}

const MS_PER_DAY = 86_400_000;

function cutoffIso(now: Date, days: number): string {
  return new Date(now.getTime() - days * MS_PER_DAY).toISOString();
}

function tableExists(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return row !== undefined;
}

export class RetentionManager {
  private config: RetentionConfig;

  constructor(
    private readonly db: Database.Database,
    config: Partial<RetentionConfig> = {}
  ) {
    this.config = validateRetentionConfig({
      ...DEFAULT_RETENTION_CONFIG,
      ...config,
    });
    this.initTables();
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS retention_audit_log (
        id TEXT PRIMARY KEY,
        executed_at TEXT NOT NULL,
        dry_run INTEGER NOT NULL DEFAULT 0,
        counts_json TEXT NOT NULL,
        total_affected INTEGER NOT NULL,
        config_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_retention_audit_executed_at
        ON retention_audit_log(executed_at DESC);

      CREATE TABLE IF NOT EXISTS export_artifacts (
        id TEXT PRIMARY KEY,
        format TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_export_artifacts_created_at
        ON export_artifacts(created_at);
    `);
    // Audit attribution (actor/trigger/action) for databases created before
    // it existed; historical rows read back as manual runs by "unknown".
    const columns = this.db.pragma("table_info(retention_audit_log)") as Array<{ name: string }>;
    const have = new Set(columns.map((c) => c.name));
    if (!have.has("action")) {
      this.db.exec("ALTER TABLE retention_audit_log ADD COLUMN action TEXT NOT NULL DEFAULT 'run'");
    }
    if (!have.has("trigger")) {
      this.db.exec("ALTER TABLE retention_audit_log ADD COLUMN trigger TEXT NOT NULL DEFAULT 'manual'");
    }
    if (!have.has("actor")) {
      this.db.exec("ALTER TABLE retention_audit_log ADD COLUMN actor TEXT NOT NULL DEFAULT 'unknown'");
    }
  }

  getConfig(): RetentionConfig {
    return { ...this.config };
  }

  updateConfig(next: Partial<RetentionConfig>, actor = "unknown"): RetentionConfig {
    const updated = validateRetentionConfig({
      ...this.config,
      ...next,
    });
    // A config change decides what the next destructive run erases, so it
    // is audited with its actor exactly like a run (counts are zero: the
    // change itself erases nothing).
    this.db
      .prepare(
        `INSERT INTO retention_audit_log
           (id, executed_at, dry_run, action, trigger, actor, counts_json, total_affected, config_json)
         VALUES (?, ?, 0, 'config_update', 'manual', ?, ?, 0, ?)`
      )
      .run(
        randomUUID(),
        new Date().toISOString(),
        actor,
        JSON.stringify({ telemetry: 0, webhook_logs: 0, notification_endpoints: 0, export_artifacts: 0 }),
        JSON.stringify(updated)
      );
    this.config = updated;
    return this.getConfig();
  }

  registerExportArtifact(input: ExportArtifactInput): void {
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO export_artifacts (id, format, created_at, expires_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(input.id, input.format, createdAt, input.expiresAt ?? null);
  }

  run(
    options: { dryRun?: boolean; now?: Date; trigger?: RetentionTrigger; actor?: string } = {}
  ): RetentionRunReport {
    const dryRun = options.dryRun ?? false;
    const trigger: RetentionTrigger = options.trigger ?? "manual";
    const actor = options.actor ?? (trigger === "scheduler" ? "system" : "unknown");
    const now = options.now ?? new Date();
    const runId = randomUUID();
    const executedAt = now.toISOString();
    const configSnapshot = this.getConfig();

    const execute = (): RetentionCounts => {
      const telemetryCutoff = cutoffIso(now, configSnapshot.telemetryDays);
      const webhookCutoff = cutoffIso(now, configSnapshot.webhookLogsDays);
      const webhookCutoffMs = now.getTime() - configSnapshot.webhookLogsDays * MS_PER_DAY;
      const endpointCutoff = cutoffIso(now, configSnapshot.notificationEndpointsDays);
      const artifactCutoff = cutoffIso(now, configSnapshot.exportArtifactsDays);

      // 1. Telemetry: redact trace_id / span_id on expired events (never delete stream events)
      let telemetryCount = 0;
      if (tableExists(this.db, "events")) {
        if (dryRun) {
          const row = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM events
               WHERE (trace_id IS NOT NULL OR span_id IS NOT NULL)
                 AND ledger_closed_at < ?`
            )
            .get(telemetryCutoff) as { cnt: number };
          telemetryCount = row.cnt;
        } else {
          const res = this.db
            .prepare(
              `UPDATE events SET trace_id = NULL, span_id = NULL
               WHERE (trace_id IS NOT NULL OR span_id IS NOT NULL)
                 AND ledger_closed_at < ?`
            )
            .run(telemetryCutoff);
          telemetryCount = res.changes;
        }
      }

      // 2. Webhook logs: erase expired deliveries (non-pending), DLQ entries, expired secret rotations
      let webhookLogsCount = 0;
      if (tableExists(this.db, "webhook_deliveries")) {
        if (dryRun) {
          const row = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM webhook_deliveries
               WHERE status != 'pending' AND created_at < ?`
            )
            .get(webhookCutoff) as { cnt: number };
          webhookLogsCount += row.cnt;
        } else {
          const res = this.db
            .prepare(
              `DELETE FROM webhook_deliveries
               WHERE status != 'pending' AND created_at < ?`
            )
            .run(webhookCutoff);
          webhookLogsCount += res.changes;
        }
      }
      if (tableExists(this.db, "webhook_dead_letter")) {
        if (dryRun) {
          const row = this.db
            .prepare(`SELECT COUNT(*) AS cnt FROM webhook_dead_letter WHERE created_at < ?`)
            .get(webhookCutoff) as { cnt: number };
          webhookLogsCount += row.cnt;
        } else {
          const res = this.db
            .prepare(`DELETE FROM webhook_dead_letter WHERE created_at < ?`)
            .run(webhookCutoff);
          webhookLogsCount += res.changes;
        }
      }
      if (tableExists(this.db, "webhook_secret_rotations")) {
        if (dryRun) {
          const row = this.db
            .prepare(`SELECT COUNT(*) AS cnt FROM webhook_secret_rotations WHERE expires_at < ?`)
            .get(webhookCutoffMs) as { cnt: number };
          webhookLogsCount += row.cnt;
        } else {
          const res = this.db
            .prepare(`DELETE FROM webhook_secret_rotations WHERE expires_at < ?`)
            .run(webhookCutoffMs);
          webhookLogsCount += res.changes;
        }
      }

      // 3. Notification endpoints: erase disabled/inactive endpoints & disabled outbox consumers
      let endpointsCount = 0;
      if (tableExists(this.db, "webhook_endpoints")) {
        if (dryRun) {
          const row = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM webhook_endpoints
               WHERE status != 'active' AND updated_at < ?`
            )
            .get(endpointCutoff) as { cnt: number };
          endpointsCount += row.cnt;
        } else {
          const res = this.db
            .prepare(
              `DELETE FROM webhook_endpoints
               WHERE status != 'active' AND updated_at < ?`
            )
            .run(endpointCutoff);
          endpointsCount += res.changes;
        }
      }
      if (tableExists(this.db, "outbox_consumers")) {
        if (dryRun) {
          const row = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM outbox_consumers
               WHERE status = 'disabled' AND created_at < ?`
            )
            .get(endpointCutoff) as { cnt: number };
          endpointsCount += row.cnt;
        } else {
          const res = this.db
            .prepare(
              `DELETE FROM outbox_consumers
               WHERE status = 'disabled' AND created_at < ?`
            )
            .run(endpointCutoff);
          endpointsCount += res.changes;
        }
      }

      // 4. Export artifacts: erase expired artifacts
      let artifactsCount = 0;
      if (tableExists(this.db, "export_artifacts")) {
        if (dryRun) {
          const row = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM export_artifacts
               WHERE COALESCE(expires_at, created_at) < ?`
            )
            .get(artifactCutoff) as { cnt: number };
          artifactsCount += row.cnt;
        } else {
          const res = this.db
            .prepare(
              `DELETE FROM export_artifacts
               WHERE COALESCE(expires_at, created_at) < ?`
            )
            .run(artifactCutoff);
          artifactsCount += res.changes;
        }
      }

      return {
        telemetry: telemetryCount,
        webhook_logs: webhookLogsCount,
        notification_endpoints: endpointsCount,
        export_artifacts: artifactsCount,
      };
    };

    // Destructive work and its audit entry commit together: a run that
    // erased rows but failed to record who/what ran it must roll back,
    // never leave an unattributed deletion behind.
    const executeAudited = (): RetentionCounts => {
      const counts = execute();
      if (!dryRun) {
        const total =
          counts.telemetry +
          counts.webhook_logs +
          counts.notification_endpoints +
          counts.export_artifacts;
        // Audit entry records actor, counts and config only — never erased content or PII.
        this.db
          .prepare(
            `INSERT INTO retention_audit_log
               (id, executed_at, dry_run, action, trigger, actor, counts_json, total_affected, config_json)
             VALUES (?, ?, 0, 'run', ?, ?, ?, ?, ?)`
          )
          .run(runId, executedAt, trigger, actor, JSON.stringify(counts), total, JSON.stringify(configSnapshot));
      }
      return counts;
    };
    const counts = dryRun ? execute() : this.db.transaction(executeAudited)();
    const totalAffected =
      counts.telemetry +
      counts.webhook_logs +
      counts.notification_endpoints +
      counts.export_artifacts;

    return {
      runId,
      executedAt,
      dryRun,
      trigger,
      actor,
      counts,
      totalAffected,
      config: configSnapshot,
    };
  }

  getAuditLog(limit = 50): RetentionAuditEntry[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, executed_at, dry_run, action, trigger, actor, counts_json, total_affected, config_json
         FROM retention_audit_log
         ORDER BY executed_at DESC
         LIMIT ?`
      )
      .all(safeLimit) as Array<{
      id: string;
      executed_at: string;
      dry_run: number;
      action: string;
      trigger: string;
      actor: string;
      counts_json: string;
      total_affected: number;
      config_json: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      executedAt: row.executed_at,
      dryRun: row.dry_run !== 0,
      action: row.action === "config_update" ? "config_update" : "run",
      trigger: row.trigger === "scheduler" ? "scheduler" : "manual",
      actor: row.actor ?? "unknown",
      counts: JSON.parse(row.counts_json) as RetentionCounts,
      totalAffected: row.total_affected,
      config: JSON.parse(row.config_json) as RetentionConfig,
    }));
  }

  getOperatorReport(now = new Date()): RetentionOperatorReport {
    return {
      inventory: DATA_CLASS_INVENTORY,
      config: this.getConfig(),
      pendingDryRun: this.run({ dryRun: true, now }),
      recentRuns: this.getAuditLog(20),
      onchainImmutabilityNotice:
        "Onchain Stellar ledger state, stream contracts, and emitted contract events are immutable and cannot be erased. Retention controls apply strictly to offchain indexer stores, logs, and browser storage.",
    };
  }
}

export interface RetentionSchedulerOptions {
  onRun?: (report: RetentionRunReport) => void;
  onError?: (err: unknown) => void;
}

/**
 * Periodic destructive retention sweep. Every tick is a real (non-dry-run)
 * run audited as trigger="scheduler", actor="system". Started by the
 * indexer entrypoint on the configured interval; `tick()` is public so
 * tests and operators can drive one sweep deterministically.
 */
export class RetentionScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private ticking = false;

  constructor(
    private readonly manager: RetentionManager,
    private readonly options: RetentionSchedulerOptions = {}
  ) {}

  get running(): boolean {
    return this.timer !== null;
  }

  /** One audited destructive sweep. Returns null if a tick is already in flight. */
  tick(now = new Date()): RetentionRunReport | null {
    if (this.ticking) return null;
    this.ticking = true;
    try {
      const report = this.manager.run({ dryRun: false, now, trigger: "scheduler", actor: "system" });
      this.options.onRun?.(report);
      return report;
    } catch (err) {
      // Non-fatal: the next interval retries. Surfaced, never swallowed.
      this.options.onError?.(err);
      return null;
    } finally {
      this.ticking = false;
    }
  }

  start(intervalMs = DEFAULT_RETENTION_INTERVAL_MS, runOnStart = false): void {
    if (this.timer) return;
    if (!Number.isInteger(intervalMs) || intervalMs < 1_000) {
      throw new RetentionConfigError(
        `retention interval must be an integer of at least 1000ms, got ${intervalMs}`
      );
    }
    this.timer = setInterval(() => {
      this.tick();
    }, intervalMs);
    this.timer.unref?.();
    if (runOnStart) {
      // A deployment that restarts more often than the interval would
      // otherwise never sweep. Deferred a tick so boot finishes first.
      this.initialTimer = setTimeout(() => this.tick(), 0);
      this.initialTimer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
  }
}

/**
 * Real per-asset stream impact for the governance allowlist preview,
 * aggregated from the live `streams` projection (never a placeholder):
 *
 * - `activeStreams`: status active (case-insensitive for legacy rows),
 *   not past `end_time`, and not fully withdrawn.
 * - `pausedStreams`: same, status paused.
 * - `impactedStreams`: active + paused streams that still hold an
 *   unwithdrawn balance — including ended ones, whose recipients can
 *   still claim — i.e. every stream a delisting could affect.
 *
 * Amounts are i128 decimal strings, so "fully withdrawn" is decided with
 * BigInt in JS rather than a lossy SQLite CAST. Aggregate counts only:
 * no addresses leave this query.
 */
export interface AssetImpactEntry {
  token: string;
  activeStreams: number;
  pausedStreams: number;
  impactedStreams: number;
}

export function getAssetImpact(
  db: Database.Database,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): AssetImpactEntry[] {
  if (!tableExists(db, "streams")) return [];
  const rows = db
    .prepare(
      `SELECT token, status, deposit, withdrawn, end_time FROM streams
       WHERE token IS NOT NULL AND token != ''
         AND lower(status) IN ('active', 'paused')`
    )
    .all() as Array<{
    token: string;
    status: string;
    deposit: string | null;
    withdrawn: string | null;
    end_time: string | null;
  }>;
  const byToken = new Map<string, AssetImpactEntry>();
  for (const row of rows) {
    let deposit: bigint;
    let withdrawn: bigint;
    try {
      deposit = BigInt(row.deposit ?? "0");
      withdrawn = BigInt(row.withdrawn ?? "0");
    } catch {
      continue; // unparseable amounts cannot be counted honestly
    }
    if (withdrawn >= deposit) continue; // nothing left to claim: not impacted
    const entry =
      byToken.get(row.token) ??
      { token: row.token, activeStreams: 0, pausedStreams: 0, impactedStreams: 0 };
    entry.impactedStreams += 1;
    const endTime = row.end_time === null ? null : Number(row.end_time);
    const ended = endTime !== null && Number.isFinite(endTime) && endTime <= nowSeconds;
    if (!ended) {
      if (row.status.toLowerCase() === "paused") entry.pausedStreams += 1;
      else entry.activeStreams += 1;
    }
    byToken.set(row.token, entry);
  }
  return [...byToken.values()].sort((a, b) => a.token.localeCompare(b.token));
}
