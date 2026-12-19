import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StreamStore } from "./store.js";
import {
  DEFAULT_RETENTION_CONFIG,
  DEFAULT_RETENTION_INTERVAL_MS,
  MIN_RETENTION_DAYS,
  RetentionConfigError,
  RetentionManager,
  RetentionScheduler,
  getAssetImpact,
  retentionConfigFromEnv,
  validateRetentionConfig,
} from "./retention.js";

function isoDaysAgo(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

describe("RetentionManager (#807)", () => {
  it("validates retention config against documented minimums", () => {
    assert.throws(
      () => validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        telemetryDays: MIN_RETENTION_DAYS.telemetry - 1,
      }),
      RetentionConfigError
    );

    assert.throws(
      () => validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        webhookLogsDays: MIN_RETENTION_DAYS.webhook_logs - 1,
      }),
      RetentionConfigError
    );

    assert.throws(
      () => validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        notificationEndpointsDays: MIN_RETENTION_DAYS.notification_endpoints - 1,
      }),
      RetentionConfigError
    );

    assert.throws(
      () => validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        exportArtifactsDays: 0,
      }),
      RetentionConfigError
    );

    assert.throws(
      () => validateRetentionConfig({
        ...DEFAULT_RETENTION_CONFIG,
        telemetryDays: Number.NaN,
      }),
      RetentionConfigError
    );
  });

  it("dry-run reports exact counts and execution erases only expired records while leaving active streams untouched", () => {
    const store = new StreamStore(":memory:");
    const now = new Date("2026-12-17T12:00:00.000Z");

    // Seed active stream (must remain untouched)
    store.db
      .prepare(
        `INSERT INTO streams (stream_id, sender, recipient, token, deposit, withdrawn, start_time, end_time, cancelable, status, last_ledger, updated_at)
         VALUES ('stream-1', 'GSENDER111', 'GRECIP111', 'CTOKEN111', '1000', '0', '100', '200', 1, 'active', 100, ?)`
      )
      .run(isoDaysAgo(now, 120));

    // Expired telemetry event (40 days old > 30d default) vs fresh telemetry event (5 days old)
    store.db
      .prepare(
        `INSERT INTO events (id, stream_id, name, ledger, ledger_closed_at, tx_hash, trace_id, span_id, payload)
         VALUES ('ev-old', 'stream-1', 'stream_created', 100, ?, 'tx-old', 'trace-old', 'span-old', '{"amount":"1000"}')`
      )
      .run(isoDaysAgo(now, 40));
    store.db
      .prepare(
        `INSERT INTO events (id, stream_id, name, ledger, ledger_closed_at, tx_hash, trace_id, span_id, payload)
         VALUES ('ev-new', 'stream-1', 'stream_withdrawn', 105, ?, 'tx-new', 'trace-new', 'span-new', '{"amount":"100"}')`
      )
      .run(isoDaysAgo(now, 5));

    // Expired webhook delivery (completed, 100d old > 90d), pending old delivery (kept), fresh delivery (kept)
    store.db
      .prepare(
        `INSERT INTO webhook_deliveries (id, endpoint_id, event_id, stream_id, event_type, payload, status, next_retry_at, created_at)
         VALUES
           ('del-old', 'ep-1', 'ev-old', 'stream-1', 'stream_created', '{}', 'delivered', 0, ?),
           ('del-pending', 'ep-1', 'ev-old', 'stream-1', 'stream_created', '{}', 'pending', 0, ?),
           ('del-new', 'ep-1', 'ev-new', 'stream-1', 'stream_withdrawn', '{}', 'delivered', 0, ?)`
      )
      .run(isoDaysAgo(now, 100), isoDaysAgo(now, 100), isoDaysAgo(now, 10));

    // Expired DLQ entry (100d old)
    store.db
      .prepare(
        `INSERT INTO webhook_dead_letter (id, delivery_id, endpoint_id, event_id, stream_id, event_type, payload, attempts_count, last_error, created_at)
         VALUES ('dlq-old', 'del-x', 'ep-1', 'ev-old', 'stream-1', 'stream_created', '{}', 5, 'timeout', ?)`
      )
      .run(isoDaysAgo(now, 100));

    // Expired disabled endpoint (200d old > 180d) vs active old endpoint (kept)
    store.db
      .prepare(
        `INSERT INTO webhook_endpoints (id, url, secret, events, status, created_at, updated_at)
         VALUES
           ('ep-disabled-old', 'https://old.example.com/hook', 'sec1', '[]', 'disabled', ?, ?),
           ('ep-active-old', 'https://active.example.com/hook', 'sec2', '[]', 'active', ?, ?)`
      )
      .run(
        isoDaysAgo(now, 200),
        isoDaysAgo(now, 200),
        isoDaysAgo(now, 200),
        isoDaysAgo(now, 200)
      );

    // Expired export artifact (45d old > 30d) vs fresh artifact (5d old)
    store.retention.registerExportArtifact({
      id: "exp-old",
      format: "json",
      createdAt: isoDaysAgo(now, 45),
    });
    store.retention.registerExportArtifact({
      id: "exp-new",
      format: "csv",
      createdAt: isoDaysAgo(now, 5),
    });

    // 1. Dry run reports exact counts without mutating
    const dryReport = store.retention.run({ dryRun: true, now });
    assert.equal(dryReport.dryRun, true);
    assert.deepEqual(dryReport.counts, {
      telemetry: 1,
      webhook_logs: 2, // del-old + dlq-old
      notification_endpoints: 1, // ep-disabled-old
      export_artifacts: 1, // exp-old
    });
    assert.equal(dryReport.totalAffected, 5);
    assert.equal(store.retention.getAuditLog().length, 0);

    // 2. Execution erases/redacts only expired records
    const execReport = store.retention.run({ dryRun: false, now });
    assert.equal(execReport.dryRun, false);
    assert.deepEqual(execReport.counts, dryReport.counts);
    assert.equal(execReport.totalAffected, 5);

    // Telemetry redacted, but stream event payload and active stream remain intact
    const oldEvent = store.db
      .prepare("SELECT trace_id, span_id, payload FROM events WHERE id = 'ev-old'")
      .get() as { trace_id: string | null; span_id: string | null; payload: string };
    assert.equal(oldEvent.trace_id, null);
    assert.equal(oldEvent.span_id, null);
    assert.equal(oldEvent.payload, '{"amount":"1000"}');

    const newEvent = store.db
      .prepare("SELECT trace_id, span_id FROM events WHERE id = 'ev-new'")
      .get() as { trace_id: string | null; span_id: string | null };
    assert.equal(newEvent.trace_id, "trace-new");
    assert.equal(newEvent.span_id, "span-new");

    const activeStream = store.db
      .prepare("SELECT status FROM streams WHERE stream_id = 'stream-1'")
      .get() as { status: string };
    assert.equal(activeStream.status, "active");

    // Active endpoint & pending delivery untouched
    const remainingEndpoints = store.db
      .prepare("SELECT id FROM webhook_endpoints")
      .all() as Array<{ id: string }>;
    assert.deepEqual(remainingEndpoints.map((r) => r.id), ["ep-active-old"]);

    const remainingDeliveries = store.db
      .prepare("SELECT id FROM webhook_deliveries ORDER BY id")
      .all() as Array<{ id: string }>;
    assert.deepEqual(remainingDeliveries.map((r) => r.id), ["del-new", "del-pending"]);

    // Audit log has counts only
    const audit = store.retention.getAuditLog();
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].counts, execReport.counts);
    assert.ok(!JSON.stringify(audit[0]).includes("old.example.com"));

    // 3. Re-running job is a no-op
    const rerunReport = store.retention.run({ dryRun: false, now });
    assert.equal(rerunReport.totalAffected, 0);
    assert.deepEqual(rerunReport.counts, {
      telemetry: 0,
      webhook_logs: 0,
      notification_endpoints: 0,
      export_artifacts: 0,
    });
  });

  it("supports scheduler start and stop", () => {
    const store = new StreamStore(":memory:");
    const scheduler = new RetentionScheduler(store.retention);
    scheduler.start(60_000);
    scheduler.stop();
    assert.ok(store.retention.getOperatorReport().onchainImmutabilityNotice.includes("immutable"));
  });
});

describe("retention route authorization (#807)", () => {
  it("scope map requires operator:admin explicitly and labels segments", async () => {
    const { requiredScope, routeLabel } = await import("./apikeys/middleware.js");
    assert.equal(requiredScope("PUT", "/api/privacy/retention"), "operator:admin");
    assert.equal(requiredScope("POST", "/api/privacy/retention/run"), "operator:admin");
    assert.equal(requiredScope("GET", "/api/privacy/retention/report"), "operator:admin");
    assert.equal(requiredScope("GET", "/api/policy/asset-impact"), "operator:admin");
    assert.equal(routeLabel("POST", "/api/privacy/retention/run"), "POST /api/privacy/retention/run");
  });

  async function serve(apiKeysApi?: { enabled?: boolean; adminToken?: string; meterFlushIntervalMs?: number }) {
    const http = await import("node:http");
    const { createApp } = await import("./index.js");
    const store = new StreamStore(":memory:");
    const app = createApp(
      store,
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      apiKeysApi
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const call = (method: string, path: string, body?: unknown, key?: string) =>
      new Promise<{ status: number; data: any }>((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            path,
            method,
            agent: false,
            headers: {
              "content-type": "application/json",
              ...(payload ? { "content-length": String(Buffer.byteLength(payload)) } : {}),
              ...(key ? { "x-api-key": key } : {}),
            },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => (text += chunk));
            res.on("end", () => {
              let data: any = null;
              try { data = JSON.parse(text); } catch {}
              resolve({ status: res.statusCode ?? 0, data });
            });
          }
        );
        req.on("error", reject);
        if (payload) req.write(payload);
        req.end();
      });
    const close = async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    };
    return { store, call, close };
  }

  it("fail-closes destructive routes when API-key enforcement is off", async () => {
    const { call, close } = await serve(undefined);
    try {
      const put = await call("PUT", "/api/privacy/retention", { telemetryDays: 30 });
      assert.equal(put.status, 403);
      assert.equal(put.data.code, "retention_auth_not_configured");
      assert.equal(put.data.required_scope, "operator:admin");

      const run = await call("POST", "/api/privacy/retention/run", { dryRun: false });
      assert.equal(run.status, 403);
      assert.equal(run.data.code, "retention_auth_not_configured");

      // Read-only operator report keeps working in this mode.
      const report = await call("GET", "/api/privacy/retention");
      assert.equal(report.status, 200);
    } finally {
      await close();
    }
  });

  it("401 without a key, 403 with a non-operator key, 200 with operator:admin", async () => {
    const { store, call, close } = await serve({ adminToken: "test-admin-token-0123456789", meterFlushIntervalMs: 0 });
    try {
      const nowMs = Date.now();
      const reader = store.apiKeys.createKey(
        { tenantId: "acme", name: "reader", scopes: ["streams:read"] },
        "admin-token",
        nowMs
      ).plaintext;
      const operator = store.apiKeys.createKey(
        { tenantId: "ops", name: "operator", scopes: ["operator:admin"] },
        "admin-token",
        nowMs
      ).plaintext;

      const anon = await call("POST", "/api/privacy/retention/run", { dryRun: true });
      assert.equal(anon.status, 401);

      const denied = await call("POST", "/api/privacy/retention/run", { dryRun: true }, reader);
      assert.equal(denied.status, 403);
      assert.equal(denied.data.code, "insufficient_scope");
      assert.equal(denied.data.required_scope, "operator:admin");

      const deniedPut = await call("PUT", "/api/privacy/retention", { telemetryDays: 30 }, reader);
      assert.equal(deniedPut.status, 403);

      const ok = await call("POST", "/api/privacy/retention/run", { dryRun: true }, operator);
      assert.equal(ok.status, 200);
      assert.equal(ok.data.dryRun, true);
    } finally {
      await close();
    }
  });

  it("asset-impact fail-closes when auth is off and serves real counts to operator:admin", async () => {
    const off = await serve(undefined);
    try {
      const denied = await off.call("GET", "/api/policy/asset-impact");
      assert.equal(denied.status, 403);
      assert.equal(denied.data.code, "retention_auth_not_configured");
    } finally {
      await off.close();
    }

    const { store, call, close } = await serve({ adminToken: "test-admin-token-0123456789", meterFlushIntervalMs: 0 });
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const insert = store.db.prepare(
        `INSERT INTO streams (stream_id, sender, recipient, token, deposit, withdrawn, start_time, end_time, cancelable, status, last_ledger, updated_at)
         VALUES (?, 'GS', 'GR', ?, ?, ?, '0', ?, 1, ?, 100, '2026-12-01T00:00:00.000Z')`
      );
      // token A: 1 active live, 1 paused live, 1 ended-but-unclaimed,
      // 1 fully withdrawn, 1 cancelled -> active 1, paused 1, impacted 3
      insert.run("a1", "CTOKENA", "1000", "0", String(nowSec + 10_000), "active");
      insert.run("a2", "CTOKENA", "1000", "999", String(nowSec + 10_000), "paused");
      insert.run("a3", "CTOKENA", "1000", "0", String(nowSec - 10), "active");
      insert.run("a4", "CTOKENA", "1000", "1000", String(nowSec + 10_000), "active");
      insert.run("a5", "CTOKENA", "1000", "0", String(nowSec + 10_000), "cancelled");
      // token B: legacy capitalised status still counts
      insert.run("b1", "CTOKENB", "5", "0", String(nowSec + 10_000), "Active");

      const nowMs = Date.now();
      const reader = store.apiKeys.createKey(
        { tenantId: "acme", name: "reader", scopes: ["streams:read"] }, "admin-token", nowMs
      ).plaintext;
      const operatorKey = store.apiKeys.createKey(
        { tenantId: "ops", name: "operator", scopes: ["operator:admin"] }, "admin-token", nowMs
      );

      assert.equal((await call("GET", "/api/policy/asset-impact")).status, 401);
      assert.equal((await call("GET", "/api/policy/asset-impact", undefined, reader)).status, 403);
      const ok = await call("GET", "/api/policy/asset-impact", undefined, operatorKey.plaintext);
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.data.assets, [
        { token: "CTOKENA", activeStreams: 1, pausedStreams: 1, impactedStreams: 3 },
        { token: "CTOKENB", activeStreams: 1, pausedStreams: 0, impactedStreams: 1 },
      ]);

      // Destructive manual run + config change are audited with the operator actor.
      const run = await call("POST", "/api/privacy/retention/run", { dryRun: false }, operatorKey.plaintext);
      assert.equal(run.status, 200);
      assert.equal(run.data.trigger, "manual");
      assert.equal(run.data.actor, `ops/${operatorKey.key.id}`);
      const put = await call("PUT", "/api/privacy/retention", { telemetryDays: 45 }, operatorKey.plaintext);
      assert.equal(put.status, 200);
      const audit = store.retention.getAuditLog();
      assert.equal(audit[0].action, "config_update");
      assert.equal(audit[0].actor, `ops/${operatorKey.key.id}`);
      assert.equal(audit[0].config.telemetryDays, 45);
      assert.equal(audit[1].action, "run");
      assert.equal(audit[1].trigger, "manual");
      assert.equal(audit[1].actor, `ops/${operatorKey.key.id}`);
    } finally {
      await close();
    }
  });
});

describe("retention scheduler + env config", () => {
  it("parses env config with defaults and fails closed on malformed values", () => {
    const def = retentionConfigFromEnv({});
    assert.equal(def.enabled, true);
    assert.equal(def.intervalMs, DEFAULT_RETENTION_INTERVAL_MS);
    assert.equal(def.runOnStart, true);
    assert.deepEqual(def.config, DEFAULT_RETENTION_CONFIG);

    const custom = retentionConfigFromEnv({
      RETENTION_SCHEDULER_ENABLED: "0",
      RETENTION_INTERVAL_MS: "120000",
      RETENTION_RUN_ON_START: "false",
      RETENTION_TELEMETRY_DAYS: "10",
      RETENTION_WEBHOOK_LOGS_DAYS: "30",
    });
    assert.equal(custom.enabled, false);
    assert.equal(custom.intervalMs, 120_000);
    assert.equal(custom.runOnStart, false);
    assert.equal(custom.config.telemetryDays, 10);
    assert.equal(custom.config.webhookLogsDays, 30);

    assert.throws(() => retentionConfigFromEnv({ RETENTION_INTERVAL_MS: "999" }), RetentionConfigError);
    assert.throws(() => retentionConfigFromEnv({ RETENTION_INTERVAL_MS: "hourly" }), RetentionConfigError);
    assert.throws(() => retentionConfigFromEnv({ RETENTION_SCHEDULER_ENABLED: "yes" }), RetentionConfigError);
    assert.throws(() => retentionConfigFromEnv({ RETENTION_TELEMETRY_DAYS: "0" }), RetentionConfigError);
    assert.throws(() => retentionConfigFromEnv({ RETENTION_WEBHOOK_LOGS_DAYS: "6" }), RetentionConfigError);
    assert.throws(() => retentionConfigFromEnv({ RETENTION_TELEMETRY_DAYS: "-5" }), RetentionConfigError);
  });

  it("scheduler tick performs an audited destructive sweep as system", () => {
    const store = new StreamStore(":memory:");
    const now = new Date("2026-12-17T12:00:00.000Z");
    store.retention.registerExportArtifact({
      id: "exp-old",
      format: "json",
      createdAt: isoDaysAgo(now, 45),
    });
    const reports: unknown[] = [];
    const scheduler = new RetentionScheduler(store.retention, {
      onRun: (report) => reports.push(report),
    });
    const report = scheduler.tick(now);
    assert.ok(report);
    assert.equal(report.trigger, "scheduler");
    assert.equal(report.actor, "system");
    assert.equal(report.counts.export_artifacts, 1);
    assert.equal(reports.length, 1);
    const audit = store.retention.getAuditLog();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].action, "run");
    assert.equal(audit[0].trigger, "scheduler");
    assert.equal(audit[0].actor, "system");
    // Second tick is a no-op but still audited.
    assert.equal(scheduler.tick(now)?.totalAffected, 0);
    assert.equal(store.retention.getAuditLog().length, 2);
    store.close();
  });

  it("scheduler surfaces errors via onError and validates its interval", () => {
    const store = new StreamStore(":memory:");
    const errors: unknown[] = [];
    const broken = {
      run() {
        throw new Error("db gone");
      },
    } as unknown as RetentionManager;
    const scheduler = new RetentionScheduler(broken, { onError: (err) => errors.push(err) });
    assert.equal(scheduler.tick(), null);
    assert.equal(errors.length, 1);
    assert.throws(() => scheduler.start(10), RetentionConfigError);
    scheduler.start(60_000);
    assert.equal(scheduler.running, true);
    scheduler.stop();
    assert.equal(scheduler.running, false);
    store.close();
  });

  it("getAssetImpact counts only live unclaimed streams per token", () => {
    const store = new StreamStore(":memory:");
    assert.deepEqual(getAssetImpact(store.db, 1_000), []);
    store.close();
  });
});
