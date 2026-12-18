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

export interface RetentionCounts {
  telemetry: number;
  webhook_logs: number;
  notification_endpoints: number;
  export_artifacts: number;
}

export interface RetentionRunReport {
  runId: string;
  executedAt: string;
  dryRun: boolean;
  counts: RetentionCounts;
  totalAffected: number;
  config: RetentionConfig;
}

export interface RetentionAuditEntry {
  id: string;
  executedAt: string;
  dryRun: boolean;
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
  }

  getConfig(): RetentionConfig {
    return { ...this.config };
  }

  updateConfig(next: Partial<RetentionConfig>): RetentionConfig {
    this.config = validateRetentionConfig({
      ...this.config,
      ...next,
    });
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

  run(options: { dryRun?: boolean; now?: Date } = {}): RetentionRunReport {
    const dryRun = options.dryRun ?? false;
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

    const counts = dryRun ? execute() : this.db.transaction(execute)();
    const totalAffected =
      counts.telemetry +
      counts.webhook_logs +
      counts.notification_endpoints +
      counts.export_artifacts;

    if (!dryRun) {
      // Audit entry records counts and config only — never erased content or PII.
      this.db
        .prepare(
          `INSERT INTO retention_audit_log (id, executed_at, dry_run, counts_json, total_affected, config_json)
           VALUES (?, ?, 0, ?, ?, ?)`
        )
        .run(
          runId,
          executedAt,
          JSON.stringify(counts),
          totalAffected,
          JSON.stringify(configSnapshot)
        );
    }

    return {
      runId,
      executedAt,
      dryRun,
      counts,
      totalAffected,
      config: configSnapshot,
    };
  }

  getAuditLog(limit = 50): RetentionAuditEntry[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, executed_at, dry_run, counts_json, total_affected, config_json
         FROM retention_audit_log
         ORDER BY executed_at DESC
         LIMIT ?`
      )
      .all(safeLimit) as Array<{
      id: string;
      executed_at: string;
      dry_run: number;
      counts_json: string;
      total_affected: number;
      config_json: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      executedAt: row.executed_at,
      dryRun: row.dry_run !== 0,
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

export class RetentionScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly manager: RetentionManager) {}

  start(intervalMs = 3_600_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.manager.run({ dryRun: false });
      } catch {
        // Non-fatal: next interval will retry
      }
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
