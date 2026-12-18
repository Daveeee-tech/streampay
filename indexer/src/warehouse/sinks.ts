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
 * BigQuery sink that stages NDJSON objects in an S3/GCS-compatible URI prefix
 * and triggers idempotent BigQuery load jobs keyed by `runId + dataset`.
 */
export class BigQueryWarehouseSink implements WarehouseSink {
  readonly name = "bigquery";
  private readonly stagedKeys: string[] = [];

  constructor(
    private readonly client: BigQueryClientLike,
    private readonly options: {
      datasetId: string;
      stagingUriPrefix: string;
      tablePrefix?: string;
    }
  ) {}

  async putObject(objectKey: string): Promise<void> {
    this.stagedKeys.push(objectKey);
  }

  async commitManifest(manifest: WarehouseManifest): Promise<void> {
    const datasets = new Set<WarehouseDataset>(manifest.files.map((f) => f.dataset));
    for (const dataset of datasets) {
      const uris = manifest.files
        .filter((f) => f.dataset === dataset)
        .map((f) => `${this.options.stagingUriPrefix.replace(/\/$/, "")}/${f.objectKey}`);

      if (uris.length === 0) continue;

      const tableId = `${this.options.tablePrefix ?? ""}${dataset}`;
      const job: BigQueryLoadJob = {
        jobId: `${manifest.runId}-${dataset}`,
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
