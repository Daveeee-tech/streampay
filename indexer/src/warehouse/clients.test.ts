import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import Database from "better-sqlite3";
import {
  BigQueryRestClient,
  GoogleServiceAccountAuth,
  S3WarehouseSink,
  WarehouseConfigError,
  gcsStagingUploader,
  warehouseSinksFromEnv,
  type FetchLike,
} from "./clients.js";
import { WarehouseExporter } from "./exporter.js";
import type { WarehouseManifest } from "./types.js";

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function fakeResponse(status: number, body = "", headers: Record<string, string> = {}) {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null },
  };
}

/** In-memory S3: stores PUT bodies by URL, answers HEAD/GET from the store. */
function mockS3Fetch(store = new Map<string, string>(), requests: RecordedRequest[] = []): FetchLike {
  return async (url, init) => {
    const method = init?.method ?? "GET";
    const body = init?.body?.toString() ?? "";
    requests.push({ url, method, headers: init?.headers ?? {}, body });
    if (method === "PUT") {
      store.set(url, body);
      return fakeResponse(200);
    }
    const stored = store.get(url);
    if (stored === undefined) return fakeResponse(404, "NoSuchKey");
    if (method === "HEAD") {
      return fakeResponse(200, "", {
        "content-length": String(Buffer.byteLength(stored)),
        "x-amz-meta-sha256": sha256(stored),
      });
    }
    return fakeResponse(200, stored);
  };
}

function manifestFor(files: Array<{ objectKey: string; content: string }>): WarehouseManifest {
  return {
    schemaVersion: "1.0.0",
    runId: "run-test",
    mode: "incremental",
    format: "ndjson",
    createdAt: "2026-12-01T11:00:00.000Z",
    dryRun: false,
    ledgerRange: { min: 1, max: 2 },
    seqRange: { min: 1, max: 2 },
    cursorCheckpoint: { lastSeq: 2, lastLedger: 2, lastRetractedAt: null },
    files: files.map((f) => ({
      dataset: "events" as const,
      partitionKey: "dt=2026-12-01/token=USDC",
      objectKey: f.objectKey,
      rowCount: 1,
      byteSize: Buffer.byteLength(f.content),
      sha256: sha256(f.content),
    })),
    totals: { files: files.length, rows: files.length, bytes: 0, retractions: 0 },
  };
}

const fixedNow = () => new Date("2026-12-01T11:00:00.000Z");

describe("S3WarehouseSink (SigV4)", () => {
  it("signs PUTs, writes partitioned keys, and verifies the manifest round-trip", async () => {
    const store = new Map<string, string>();
    const requests: RecordedRequest[] = [];
    const sink = new S3WarehouseSink({
      bucket: "wh-bucket",
      prefix: "streampay-warehouse",
      region: "eu-west-1",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "test-secret",
      fetch: mockS3Fetch(store, requests),
      now: fixedNow,
    });
    const key = "events/dt=2026-12-01/token=USDC/part-run-test.ndjson";
    const content = '{"seq":1}\n';
    await sink.putObject(key, content, sha256(content));
    await sink.commitManifest(manifestFor([{ objectKey: key, content }]));

    const put = requests.find((r) => r.method === "PUT" && r.url.includes("part-run-test"))!;
    assert.equal(
      put.url,
      "https://wh-bucket.s3.eu-west-1.amazonaws.com/streampay-warehouse/events/dt=2026-12-01/token=USDC/part-run-test.ndjson"
    );
    assert.match(
      put.headers.authorization!,
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261201\/eu-west-1\/s3\/aws4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/
    );
    assert.equal(put.headers["x-amz-content-sha256"], sha256(content));
    assert.equal(put.headers["x-amz-date"], "20261201T110000Z");
    assert.ok(!JSON.stringify(requests).includes("test-secret"));
    // Manifest object landed and was read back for verification.
    assert.ok([...store.keys()].some((u) => u.endsWith("_manifests/run-test.json")));
    assert.ok(requests.some((r) => r.method === "HEAD"));
    assert.ok(requests.some((r) => r.method === "GET" && r.url.endsWith("_manifests/run-test.json")));
  });

  it("supports path-style S3-compatible endpoints", async () => {
    const requests: RecordedRequest[] = [];
    const sink = new S3WarehouseSink({
      bucket: "b",
      region: "us-east-1",
      endpoint: "https://minio.example.com:9000",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      fetch: mockS3Fetch(new Map(), requests),
      now: fixedNow,
    });
    const content = "x\n";
    await sink.putObject("events/dt=2026-12-01/token=X/part-1.ndjson", content, sha256(content));
    assert.equal(
      requests[0]!.url,
      "https://minio.example.com:9000/b/events/dt=2026-12-01/token=X/part-1.ndjson"
    );
  });

  it("fails closed: hash mismatch never reaches the network, HTTP errors throw", async () => {
    const requests: RecordedRequest[] = [];
    const sink = new S3WarehouseSink({
      bucket: "b",
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      fetch: mockS3Fetch(new Map(), requests),
      now: fixedNow,
    });
    await assert.rejects(() => sink.putObject("k", "data", "0".repeat(64)), /SHA-256 mismatch/);
    assert.equal(requests.length, 0);

    const failing = new S3WarehouseSink({
      bucket: "b",
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      fetch: async () => fakeResponse(403, "AccessDenied"),
      now: fixedNow,
    });
    await assert.rejects(
      () => failing.putObject("k", "data", sha256("data")),
      /S3 PUT .* failed: HTTP 403/
    );
  });

  it("manifest verify catches tampered/missing remote objects", async () => {
    const store = new Map<string, string>();
    const sink = new S3WarehouseSink({
      bucket: "b",
      region: "us-east-1",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      fetch: mockS3Fetch(store),
      now: fixedNow,
    });
    const key = "events/dt=2026-12-01/token=X/part-1.ndjson";
    const content = '{"seq":1}\n';
    await sink.putObject(key, content, sha256(content));
    // Tamper with the remote object after upload (same length, other bytes).
    const url = [...store.keys()][0]!;
    store.set(url, '{"seq":9}\n');
    await assert.rejects(
      () => sink.commitManifest(manifestFor([{ objectKey: key, content }])),
      /manifest verify failed/
    );
    // A manifest listing a file this sink never uploaded is refused.
    await assert.rejects(
      () =>
        sink.commitManifest(
          manifestFor([{ objectKey: "events/dt=2026-12-01/token=X/part-other.ndjson", content }])
        ),
      /never uploaded/
    );
  });
});

function testServiceAccount() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    clientEmail: "warehouse@test-project.iam.gserviceaccount.com",
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey,
  };
}

describe("Google service-account auth + BigQuery REST client", () => {
  it("builds a verifiable RS256 JWT and caches the exchanged token", async () => {
    const sa = testServiceAccount();
    let tokenCalls = 0;
    const fetchFn: FetchLike = async (url, init) => {
      assert.equal(url, "https://oauth2.googleapis.com/token");
      tokenCalls += 1;
      const params = new URLSearchParams(init?.body?.toString());
      assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const [header, claims, signature] = params.get("assertion")!.split(".");
      assert.deepEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), {
        alg: "RS256",
        typ: "JWT",
      });
      const decoded = JSON.parse(Buffer.from(claims!, "base64url").toString());
      assert.equal(decoded.iss, sa.clientEmail);
      assert.match(decoded.scope, /auth\/bigquery/);
      assert.ok(
        cryptoVerify(
          "RSA-SHA256",
          Buffer.from(`${header}.${claims}`),
          sa.publicKey,
          Buffer.from(signature!, "base64url")
        )
      );
      return fakeResponse(200, JSON.stringify({ access_token: "tok-1", expires_in: 3600 }));
    };
    const auth = new GoogleServiceAccountAuth({ ...sa, fetch: fetchFn, now: fixedNow });
    assert.equal(await auth.accessToken(), "tok-1");
    assert.equal(await auth.accessToken(), "tok-1");
    assert.equal(tokenCalls, 1);
  });

  it("creates a partitioned load job and polls it to DONE", async () => {
    const sa = testServiceAccount();
    const requests: RecordedRequest[] = [];
    let polls = 0;
    const fetchFn: FetchLike = async (url, init) => {
      requests.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body?.toString() ?? "" });
      if (url.includes("oauth2.googleapis.com")) {
        return fakeResponse(200, JSON.stringify({ access_token: "tok", expires_in: 3600 }));
      }
      if (init?.method === "POST") {
        return fakeResponse(200, JSON.stringify({ status: { state: "RUNNING" } }));
      }
      polls += 1;
      return fakeResponse(
        200,
        JSON.stringify({ status: { state: polls < 2 ? "RUNNING" : "DONE" } })
      );
    };
    const client = new BigQueryRestClient({
      ...sa,
      projectId: "test-project",
      location: "EU",
      fetch: fetchFn,
      now: fixedNow,
      pollIntervalMs: 1,
      sleep: async () => {},
    });
    const result = await client.loadPartition({
      jobId: "run-1-events",
      dataset: "events",
      datasetId: "streampay_payroll",
      tableId: "events",
      sourceUris: ["gs://staging/wh/events/dt=2026-12-01/token=USDC/part-run-1.ndjson"],
      sourceFormat: "NEWLINE_DELIMITED_JSON",
      writeDisposition: "WRITE_APPEND",
      schemaVersion: "1.0.0",
    });
    assert.deepEqual(result, { jobId: "run-1-events", status: "DONE" });
    const create = requests.find((r) => r.method === "POST" && r.url.includes("/jobs"))!;
    assert.equal(create.headers.authorization, "Bearer tok");
    const body = JSON.parse(create.body);
    assert.equal(body.jobReference.jobId, "run-1-events");
    assert.equal(body.jobReference.location, "EU");
    const load = body.configuration.load;
    assert.deepEqual(load.destinationTable, {
      projectId: "test-project",
      datasetId: "streampay_payroll",
      tableId: "events",
    });
    assert.deepEqual(load.timePartitioning, { type: "DAY", field: "dt" });
    assert.deepEqual(load.clustering, { fields: ["token"] });
    const dtField = load.schema.fields.find((f: { name: string }) => f.name === "dt");
    assert.equal(dtField.type, "DATE");
    assert.equal(polls, 2);
  });

  it("409 on create polls the existing job; errorResult and non-gs URIs fail", async () => {
    const sa = testServiceAccount();
    const fetchFn: FetchLike = async (url, init) => {
      if (url.includes("oauth2.googleapis.com")) {
        return fakeResponse(200, JSON.stringify({ access_token: "tok", expires_in: 3600 }));
      }
      if (init?.method === "POST") return fakeResponse(409, "already exists");
      return fakeResponse(
        200,
        JSON.stringify({
          status: { state: "DONE", errorResult: { reason: "invalid", message: "bad schema" } },
        })
      );
    };
    const client = new BigQueryRestClient({
      ...sa,
      projectId: "p",
      fetch: fetchFn,
      now: fixedNow,
      sleep: async () => {},
    });
    const job = {
      jobId: "run-1-events",
      dataset: "events" as const,
      datasetId: "ds",
      tableId: "events",
      sourceUris: ["gs://staging/x.ndjson"],
      sourceFormat: "NEWLINE_DELIMITED_JSON" as const,
      writeDisposition: "WRITE_APPEND" as const,
      schemaVersion: "1.0.0",
    };
    await assert.rejects(() => client.loadPartition(job), /load job run-1-events failed: invalid bad schema/);
    await assert.rejects(
      () => client.loadPartition({ ...job, sourceUris: ["s3://bucket/x.ndjson"] }),
      WarehouseConfigError
    );
  });

  it("GCS staging uploader writes to the bucket/key with the bearer token", async () => {
    const sa = testServiceAccount();
    const requests: RecordedRequest[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      requests.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body?.toString() ?? "" });
      if (url.includes("oauth2.googleapis.com")) {
        return fakeResponse(200, JSON.stringify({ access_token: "tok", expires_in: 3600 }));
      }
      return fakeResponse(200, "{}");
    };
    const auth = new GoogleServiceAccountAuth({ ...sa, fetch: fetchFn, now: fixedNow });
    const upload = gcsStagingUploader(auth, fetchFn);
    const content = '{"seq":1}\n';
    await upload("gs://staging/wh/events/dt=2026-12-01/token=USDC/part-1.ndjson", content, sha256(content));
    const put = requests.find((r) => r.url.includes("storage.googleapis.com"))!;
    assert.match(put.url, /\/b\/staging\/o\?uploadType=media&name=/);
    assert.ok(decodeURIComponent(put.url).includes("wh/events/dt=2026-12-01/token=USDC/part-1.ndjson"));
    assert.equal(put.headers.authorization, "Bearer tok");
    await assert.rejects(
      () => upload("s3://bucket/x", content, sha256(content)),
      WarehouseConfigError
    );
  });
});

describe("warehouseSinksFromEnv (fail-closed)", () => {
  it("no configuration yields no sinks; partial configuration throws naming the gaps", () => {
    assert.deepEqual(warehouseSinksFromEnv({}), []);
    assert.throws(
      () => warehouseSinksFromEnv({ WAREHOUSE_S3_BUCKET: "b" }),
      (err: unknown) =>
        err instanceof WarehouseConfigError &&
        /WAREHOUSE_S3_REGION/.test(err.message) &&
        /WAREHOUSE_S3_SECRET_ACCESS_KEY/.test(err.message)
    );
    assert.throws(
      () => warehouseSinksFromEnv({ WAREHOUSE_BIGQUERY_DATASET: "ds" }),
      /BigQuery warehouse sink is partially configured: missing .*WAREHOUSE_BIGQUERY_STAGING_URI/
    );
    assert.throws(
      () =>
        warehouseSinksFromEnv({
          WAREHOUSE_BIGQUERY_PROJECT_ID: "p",
          WAREHOUSE_BIGQUERY_DATASET: "ds",
          WAREHOUSE_BIGQUERY_STAGING_URI: "s3://bucket/wh",
          WAREHOUSE_GCP_SERVICE_ACCOUNT_EMAIL: "a@b.iam.gserviceaccount.com",
          WAREHOUSE_GCP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----",
        }),
      /must be a gs:\/\/ URI/
    );
    assert.throws(() => warehouseSinksFromEnv({ WAREHOUSE_SINK: "s3" }), /partially configured/);
    assert.throws(() => warehouseSinksFromEnv({ WAREHOUSE_SINK: "ftp" }), WarehouseConfigError);
    assert.throws(
      () => warehouseSinksFromEnv({ WAREHOUSE_BIGQUERY_DATASET: "ds", WAREHOUSE_GCP_CREDENTIALS_JSON: "not-json" }),
      /not valid JSON/
    );
  });

  it("full S3 env exports partitioned NDJSON end-to-end and advances the checkpoint", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE outbox_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL UNIQUE,
        event_id TEXT NOT NULL, stream_id TEXT, name TEXT NOT NULL, ledger INTEGER NOT NULL,
        ledger_cursor TEXT NOT NULL, payload TEXT NOT NULL, ingested_at TEXT NOT NULL,
        retracted_at TEXT, retract_reason TEXT
      );`);
    db.prepare(
      `INSERT INTO outbox_events (idempotency_key, event_id, stream_id, name, ledger, ledger_cursor, payload, ingested_at)
       VALUES ('k1', 'ev-1', 'stream-1', 'stream_created', 101, '101-1', ?, '2026-12-01T10:00:00.000Z')`
    ).run(JSON.stringify({ token: "USDC", amount: "1000" }));

    const store = new Map<string, string>();
    const sinks = warehouseSinksFromEnv(
      {
        WAREHOUSE_S3_BUCKET: "wh-bucket",
        WAREHOUSE_S3_REGION: "eu-west-1",
        AWS_ACCESS_KEY_ID: "ak",
        AWS_SECRET_ACCESS_KEY: "sk",
      },
      { fetch: mockS3Fetch(store), now: fixedNow }
    );
    assert.equal(sinks.length, 1);
    assert.equal(sinks[0]!.name, "s3");
    const exporter = new WarehouseExporter(db, sinks);
    const manifest = await exporter.export({ mode: "incremental", runId: "run-s3", now: "2026-12-01T11:00:00.000Z" });
    assert.equal(manifest.totals.rows, 1);
    assert.equal(exporter.getCheckpoint().lastSeq, 1);
    const keys = [...store.keys()];
    assert.ok(keys.some((u) => u.includes("/streampay-warehouse/events/dt=2026-12-01/token=USDC/part-run-s3.ndjson")));
    assert.ok(keys.some((u) => u.endsWith("_manifests/run-s3.json")));
  });

  it("full BigQuery env stages to GCS, verifies the manifest, then loads", async () => {
    const sa = testServiceAccount();
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE outbox_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, idempotency_key TEXT NOT NULL UNIQUE,
        event_id TEXT NOT NULL, stream_id TEXT, name TEXT NOT NULL, ledger INTEGER NOT NULL,
        ledger_cursor TEXT NOT NULL, payload TEXT NOT NULL, ingested_at TEXT NOT NULL,
        retracted_at TEXT, retract_reason TEXT
      );`);
    db.prepare(
      `INSERT INTO outbox_events (idempotency_key, event_id, stream_id, name, ledger, ledger_cursor, payload, ingested_at)
       VALUES ('k1', 'ev-1', 'stream-1', 'stream_created', 101, '101-1', ?, '2026-12-01T10:00:00.000Z')`
    ).run(JSON.stringify({ token: "USDC", amount: "1000" }));

    const gcsObjects = new Map<string, string>();
    const loadBodies: Array<Record<string, any>> = [];
    const fetchFn: FetchLike = async (url, init) => {
      if (url.includes("oauth2.googleapis.com")) {
        return fakeResponse(200, JSON.stringify({ access_token: "tok", expires_in: 3600 }));
      }
      if (url.includes("storage.googleapis.com/upload/")) {
        const name = decodeURIComponent(new URL(url).searchParams.get("name")!);
        gcsObjects.set(name, init?.body?.toString() ?? "");
        return fakeResponse(200, "{}");
      }
      if (url.includes("storage.googleapis.com/storage/v1/")) {
        const key = decodeURIComponent(url.split("/o/")[1]!.split("?")[0]!);
        const stored = gcsObjects.get(key);
        return stored === undefined ? fakeResponse(404, "not found") : fakeResponse(200, stored);
      }
      if (url.includes("bigquery.googleapis.com") && init?.method === "POST") {
        loadBodies.push(JSON.parse(init.body!.toString()));
        return fakeResponse(200, JSON.stringify({ status: { state: "DONE" } }));
      }
      return fakeResponse(500, `unexpected ${init?.method} ${url}`);
    };

    const sinks = warehouseSinksFromEnv(
      {
        WAREHOUSE_BIGQUERY_PROJECT_ID: "test-project",
        WAREHOUSE_BIGQUERY_DATASET: "streampay_payroll",
        WAREHOUSE_BIGQUERY_STAGING_URI: "gs://staging/wh",
        WAREHOUSE_GCP_CREDENTIALS_JSON: JSON.stringify({
          client_email: sa.clientEmail,
          private_key: sa.privateKey,
        }),
      },
      { fetch: fetchFn, now: fixedNow, sleep: async () => {} }
    );
    assert.equal(sinks[0]!.name, "bigquery");
    const exporter = new WarehouseExporter(db, sinks);
    const manifest = await exporter.export({ mode: "incremental", runId: "run-bq", now: "2026-12-01T11:00:00.000Z" });
    assert.equal(manifest.totals.rows, 1);
    assert.equal(exporter.getCheckpoint().lastSeq, 1);
    assert.ok(gcsObjects.has("wh/events/dt=2026-12-01/token=USDC/part-run-bq.ndjson"));
    assert.ok(gcsObjects.has("wh/_manifests/run-bq.json"));
    assert.equal(loadBodies.length, 1);
    assert.deepEqual(loadBodies[0]!.configuration.load.sourceUris, [
      "gs://staging/wh/events/dt=2026-12-01/token=USDC/part-run-bq.ndjson",
    ]);
  });
});
