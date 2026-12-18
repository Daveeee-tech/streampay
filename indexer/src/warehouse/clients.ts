import { createHash, createHmac, createSign } from "node:crypto";
import { WAREHOUSE_SCHEMA_REGISTRY } from "./schema.js";
import { BigQueryWarehouseSink, LocalFsS3Sink } from "./sinks.js";
import type {
  BigQueryClientLike,
  BigQueryLoadJob,
  WarehouseManifest,
  WarehouseSink,
} from "./types.js";

/**
 * Real, env-gated warehouse upload clients (#827): S3-compatible object
 * storage via SigV4-signed `fetch`, and BigQuery via its REST API with a
 * service-account JWT exchanged for an OAuth2 access token. No cloud SDK
 * dependency: Node's `fetch` + `node:crypto` cover both wire protocols.
 *
 * Fail-closed contract: partial configuration throws
 * `WarehouseConfigError` naming the missing variables (never their
 * values); no configuration yields no sinks, and the exporter then
 * refuses to advance its checkpoint past data written nowhere.
 */

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  }
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}>;

const defaultFetch: FetchLike = (input, init) =>
  fetch(input, init as RequestInit) as ReturnType<FetchLike>;

export class WarehouseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WarehouseConfigError";
  }
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function verifyContentHash(objectKey: string, content: Buffer | string, sha256: string): void {
  const actual = sha256Hex(content);
  if (actual !== sha256) {
    throw new Error(`SHA-256 mismatch for ${objectKey}: expected ${sha256}, got ${actual}`);
  }
}

async function expectOk(
  res: Awaited<ReturnType<FetchLike>>,
  what: string
): Promise<string> {
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`${what} failed: HTTP ${res.status}${body ? ` ${body.slice(0, 300)}` : ""}`);
  }
  return body;
}

/** Manifest files must match what this sink actually uploaded, hash for hash. */
function verifyStagedAgainstManifest(
  sinkName: string,
  staged: ReadonlyMap<string, string>,
  manifest: WarehouseManifest
): void {
  for (const file of manifest.files) {
    const uploadedHash = staged.get(file.objectKey);
    if (uploadedHash === undefined) {
      throw new Error(
        `${sinkName} cannot commit manifest ${manifest.runId}: ${file.objectKey} was never uploaded. ` +
          "Refusing to commit a manifest for missing objects or advance the export checkpoint."
      );
    }
    if (uploadedHash !== file.sha256) {
      throw new Error(
        `${sinkName} cannot commit manifest ${manifest.runId}: ${file.objectKey} uploaded sha256 ` +
          `${uploadedHash} does not match manifest sha256 ${file.sha256}.`
      );
    }
  }
}

function verifyManifestRoundTrip(
  sinkName: string,
  manifest: WarehouseManifest,
  roundTrippedJson: string
): void {
  let parsed: WarehouseManifest;
  try {
    parsed = JSON.parse(roundTrippedJson) as WarehouseManifest;
  } catch {
    throw new Error(`${sinkName} manifest verify failed for ${manifest.runId}: stored manifest is not JSON`);
  }
  const expected = new Map(manifest.files.map((f) => [f.objectKey, f.sha256]));
  const actual = new Map((parsed.files ?? []).map((f) => [f.objectKey, f.sha256]));
  const sameFiles =
    expected.size === actual.size &&
    [...expected].every(([key, hash]) => actual.get(key) === hash);
  if (parsed.runId !== manifest.runId || !sameFiles) {
    throw new Error(
      `${sinkName} manifest verify failed for ${manifest.runId}: stored manifest does not match ` +
        "the committed files/hashes. Refusing to advance the export checkpoint."
    );
  }
}

// ── S3-compatible sink (AWS S3, MinIO, R2, …) via SigV4 ────────────────────

export interface S3SinkConfig {
  bucket: string;
  /** Key prefix inside the bucket, e.g. "streampay-warehouse". */
  prefix?: string;
  region: string;
  /** S3-compatible endpoint, e.g. https://minio.example.com. Default: AWS. */
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Path-style addressing (endpoint/bucket/key); default for custom endpoints. */
  pathStyle?: boolean;
  fetch?: FetchLike;
  now?: () => Date;
}

function amzDate(now: Date): { date: string; timestamp: string } {
  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { date: timestamp.slice(0, 8), timestamp };
}

/** RFC 3986 encoding for one path segment (SigV4 canonical URI). */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export class S3WarehouseSink implements WarehouseSink {
  readonly name = "s3";
  private readonly staged = new Map<string, string>();
  private readonly fetchFn: FetchLike;
  private readonly nowFn: () => Date;

  constructor(private readonly config: S3SinkConfig) {
    if (!config.bucket?.trim()) throw new WarehouseConfigError("S3 warehouse sink requires a bucket");
    if (!config.region?.trim()) throw new WarehouseConfigError("S3 warehouse sink requires a region");
    if (!config.accessKeyId?.trim() || !config.secretAccessKey?.trim()) {
      throw new WarehouseConfigError("S3 warehouse sink requires access key id and secret access key");
    }
    this.fetchFn = config.fetch ?? defaultFetch;
    this.nowFn = config.now ?? (() => new Date());
  }

  private fullKey(objectKey: string): string {
    const prefix = (this.config.prefix ?? "").replace(/^\/+|\/+$/g, "");
    return prefix ? `${prefix}/${objectKey}` : objectKey;
  }

  private objectUrl(key: string): { url: string; host: string; canonicalUri: string } {
    const encodedKey = key.split("/").map(encodeSegment).join("/");
    // Hive partition segments contain "=" (dt=2026-12-01). The SigV4
    // canonical URI encodes it as %3D (and S3 recomputes the same), but
    // the wire URL keeps the literal "=" so object keys stay readable
    // partition paths in every S3-compatible store.
    const wireKey = encodedKey.replace(/%3D/g, "=");
    const pathStyle = this.config.pathStyle ?? this.config.endpoint !== undefined;
    if (this.config.endpoint) {
      const base = new URL(this.config.endpoint);
      const canonicalUri = pathStyle
        ? `/${encodeSegment(this.config.bucket)}/${encodedKey}`
        : `/${encodedKey}`;
      const wireUri = pathStyle
        ? `/${encodeSegment(this.config.bucket)}/${wireKey}`
        : `/${wireKey}`;
      const host = pathStyle ? base.host : `${this.config.bucket}.${base.host}`;
      return { url: `${base.protocol}//${host}${wireUri}`, host, canonicalUri };
    }
    const host = pathStyle
      ? `s3.${this.config.region}.amazonaws.com`
      : `${this.config.bucket}.s3.${this.config.region}.amazonaws.com`;
    const canonicalUri = pathStyle
      ? `/${encodeSegment(this.config.bucket)}/${encodedKey}`
      : `/${encodedKey}`;
    const wireUri = pathStyle
      ? `/${encodeSegment(this.config.bucket)}/${wireKey}`
      : `/${wireKey}`;
    return { url: `https://${host}${wireUri}`, host, canonicalUri };
  }

  private async signedRequest(
    method: "PUT" | "GET" | "HEAD",
    objectKey: string,
    content?: Buffer | string,
    contentType?: string
  ): Promise<Awaited<ReturnType<FetchLike>>> {
    const key = this.fullKey(objectKey);
    const { url, host, canonicalUri } = this.objectUrl(key);
    const payloadHash = sha256Hex(content ?? "");
    const { date, timestamp } = amzDate(this.nowFn());
    const headers: Record<string, string> = {
      host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": timestamp,
    };
    if (contentType) headers["content-type"] = contentType;
    if (method === "PUT") {
      headers["x-amz-meta-sha256"] = payloadHash;
    }
    if (this.config.sessionToken) headers["x-amz-security-token"] = this.config.sessionToken;

    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames.map((n) => `${n}:${headers[n]!.trim()}\n`).join("");
    const canonicalRequest = [
      method,
      canonicalUri,
      "",
      canonicalHeaders,
      signedHeaderNames.join(";"),
      payloadHash,
    ].join("\n");
    const scope = `${date}/${this.config.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      timestamp,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const hmac = (keyMaterial: Buffer | string, data: string) =>
      createHmac("sha256", keyMaterial).update(data).digest();
    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${this.config.secretAccessKey}`, date), this.config.region), "s3"),
      "aws4_request"
    );
    const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaderNames.join(";")}, Signature=${signature}`;
    // `host` is set by fetch from the URL; sending it explicitly is rejected
    // by some runtimes, and the signature covers the same value either way.
    const { host: _host, ...wireHeaders } = headers;
    return this.fetchFn(url, { method, headers: wireHeaders, body: content });
  }

  async putObject(objectKey: string, content: Buffer | string, sha256: string): Promise<void> {
    verifyContentHash(objectKey, content, sha256);
    const res = await this.signedRequest("PUT", objectKey, content, "application/x-ndjson");
    await expectOk(res, `S3 PUT ${this.fullKey(objectKey)}`);
    this.staged.set(objectKey, sha256);
  }

  /**
   * Verify every manifest object exists remotely with the right size and
   * recorded hash, then write the manifest and read it back byte-for-byte
   * (semantically) before the exporter may advance its checkpoint.
   */
  async commitManifest(manifest: WarehouseManifest): Promise<void> {
    verifyStagedAgainstManifest("S3 warehouse sink", this.staged, manifest);
    for (const file of manifest.files) {
      const head = await this.signedRequest("HEAD", file.objectKey);
      await expectOk(head, `S3 HEAD ${this.fullKey(file.objectKey)}`);
      const length = head.headers.get("content-length");
      if (length !== null && Number(length) !== file.byteSize) {
        throw new Error(
          `S3 manifest verify failed for ${manifest.runId}: ${file.objectKey} remote size ` +
            `${length} != manifest byteSize ${file.byteSize}`
        );
      }
      const remoteHash = head.headers.get("x-amz-meta-sha256");
      if (remoteHash !== null && remoteHash !== file.sha256) {
        throw new Error(
          `S3 manifest verify failed for ${manifest.runId}: ${file.objectKey} remote sha256 ` +
            `${remoteHash} != manifest sha256 ${file.sha256}`
        );
      }
    }
    const manifestKey = `_manifests/${manifest.runId}.json`;
    const manifestJson = JSON.stringify(manifest, null, 2);
    const put = await this.signedRequest("PUT", manifestKey, manifestJson, "application/json");
    await expectOk(put, `S3 PUT ${this.fullKey(manifestKey)}`);
    const get = await this.signedRequest("GET", manifestKey);
    const roundTripped = await expectOk(get, `S3 GET ${this.fullKey(manifestKey)}`);
    verifyManifestRoundTrip("S3 warehouse sink", manifest, roundTripped);
  }
}

// ── Google service-account auth (shared by BigQuery + GCS staging) ─────────

export interface GoogleServiceAccountConfig {
  clientEmail: string;
  /** PEM private key; literal "\n" escapes are unescaped. */
  privateKey: string;
  fetch?: FetchLike;
  now?: () => Date;
  tokenUrl?: string;
}

const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/bigquery",
  "https://www.googleapis.com/auth/devstorage.read_write",
].join(" ");

function base64Url(data: string | Buffer): string {
  return Buffer.from(data).toString("base64url");
}

export class GoogleServiceAccountAuth {
  private readonly fetchFn: FetchLike;
  private readonly nowFn: () => Date;
  private cached: { token: string; expiresAtMs: number } | null = null;

  constructor(private readonly config: GoogleServiceAccountConfig) {
    if (!config.clientEmail?.trim() || !config.privateKey?.trim()) {
      throw new WarehouseConfigError(
        "Google warehouse client requires a service-account email and private key"
      );
    }
    this.fetchFn = config.fetch ?? defaultFetch;
    this.nowFn = config.now ?? (() => new Date());
  }

  /** Signed JWT assertion (RS256) for the OAuth2 token exchange. */
  buildAssertion(): string {
    const nowSec = Math.floor(this.nowFn().getTime() / 1000);
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64Url(
      JSON.stringify({
        iss: this.config.clientEmail,
        sub: this.config.clientEmail,
        aud: this.config.tokenUrl ?? "https://oauth2.googleapis.com/token",
        scope: GOOGLE_SCOPES,
        iat: nowSec,
        exp: nowSec + 3600,
      })
    );
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claims}`);
    const signature = signer.sign(
      this.config.privateKey.replace(/\\n/g, "\n"),
      "base64url"
    );
    return `${header}.${claims}.${signature}`;
  }

  async accessToken(): Promise<string> {
    const nowMs = this.nowFn().getTime();
    if (this.cached && this.cached.expiresAtMs - 60_000 > nowMs) return this.cached.token;
    const res = await this.fetchFn(this.config.tokenUrl ?? "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body:
        "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer" +
        `&assertion=${encodeURIComponent(this.buildAssertion())}`,
    });
    const body = await expectOk(res, "Google OAuth2 token exchange");
    const parsed = JSON.parse(body) as { access_token?: string; expires_in?: number };
    if (!parsed.access_token) {
      throw new Error("Google OAuth2 token exchange returned no access_token");
    }
    this.cached = {
      token: parsed.access_token,
      expiresAtMs: nowMs + (parsed.expires_in ?? 3600) * 1000,
    };
    return this.cached.token;
  }
}

// ── GCS staging uploader (BigQuery load jobs read gs:// URIs) ─────────────

/**
 * Uploads one object to a `gs://bucket/key` URI via the GCS JSON API.
 * This is the real `uploadObject` the BigQuery sink requires.
 */
export function gcsStagingUploader(
  auth: GoogleServiceAccountAuth,
  fetchFn: FetchLike = defaultFetch
): (uri: string, content: Buffer | string, sha256: string) => Promise<void> {
  return async (uri, content, sha256) => {
    verifyContentHash(uri, content, sha256);
    const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
    if (!match) {
      throw new WarehouseConfigError(
        `BigQuery staging URI must be gs://bucket/prefix (load jobs cannot read other schemes), got ${uri}`
      );
    }
    const [, bucket, key] = match;
    const token = await auth.accessToken();
    const url =
      `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket!)}` +
      `/o?uploadType=media&name=${encodeURIComponent(key!)}`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": key!.endsWith(".json") ? "application/json" : "application/x-ndjson",
        "x-goog-meta-sha256": sha256,
      },
      body: content,
    });
    await expectOk(res, `GCS upload ${uri}`);
  };
}

/** Reads one `gs://bucket/key` object back as text (manifest verification). */
export function gcsObjectReader(
  auth: GoogleServiceAccountAuth,
  fetchFn: FetchLike = defaultFetch
): (uri: string) => Promise<string> {
  return async (uri) => {
    const match = /^gs:\/\/([^/]+)\/(.+)$/.exec(uri);
    if (!match) throw new WarehouseConfigError(`expected a gs:// URI, got ${uri}`);
    const [, bucket, key] = match;
    const token = await auth.accessToken();
    const url =
      `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket!)}` +
      `/o/${encodeURIComponent(key!)}?alt=media`;
    const res = await fetchFn(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    return expectOk(res, `GCS download ${uri}`);
  };
}

// ── BigQuery REST load-job client ──────────────────────────────────────────

export interface BigQueryRestClientConfig extends GoogleServiceAccountConfig {
  projectId: string;
  /** Job location, e.g. "US" / "EU". Must match the dataset location. */
  location?: string;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  apiBaseUrl?: string;
}

interface BigQueryJobResource {
  status?: {
    state?: string;
    errorResult?: { message?: string; reason?: string };
  };
}

export class BigQueryRestClient implements BigQueryClientLike {
  private readonly auth: GoogleServiceAccountAuth;
  private readonly fetchFn: FetchLike;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(private readonly config: BigQueryRestClientConfig) {
    if (!config.projectId?.trim()) {
      throw new WarehouseConfigError("BigQuery warehouse client requires a project id");
    }
    this.auth = new GoogleServiceAccountAuth(config);
    this.fetchFn = config.fetch ?? defaultFetch;
    this.sleepFn = config.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Exposed so the GCS staging uploader shares one token cache. */
  get googleAuth(): GoogleServiceAccountAuth {
    return this.auth;
  }

  private jobsUrl(jobId?: string): string {
    const base = (this.config.apiBaseUrl ?? "https://bigquery.googleapis.com/bigquery/v2").replace(/\/$/, "");
    const project = encodeURIComponent(this.config.projectId);
    if (!jobId) return `${base}/projects/${project}/jobs`;
    const location = this.config.location
      ? `?location=${encodeURIComponent(this.config.location)}`
      : "";
    return `${base}/projects/${project}/jobs/${encodeURIComponent(jobId)}${location}`;
  }

  private loadJobBody(job: BigQueryLoadJob): Record<string, unknown> {
    const schemaEntry = job.dataset
      ? WAREHOUSE_SCHEMA_REGISTRY[`${job.dataset}@${job.schemaVersion}`]
      : undefined;
    return {
      jobReference: {
        projectId: this.config.projectId,
        jobId: job.jobId,
        ...(this.config.location ? { location: this.config.location } : {}),
      },
      configuration: {
        load: {
          sourceUris: job.sourceUris,
          destinationTable: {
            projectId: this.config.projectId,
            datasetId: job.datasetId,
            tableId: job.tableId,
          },
          sourceFormat: job.sourceFormat,
          writeDisposition: job.writeDisposition,
          // Partitioned writes: one DAY partition per `dt` (a DATE column),
          // clustered by token so per-asset payroll queries prune both.
          // The first load creates the table with this layout; an existing
          // unpartitioned table must be recreated by the operator.
          timePartitioning: { type: "DAY", field: "dt" },
          clustering: { fields: ["token"] },
          ...(schemaEntry
            ? {
                schema: {
                  fields: schemaEntry.columns.map((col) => ({
                    name: col.name,
                    type: col.type,
                    mode: col.nullable ? "NULLABLE" : "REQUIRED",
                  })),
                },
              }
            : { autodetect: true }),
        },
      },
    };
  }

  async loadPartition(job: BigQueryLoadJob): Promise<{ jobId: string; status: "DONE" }> {
    for (const uri of job.sourceUris) {
      if (!uri.startsWith("gs://")) {
        throw new WarehouseConfigError(
          `BigQuery load jobs can only read gs:// source URIs, got ${uri}`
        );
      }
    }
    const token = await this.auth.accessToken();
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    const created = await this.fetchFn(this.jobsUrl(), {
      method: "POST",
      headers,
      body: JSON.stringify(this.loadJobBody(job)),
    });
    if (created.status === 409) {
      // Deterministic jobId already exists: this run was already submitted
      // (crash/retry). Poll that job instead of loading the data twice.
      await created.text();
    } else {
      const body = await expectOk(created, `BigQuery load job ${job.jobId} create`);
      const resource = JSON.parse(body) as BigQueryJobResource;
      if (resource.status?.state === "DONE") {
        this.assertJobSucceeded(job.jobId, resource);
        return { jobId: job.jobId, status: "DONE" };
      }
    }
    return this.pollJob(job.jobId, headers);
  }

  private assertJobSucceeded(jobId: string, resource: BigQueryJobResource): void {
    const error = resource.status?.errorResult;
    if (error) {
      throw new Error(
        `BigQuery load job ${jobId} failed: ${error.reason ?? "error"} ${error.message ?? ""}`.trim()
      );
    }
  }

  private async pollJob(
    jobId: string,
    headers: Record<string, string>
  ): Promise<{ jobId: string; status: "DONE" }> {
    const intervalMs = this.config.pollIntervalMs ?? 2_000;
    const timeoutMs = this.config.pollTimeoutMs ?? 600_000;
    let waited = 0;
    for (;;) {
      const res = await this.fetchFn(this.jobsUrl(jobId), { method: "GET", headers });
      const body = await expectOk(res, `BigQuery load job ${jobId} poll`);
      const resource = JSON.parse(body) as BigQueryJobResource;
      if (resource.status?.state === "DONE") {
        this.assertJobSucceeded(jobId, resource);
        return { jobId, status: "DONE" };
      }
      if (waited >= timeoutMs) {
        throw new Error(
          `BigQuery load job ${jobId} did not finish within ${timeoutMs}ms ` +
            `(state=${resource.status?.state ?? "unknown"}); checkpoint not advanced`
        );
      }
      await this.sleepFn(intervalMs);
      waited += intervalMs;
    }
  }
}

// ── Environment factory (fail-closed on partial configuration) ────────────

export interface WarehouseEnvOptions {
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Explicit local output dir from the CLI `--out` flag. */
  localDir?: string;
  localPrefix?: string;
}

function present(env: Record<string, string | undefined>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function requireAll(
  sinkLabel: string,
  fields: Array<[envNames: string, value: string | undefined]>
): void {
  const missing = fields.filter(([, value]) => !value).map(([names]) => names);
  if (missing.length > 0) {
    throw new WarehouseConfigError(
      `${sinkLabel} warehouse sink is partially configured: missing ${missing.join(", ")}. ` +
        "Set all of them or none — refusing to export to a half-configured sink."
    );
  }
}

/**
 * Build the configured warehouse sinks from the environment.
 *
 * - S3: WAREHOUSE_S3_BUCKET (+ WAREHOUSE_S3_REGION/AWS_REGION,
 *   WAREHOUSE_S3_ACCESS_KEY_ID/AWS_ACCESS_KEY_ID,
 *   WAREHOUSE_S3_SECRET_ACCESS_KEY/AWS_SECRET_ACCESS_KEY; optional
 *   WAREHOUSE_S3_ENDPOINT, WAREHOUSE_S3_PREFIX,
 *   WAREHOUSE_S3_SESSION_TOKEN/AWS_SESSION_TOKEN, WAREHOUSE_S3_PATH_STYLE)
 * - BigQuery: WAREHOUSE_BIGQUERY_PROJECT_ID/GOOGLE_CLOUD_PROJECT,
 *   WAREHOUSE_BIGQUERY_DATASET, WAREHOUSE_BIGQUERY_STAGING_URI (gs://…),
 *   and service-account credentials via
 *   WAREHOUSE_GCP_CREDENTIALS_JSON/GOOGLE_APPLICATION_CREDENTIALS_JSON
 *   (inline JSON) or WAREHOUSE_GCP_SERVICE_ACCOUNT_EMAIL +
 *   WAREHOUSE_GCP_PRIVATE_KEY (GOOGLE_SERVICE_ACCOUNT_EMAIL /
 *   GOOGLE_PRIVATE_KEY also accepted). Optional
 *   WAREHOUSE_BIGQUERY_TABLE_PREFIX, WAREHOUSE_BIGQUERY_LOCATION.
 * - Local filesystem: WAREHOUSE_S3_LOCAL_DIR (or CLI --out), prefix
 *   WAREHOUSE_S3_PREFIX.
 * - WAREHOUSE_SINK=local|s3|bigquery (comma list) forces exactly those
 *   sinks and fails if any is unconfigured.
 *
 * No variables at all → no sinks (the exporter then fails closed on a
 * non-dry-run export). Partial variables for a sink → throw.
 */
export function warehouseSinksFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: WarehouseEnvOptions = {}
): WarehouseSink[] {
  const forced = present(env, "WAREHOUSE_SINK")
    ?.split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (forced) {
    for (const name of forced) {
      if (!["local", "s3", "bigquery"].includes(name)) {
        throw new WarehouseConfigError(
          `WAREHOUSE_SINK entry ${JSON.stringify(name)} is not one of local, s3, bigquery`
        );
      }
    }
  }
  const want = (name: string, configured: boolean) =>
    forced ? forced.includes(name) : configured;

  const sinks: WarehouseSink[] = [];

  // Local filesystem sink.
  const localDir = options.localDir ?? present(env, "WAREHOUSE_S3_LOCAL_DIR");
  if (want("local", localDir !== undefined)) {
    if (!localDir) {
      throw new WarehouseConfigError(
        "WAREHOUSE_SINK includes local but WAREHOUSE_S3_LOCAL_DIR (or --out) is not set"
      );
    }
    sinks.push(
      new LocalFsS3Sink(localDir, options.localPrefix ?? present(env, "WAREHOUSE_S3_PREFIX") ?? "streampay-warehouse")
    );
  }

  // S3-compatible sink.
  const s3Bucket = present(env, "WAREHOUSE_S3_BUCKET");
  const s3Region = present(env, "WAREHOUSE_S3_REGION", "AWS_REGION", "AWS_DEFAULT_REGION");
  const s3AccessKey = present(env, "WAREHOUSE_S3_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID");
  const s3Secret = present(env, "WAREHOUSE_S3_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY");
  const s3Endpoint = present(env, "WAREHOUSE_S3_ENDPOINT");
  const s3Any = Boolean(s3Bucket || s3Endpoint);
  if (want("s3", s3Any)) {
    requireAll("S3", [
      ["WAREHOUSE_S3_BUCKET", s3Bucket],
      ["WAREHOUSE_S3_REGION (or AWS_REGION)", s3Region],
      ["WAREHOUSE_S3_ACCESS_KEY_ID (or AWS_ACCESS_KEY_ID)", s3AccessKey],
      ["WAREHOUSE_S3_SECRET_ACCESS_KEY (or AWS_SECRET_ACCESS_KEY)", s3Secret],
    ]);
    const pathStyleRaw = present(env, "WAREHOUSE_S3_PATH_STYLE");
    sinks.push(
      new S3WarehouseSink({
        bucket: s3Bucket!,
        prefix: present(env, "WAREHOUSE_S3_PREFIX") ?? "streampay-warehouse",
        region: s3Region!,
        endpoint: s3Endpoint,
        accessKeyId: s3AccessKey!,
        secretAccessKey: s3Secret!,
        sessionToken: present(env, "WAREHOUSE_S3_SESSION_TOKEN", "AWS_SESSION_TOKEN"),
        pathStyle:
          pathStyleRaw === undefined ? undefined : pathStyleRaw === "1" || pathStyleRaw.toLowerCase() === "true",
        fetch: options.fetch,
        now: options.now,
      })
    );
  }

  // BigQuery sink (GCS staging + REST load jobs).
  const bqProject = present(env, "WAREHOUSE_BIGQUERY_PROJECT_ID", "GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT");
  const bqDataset = present(env, "WAREHOUSE_BIGQUERY_DATASET");
  const bqStaging = present(env, "WAREHOUSE_BIGQUERY_STAGING_URI");
  const credentialsJson = present(
    env,
    "WAREHOUSE_GCP_CREDENTIALS_JSON",
    "GOOGLE_APPLICATION_CREDENTIALS_JSON"
  );
  let clientEmail = present(env, "WAREHOUSE_GCP_SERVICE_ACCOUNT_EMAIL", "GOOGLE_SERVICE_ACCOUNT_EMAIL");
  let privateKey = present(env, "WAREHOUSE_GCP_PRIVATE_KEY", "GOOGLE_PRIVATE_KEY");
  if (credentialsJson) {
    let parsed: { client_email?: string; private_key?: string; project_id?: string };
    try {
      parsed = JSON.parse(credentialsJson) as typeof parsed;
    } catch {
      throw new WarehouseConfigError(
        "WAREHOUSE_GCP_CREDENTIALS_JSON is not valid JSON (expected a service-account key object)"
      );
    }
    clientEmail ??= parsed.client_email;
    privateKey ??= parsed.private_key;
  }
  const bqAny = Boolean(bqDataset || bqStaging || credentialsJson);
  if (want("bigquery", bqAny)) {
    requireAll("BigQuery", [
      ["WAREHOUSE_BIGQUERY_PROJECT_ID (or GOOGLE_CLOUD_PROJECT)", bqProject],
      ["WAREHOUSE_BIGQUERY_DATASET", bqDataset],
      ["WAREHOUSE_BIGQUERY_STAGING_URI", bqStaging],
      ["WAREHOUSE_GCP_SERVICE_ACCOUNT_EMAIL (or credentials JSON client_email)", clientEmail],
      ["WAREHOUSE_GCP_PRIVATE_KEY (or credentials JSON private_key)", privateKey],
    ]);
    if (!bqStaging!.startsWith("gs://")) {
      throw new WarehouseConfigError(
        "WAREHOUSE_BIGQUERY_STAGING_URI must be a gs:// URI: BigQuery load jobs cannot read s3:// or local paths"
      );
    }
    const client = new BigQueryRestClient({
      projectId: bqProject!,
      clientEmail: clientEmail!,
      privateKey: privateKey!,
      location: present(env, "WAREHOUSE_BIGQUERY_LOCATION"),
      fetch: options.fetch,
      now: options.now,
      sleep: options.sleep,
    });
    sinks.push(
      new BigQueryWarehouseSink(client, {
        datasetId: bqDataset!,
        stagingUriPrefix: bqStaging!,
        tablePrefix: present(env, "WAREHOUSE_BIGQUERY_TABLE_PREFIX"),
        uploadObject: gcsStagingUploader(client.googleAuth, options.fetch),
        readObject: gcsObjectReader(client.googleAuth, options.fetch),
      })
    );
  }

  return sinks;
}
