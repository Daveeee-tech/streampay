import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { sanitizeWarehousePayload, WAREHOUSE_SCHEMA_VERSION } from "./schema.js";
import type {
  WarehouseCursorCheckpoint,
  WarehouseDataset,
  WarehouseExportMode,
  WarehouseExportOptions,
  WarehouseFileEntry,
  WarehouseManifest,
  WarehouseSink,
} from "./types.js";

function toUtcDate(isoOrMs: string | number): string {
  const d = typeof isoOrMs === "number" ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return "1970-01-01";
  return d.toISOString().slice(0, 10);
}

function sanitizeTokenPartition(token: string | null | undefined): string {
  if (!token) return "UNKNOWN";
  return token.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export class WarehouseExporter {
  constructor(
    private readonly db: Database.Database,
    private readonly sinks: WarehouseSink[] = []
  ) {
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS warehouse_export_checkpoints (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_seq INTEGER NOT NULL DEFAULT 0,
        last_ledger INTEGER NOT NULL DEFAULT 0,
        last_retracted_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS warehouse_export_runs (
        run_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        schema_version TEXT NOT NULL,
        last_seq INTEGER NOT NULL,
        last_ledger INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        manifest_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('committed', 'failed')),
        created_at TEXT NOT NULL
      );
    `);
  }

  getCheckpoint(): WarehouseCursorCheckpoint {
    const row = this.db
      .prepare("SELECT last_seq, last_ledger, last_retracted_at FROM warehouse_export_checkpoints WHERE id = 1")
      .get() as { last_seq: number; last_ledger: number; last_retracted_at: string | null } | undefined;

    if (!row) {
      return { lastSeq: 0, lastLedger: 0, lastRetractedAt: null };
    }
    return {
      lastSeq: row.last_seq,
      lastLedger: row.last_ledger,
      lastRetractedAt: row.last_retracted_at,
    };
  }

  private tableExists(name: string): boolean {
    return Boolean(
      this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)
    );
  }

  async export(options: WarehouseExportOptions = {}): Promise<WarehouseManifest> {
    const mode: WarehouseExportMode = options.mode ?? "incremental";
    const dryRun = Boolean(options.dryRun);
    const createdAt = options.now ?? new Date().toISOString();
    const runId = options.runId ?? `wh-${createdAt.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const datasets: WarehouseDataset[] = options.datasets ?? ["events", "streams", "analytics"];

    const prevCheckpoint = this.getCheckpoint();
    const effectiveLastSeq = mode === "backfill" ? 0 : prevCheckpoint.lastSeq;
    const effectiveLastRetractedAt = mode === "backfill" ? null : prevCheckpoint.lastRetractedAt;

    const partitionBuffers = new Map<
      string,
      { dataset: WarehouseDataset; partitionKey: string; lines: string[] }
    >();

    const appendRow = (
      dataset: WarehouseDataset,
      dt: string,
      token: string,
      rowObj: Record<string, unknown>
    ) => {
      const partitionKey = `dt=${dt}/token=${sanitizeTokenPartition(token)}`;
      const mapKey = `${dataset}::${partitionKey}`;
      let entry = partitionBuffers.get(mapKey);
      if (!entry) {
        entry = { dataset, partitionKey, lines: [] };
        partitionBuffers.set(mapKey, entry);
      }
      entry.lines.push(JSON.stringify(rowObj));
    };

    let minLedger: number | null = null;
    let maxLedger: number | null = null;
    let minSeq: number | null = null;
    let maxSeq: number | null = null;
    let nextSeq = prevCheckpoint.lastSeq;
    let nextLedger = prevCheckpoint.lastLedger;
    let nextRetractedAt = prevCheckpoint.lastRetractedAt;
    let retractionCount = 0;

    // 1. Events journal (outbox_events) + reorg tombstones
    if (datasets.includes("events") && this.tableExists("outbox_events")) {
      const eventRows = this.db
        .prepare(
          `SELECT seq, event_id, stream_id, name, ledger, ledger_cursor, payload,
                  ingested_at, retracted_at, retract_reason
           FROM outbox_events
           WHERE seq > ?
              OR (retracted_at IS NOT NULL AND (? IS NULL OR retracted_at > ?))
           ORDER BY seq ASC`
        )
        .all(effectiveLastSeq, effectiveLastRetractedAt, effectiveLastRetractedAt) as Array<{
        seq: number;
        event_id: string;
        stream_id: string | null;
        name: string;
        ledger: number;
        ledger_cursor: string;
        payload: string;
        ingested_at: string;
        retracted_at: string | null;
        retract_reason: string | null;
      }>;

      for (const ev of eventRows) {
        let parsedPayload: Record<string, unknown> = {};
        try {
          parsedPayload = JSON.parse(ev.payload) as Record<string, unknown>;
        } catch {
          parsedPayload = {};
        }
        const sanitizedPayload = sanitizeWarehousePayload(parsedPayload) as Record<string, unknown>;
        const token = typeof sanitizedPayload.token === "string" ? sanitizedPayload.token : "UNKNOWN";
        const dt = toUtcDate(ev.ingested_at);
        const op = ev.retracted_at ? "retract" : "upsert";
        if (op === "retract") {
          retractionCount += 1;
          if (!nextRetractedAt || ev.retracted_at! > nextRetractedAt) {
            nextRetractedAt = ev.retracted_at;
          }
        }

        appendRow("events", dt, token, {
          _op: op,
          seq: ev.seq,
          event_id: ev.event_id,
          stream_id: ev.stream_id,
          name: ev.name,
          ledger: ev.ledger,
          token,
          dt,
          ingested_at: ev.ingested_at,
          retracted_at: ev.retracted_at,
          retract_reason: ev.retract_reason,
          payload: sanitizedPayload,
        });

        if (minLedger === null || ev.ledger < minLedger) minLedger = ev.ledger;
        if (maxLedger === null || ev.ledger > maxLedger) maxLedger = ev.ledger;
        if (minSeq === null || ev.seq < minSeq) minSeq = ev.seq;
        if (maxSeq === null || ev.seq > maxSeq) maxSeq = ev.seq;
        if (ev.seq > nextSeq) nextSeq = ev.seq;
        if (ev.ledger > nextLedger) nextLedger = ev.ledger;
      }
    }

    // 2. Streams snapshot/incremental by last_ledger
    if (datasets.includes("streams") && this.tableExists("streams")) {
      const ledgerFilter = mode === "backfill" ? -1 : prevCheckpoint.lastLedger;
      const streamRows = this.db
        .prepare(
          `SELECT stream_id, sender, recipient, token, deposit, withdrawn,
                  status, last_ledger, updated_at
           FROM streams
           WHERE last_ledger > ?
           ORDER BY last_ledger ASC, stream_id ASC`
        )
        .all(ledgerFilter) as Array<{
        stream_id: string;
        sender: string;
        recipient: string;
        token: string;
        deposit: string;
        withdrawn: string;
        status: string;
        last_ledger: number;
        updated_at: string;
      }>;

      for (const s of streamRows) {
        const dt = toUtcDate(s.updated_at);
        appendRow("streams", dt, s.token, {
          _op: "upsert",
          stream_id: s.stream_id,
          sender: s.sender,
          recipient: s.recipient,
          token: s.token,
          deposit: s.deposit,
          withdrawn: s.withdrawn,
          status: s.status,
          last_ledger: s.last_ledger,
          dt,
        });
        if (minLedger === null || s.last_ledger < minLedger) minLedger = s.last_ledger;
        if (maxLedger === null || s.last_ledger > maxLedger) maxLedger = s.last_ledger;
        if (s.last_ledger > nextLedger) nextLedger = s.last_ledger;
      }
    }

    // 3. Analytics aggregates (analytics_accrual_buckets)
    if (datasets.includes("analytics") && this.tableExists("analytics_accrual_buckets")) {
      const bucketRows = this.db
        .prepare(
          `SELECT token, bucket_start_ms, funded, claimed, settled, refunded,
                  streams_created, withdrawals
           FROM analytics_accrual_buckets
           ORDER BY bucket_start_ms ASC, token ASC`
        )
        .all() as Array<{
        token: string;
        bucket_start_ms: number;
        funded: string;
        claimed: string;
        settled: string;
        refunded: string;
        streams_created: string;
        withdrawals: string;
      }>;

      for (const b of bucketRows) {
        const dt = toUtcDate(b.bucket_start_ms);
        appendRow("analytics", dt, b.token, {
          _op: "upsert",
          token: b.token,
          bucket_start_ms: b.bucket_start_ms,
          dt,
          funded: b.funded,
          claimed: b.claimed,
          settled: b.settled,
          refunded: b.refunded,
          streams_created: b.streams_created,
          withdrawals: b.withdrawals,
        });
      }
    }

    // Materialize partition NDJSON buffers deterministically
    const files: WarehouseFileEntry[] = [];
    const payloadsToWrite: Array<{ objectKey: string; content: string; sha256: string }> = [];
    let totalRows = 0;
    let totalBytes = 0;

    const sortedKeys = [...partitionBuffers.keys()].sort();
    for (const key of sortedKeys) {
      const part = partitionBuffers.get(key)!;
      const content = part.lines.join("\n") + "\n";
      const byteSize = Buffer.byteLength(content, "utf8");
      const sha256 = sha256Hex(content);
      const objectKey = `${part.dataset}/${part.partitionKey}/part-${runId}.ndjson`;

      files.push({
        dataset: part.dataset,
        partitionKey: part.partitionKey,
        objectKey,
        rowCount: part.lines.length,
        byteSize,
        sha256,
      });
      payloadsToWrite.push({ objectKey, content, sha256 });
      totalRows += part.lines.length;
      totalBytes += byteSize;
    }

    const cursorCheckpoint: WarehouseCursorCheckpoint = {
      lastSeq: nextSeq,
      lastLedger: nextLedger,
      lastRetractedAt: nextRetractedAt,
    };

    const manifest: WarehouseManifest = {
      schemaVersion: WAREHOUSE_SCHEMA_VERSION,
      runId,
      mode,
      format: "ndjson",
      createdAt,
      dryRun,
      ledgerRange: { min: minLedger, max: maxLedger },
      seqRange: { min: minSeq, max: maxSeq },
      cursorCheckpoint,
      files,
      totals: {
        files: files.length,
        rows: totalRows,
        bytes: totalBytes,
        retractions: retractionCount,
      },
    };

    if (dryRun) {
      return manifest;
    }

    if (this.sinks.length === 0) {
      throw new Error(
        "warehouse export has no sinks configured: refusing to advance the " +
          "export checkpoint past data that was written nowhere (use dryRun to preview)"
      );
    }

    // Upload objects & commit manifest to all sinks before advancing SQLite checkpoint.
    // If any sink fails, checkpoint remains untouched so re-run is crash-safe & exact.
    for (const sink of this.sinks) {
      for (const item of payloadsToWrite) {
        await sink.putObject(item.objectKey, item.content, item.sha256);
      }
      await sink.commitManifest(manifest);
    }

    const commitTx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO warehouse_export_checkpoints (id, last_seq, last_ledger, last_retracted_at, updated_at)
           VALUES (1, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             last_seq = excluded.last_seq,
             last_ledger = excluded.last_ledger,
             last_retracted_at = excluded.last_retracted_at,
             updated_at = excluded.updated_at`
        )
        .run(
          cursorCheckpoint.lastSeq,
          cursorCheckpoint.lastLedger,
          cursorCheckpoint.lastRetractedAt,
          createdAt
        );

      this.db
        .prepare(
          `INSERT INTO warehouse_export_runs (
            run_id, mode, schema_version, last_seq, last_ledger, row_count, manifest_json, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'committed', ?)`
        )
        .run(
          manifest.runId,
          manifest.mode,
          manifest.schemaVersion,
          cursorCheckpoint.lastSeq,
          cursorCheckpoint.lastLedger,
          manifest.totals.rows,
          JSON.stringify(manifest),
          createdAt
        );
    });
    commitTx();

    return manifest;
  }
}
