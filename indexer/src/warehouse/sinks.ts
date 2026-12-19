import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  BigQueryClientLike,
  BigQueryLoadJob,
  WarehouseDataset,
  WarehouseManifest,
  WarehouseSink,
} from "./types.js";

/**
 * Local filesystem / S3-compatible object layout sink.
 * Writes Hive-partitioned objects (`<prefix>/<dataset>/dt=.../token=.../part-*.ndjson`)
 * and `_manifests/<runId>.json` atomically.
 */
export class LocalFsS3Sink implements WarehouseSink {
  readonly name = "local-fs-s3";

  constructor(
    private readonly baseDir: string,
    private readonly prefix: string = "streampay-warehouse"
  ) {}

  async putObject(objectKey: string, content: Buffer | string, sha256: string): Promise<void> {
    const actualHash = createHash("sha256").update(content).digest("hex");
    if (actualHash !== sha256) {
      throw new Error(`SHA-256 mismatch for ${objectKey}: expected ${sha256}, got ${actualHash}`);
    }
    const targetPath = path.join(this.baseDir, this.prefix, objectKey);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, content);
  }

  async commitManifest(manifest: WarehouseManifest): Promise<void> {
    const manifestPath = path.join(
      this.baseDir,
      this.prefix,
      "_manifests",
      `${manifest.runId}.json`
    );
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  }
}

/**
 * Uploads one staged NDJSON object to its full staging URI (e.g. a GCS
 * object write). Required: without it the BigQuery sink has nowhere real
 * to put the bytes, so it fails closed instead of discarding them and
 * pointing load jobs at URIs that were never uploaded.
 */
export type BigQueryStagingUploader = (
  uri: string,
  content: Buffer | string,
  sha256: string
) => Promise<void>;

/** Reads one staged object back (manifest round-trip verification). */
export type BigQueryStagingReader = (uri: string) => Promise<string>;

/**
 * BigQuery sink that stages NDJSON objects in an S3/GCS-compatible URI prefix
 * and triggers idempotent BigQuery load jobs keyed by `runId + dataset`.
 *
 * Fail-closed: `putObject` throws unless a real `uploadObject` staging
 * uploader is configured, so the exporter never advances its checkpoint
 * past data that only existed in memory. A load-job client alone (mock or
 * real) is not enough — the bytes must land at the staging URI first.
 */
export class BigQueryWarehouseSink implements WarehouseSink {
  readonly name = "bigquery";
  private readonly staged = new Map<string, string>();

  constructor(
    private readonly client: BigQueryClientLike,
    private readonly options: {
      datasetId: string;
      stagingUriPrefix: string;
      tablePrefix?: string;
      uploadObject?: BigQueryStagingUploader;
      readObject?: BigQueryStagingReader;
    }
  ) {}

  private stagingUri(objectKey: string): string {
    return `${this.options.stagingUriPrefix.replace(/\/$/, "")}/${objectKey}`;
  }

  async putObject(objectKey: string, content: Buffer | string, sha256: string): Promise<void> {
    const actualHash = createHash("sha256").update(content).digest("hex");
    if (actualHash !== sha256) {
      throw new Error(`SHA-256 mismatch for ${objectKey}: expected ${sha256}, got ${actualHash}`);
    }
    if (!this.options.uploadObject) {
      throw new Error(
        "BigQuery warehouse sink is not configured: no staging uploader (uploadObject) " +
          "is wired, so NDJSON bytes cannot be uploaded to " +
          `${this.stagingUri(objectKey)}. Refusing to discard data or advance the export checkpoint.`
      );
    }
    await this.options.uploadObject(this.stagingUri(objectKey), content, sha256);
    this.staged.set(objectKey, sha256);
  }

  async commitManifest(manifest: WarehouseManifest): Promise<void> {
    if (!this.options.uploadObject) {
      throw new Error(
        "BigQuery warehouse sink is not configured: no staging uploader (uploadObject) " +
          "is wired, so the manifest cannot be uploaded. Refusing to start load jobs " +
          "or advance the export checkpoint."
      );
    }
    // Manifest verify: every listed file must have been uploaded by this
    // sink with exactly the hash the manifest claims.
    for (const file of manifest.files) {
      const uploadedHash = this.staged.get(file.objectKey);
      if (uploadedHash === undefined) {
        throw new Error(
          `BigQuery warehouse sink cannot commit manifest ${manifest.runId}: ` +
            `${file.objectKey} was never uploaded to staging. Refusing to start load jobs ` +
            "against missing objects or advance the export checkpoint."
        );
      }
      if (uploadedHash !== file.sha256) {
        throw new Error(
          `BigQuery warehouse sink cannot commit manifest ${manifest.runId}: ` +
            `${file.objectKey} uploaded sha256 ${uploadedHash} does not match manifest sha256 ${file.sha256}.`
        );
      }
    }
    // Persist the manifest itself next to the staged partitions and, when
    // a reader is wired, read it back and verify it before loading.
    const manifestKey = `_manifests/${manifest.runId}.json`;
    const manifestJson = JSON.stringify(manifest, null, 2);
    const manifestHash = createHash("sha256").update(manifestJson).digest("hex");
    await this.options.uploadObject(this.stagingUri(manifestKey), manifestJson, manifestHash);
    if (this.options.readObject) {
      const roundTripped = await this.options.readObject(this.stagingUri(manifestKey));
      let parsed: WarehouseManifest;
      try {
        parsed = JSON.parse(roundTripped) as WarehouseManifest;
      } catch {
        throw new Error(
          `BigQuery manifest verify failed for ${manifest.runId}: staged manifest is not JSON`
        );
      }
      const expected = new Map(manifest.files.map((f) => [f.objectKey, f.sha256]));
      const actual = new Map((parsed.files ?? []).map((f) => [f.objectKey, f.sha256]));
      const sameFiles =
        expected.size === actual.size &&
        [...expected].every(([key, hash]) => actual.get(key) === hash);
      if (parsed.runId !== manifest.runId || !sameFiles) {
        throw new Error(
          `BigQuery manifest verify failed for ${manifest.runId}: staged manifest does not match ` +
            "the committed files/hashes. Refusing to start load jobs or advance the checkpoint."
        );
      }
    }
    const datasets = new Set<WarehouseDataset>(manifest.files.map((f) => f.dataset));
    for (const dataset of datasets) {
      const uris = manifest.files
        .filter((f) => f.dataset === dataset)
        .map((f) => this.stagingUri(f.objectKey));

      if (uris.length === 0) continue;

      const tableId = `${this.options.tablePrefix ?? ""}${dataset}`;
      const job: BigQueryLoadJob = {
        jobId: `${manifest.runId}-${dataset}`,
        dataset,
        datasetId: this.options.datasetId,
        tableId,
        sourceUris: uris,
        sourceFormat: "NEWLINE_DELIMITED_JSON",
        writeDisposition: manifest.mode === "backfill" ? "WRITE_TRUNCATE" : "WRITE_APPEND",
        schemaVersion: manifest.schemaVersion,
      };
      await this.client.loadPartition(job);
    }
  }
}

/** In-memory mock BigQuery client for CI and unit tests (no live cloud calls). */
export class MockBigQueryClient implements BigQueryClientLike {
  readonly jobs: BigQueryLoadJob[] = [];
  private readonly seenJobIds = new Set<string>();

  async loadPartition(job: BigQueryLoadJob): Promise<{ jobId: string; status: "DONE" }> {
    if (!this.seenJobIds.has(job.jobId)) {
      this.seenJobIds.add(job.jobId);
      this.jobs.push(job);
    }
    return { jobId: job.jobId, status: "DONE" };
  }
}
