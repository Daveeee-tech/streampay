import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { WarehouseExporter } from "./exporter.js";
import { BigQueryWarehouseSink, LocalFsS3Sink, MockBigQueryClient } from "./sinks.js";
import type { WarehouseSink } from "./types.js";

function setupTestDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE outbox_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      idempotency_key TEXT NOT NULL UNIQUE,
      event_id TEXT NOT NULL,
      stream_id TEXT,
      name TEXT NOT NULL,
      ledger INTEGER NOT NULL,
      ledger_cursor TEXT NOT NULL,
      payload TEXT NOT NULL,
      ingested_at TEXT NOT NULL,
      retracted_at TEXT,
      retract_reason TEXT
    );
    CREATE TABLE streams (
      stream_id TEXT PRIMARY KEY,
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      token TEXT NOT NULL,
      deposit TEXT NOT NULL,
      withdrawn TEXT NOT NULL,
      status TEXT NOT NULL,
      last_ledger INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE analytics_accrual_buckets (
      token TEXT NOT NULL,
      bucket_start_ms INTEGER NOT NULL,
      funded TEXT NOT NULL,
      claimed TEXT NOT NULL,
      settled TEXT NOT NULL,
      refunded TEXT NOT NULL,
      streams_created TEXT NOT NULL,
      withdrawals TEXT NOT NULL
    );
  `);

  db.prepare(
    `INSERT INTO outbox_events (idempotency_key, event_id, stream_id, name, ledger, ledger_cursor, payload, ingested_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "k1",
    "ev-1",
    "stream-1",
    "stream_created",
    101,
    "101-1",
    JSON.stringify({ token: "USDC", amount: "1000", trace_id: "secret-trace", email: "user@example.com" }),
    "2026-12-01T10:00:00.000Z"
  );

  db.prepare(
    `INSERT INTO outbox_events (idempotency_key, event_id, stream_id, name, ledger, ledger_cursor, payload, ingested_at, retracted_at, retract_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    "k2",
    "ev-2",
    "stream-1",
    "withdrawn",
    102,
    "102-1",
    JSON.stringify({ token: "USDC", amount: "500" }),
    "2026-12-01T10:05:00.000Z",
    "2026-12-01T10:06:00.000Z",
    "reorg"
  );

  db.prepare(
    `INSERT INTO streams (stream_id, sender, recipient, token, deposit, withdrawn, status, last_ledger, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run("stream-1", "GSENDER", "GRECIP", "USDC", "1000", "0", "Active", 102, "2026-12-01T10:05:00.000Z");

  return db;
}

describe("WarehouseExporter (#827)", () => {
  it("writes partitioned NDJSON, SHA-256 manifest, retractions, strips PII, and loads BigQuery", async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "wh-test-"));
    try {
      const db = setupTestDb();
      const fsSink = new LocalFsS3Sink(tmpDir, "wh");
      const bqClient = new MockBigQueryClient();
      const uploaded = new Map<string, string>();
      const bqSink = new BigQueryWarehouseSink(bqClient, {
        datasetId: "streampay_payroll",
        stagingUriPrefix: "s3://bucket/wh",
        uploadObject: async (uri, content) => {
          uploaded.set(uri, content.toString());
        },
      });

      const exporter = new WarehouseExporter(db, [fsSink, bqSink]);
      const manifest = await exporter.export({ mode: "incremental", runId: "run-1", now: "2026-12-01T11:00:00.000Z" });

      assert.equal(manifest.totals.rows, 3);
      assert.equal(manifest.totals.retractions, 1);
      assert.equal(manifest.seqRange.min, 1);
      assert.equal(manifest.seqRange.max, 2);
      assert.equal(bqClient.jobs.length, 2); // events + streams
      // Every load-job source URI must have received real bytes first.
      for (const job of bqClient.jobs) {
        for (const uri of job.sourceUris) {
          assert.ok(uploaded.get(uri)?.includes("\n"), `staging upload missing for ${uri}`);
        }
      }

      const eventsFile = manifest.files.find((f) => f.dataset === "events")!;
      assert.ok(eventsFile.partitionKey.includes("dt=2026-12-01/token=USDC"));
      const raw = await readFile(path.join(tmpDir, "wh", eventsFile.objectKey), "utf8");
      assert.ok(raw.includes('"_op":"retract"'));
      assert.ok(!raw.includes("secret-trace"));
      assert.ok(!raw.includes("user@example.com"));

      // Second incremental run with no new rows exports 0 rows
      const manifest2 = await exporter.export({ mode: "incremental", runId: "run-2" });
      assert.equal(manifest2.totals.rows, 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports dry-run without writing files or advancing checkpoint", async () => {
    const tmpDir = await mkdtemp(path.join(tmpdir(), "wh-dry-"));
    try {
      const db = setupTestDb();
      const fsSink = new LocalFsS3Sink(tmpDir, "wh");
      const exporter = new WarehouseExporter(db, [fsSink]);

      const dry = await exporter.export({ mode: "incremental", dryRun: true, runId: "dry-1" });
      assert.equal(dry.dryRun, true);
      assert.equal(dry.totals.rows, 3);
      assert.ok(dry.totals.bytes > 0);
      assert.equal(exporter.getCheckpoint().lastSeq, 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("resumes cleanly after mid-export crash without skipping or duplicating rows", async () => {
    const db = setupTestDb();
    let shouldFail = true;
    const flakySink: WarehouseSink = {
      name: "flaky",
      async putObject() {
        if (shouldFail) throw new Error("Simulated S3 network crash");
      },
      async commitManifest() {},
    };

    const exporter = new WarehouseExporter(db, [flakySink]);
    await assert.rejects(() => exporter.export({ mode: "incremental", runId: "crash-1" }), /Simulated S3/);
    assert.equal(exporter.getCheckpoint().lastSeq, 0);

    shouldFail = false;
    const recovered = await exporter.export({ mode: "incremental", runId: "recover-1" });
    assert.equal(recovered.totals.rows, 3);
    assert.equal(exporter.getCheckpoint().lastSeq, 2);
  });
});

describe("warehouse export fail-closed sinks (#827)", () => {
  it("BigQuery sink without a staging uploader throws and checkpoint does not advance", async () => {
    const db = setupTestDb();
    const bqSink = new BigQueryWarehouseSink(new MockBigQueryClient(), {
      datasetId: "streampay_payroll",
      stagingUriPrefix: "gs://bucket/wh",
      // no uploadObject: bytes would be discarded, so this must fail
    });
    const exporter = new WarehouseExporter(db, [bqSink]);
    await assert.rejects(
      () => exporter.export({ mode: "incremental", runId: "bq-unconfigured" }),
      /not configured: no staging uploader/
    );
    assert.equal(exporter.getCheckpoint().lastSeq, 0);
  });

  it("exporter with no sinks refuses to advance the checkpoint", async () => {
    const db = setupTestDb();
    const exporter = new WarehouseExporter(db, []);
    await assert.rejects(
      () => exporter.export({ mode: "incremental", runId: "no-sinks" }),
      /no sinks configured/
    );
    assert.equal(exporter.getCheckpoint().lastSeq, 0);
    const dry = await exporter.export({ mode: "incremental", dryRun: true, runId: "no-sinks-dry" });
    assert.equal(dry.totals.rows, 3);
    assert.equal(exporter.getCheckpoint().lastSeq, 0);
  });
});
