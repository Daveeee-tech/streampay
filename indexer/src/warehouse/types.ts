export type WarehouseDataset = "events" | "streams" | "analytics";
export type WarehouseExportMode = "incremental" | "backfill";
export type WarehouseExportFormat = "ndjson";

export interface WarehouseFileEntry {
  dataset: WarehouseDataset;
  partitionKey: string;
  objectKey: string;
  rowCount: number;
  byteSize: number;
  sha256: string;
}

export interface WarehouseCursorCheckpoint {
  lastSeq: number;
  lastLedger: number;
  lastRetractedAt: string | null;
}

export interface WarehouseManifest {
  schemaVersion: string;
  runId: string;
  mode: WarehouseExportMode;
  format: WarehouseExportFormat;
  createdAt: string;
  dryRun: boolean;
  ledgerRange: {
    min: number | null;
    max: number | null;
  };
  seqRange: {
    min: number | null;
    max: number | null;
  };
  cursorCheckpoint: WarehouseCursorCheckpoint;
  files: WarehouseFileEntry[];
  totals: {
    files: number;
    rows: number;
    bytes: number;
    retractions: number;
  };
}

export interface WarehouseSink {
  readonly name: string;
  putObject(objectKey: string, content: Buffer | string, sha256: string): Promise<void>;
  commitManifest(manifest: WarehouseManifest): Promise<void>;
}

export interface BigQueryLoadJob {
  jobId: string;
  /** Logical dataset (events/streams/analytics); selects the schema-registry entry. */
  dataset?: WarehouseDataset;
  datasetId: string;
  tableId: string;
  sourceUris: string[];
  sourceFormat: "NEWLINE_DELIMITED_JSON";
  writeDisposition: "WRITE_APPEND" | "WRITE_TRUNCATE";
  schemaVersion: string;
}

export interface BigQueryClientLike {
  loadPartition(job: BigQueryLoadJob): Promise<{ jobId: string; status: "DONE" }>;
}

export interface WarehouseExportOptions {
  mode?: WarehouseExportMode;
  dryRun?: boolean;
  now?: string;
  runId?: string;
  datasets?: WarehouseDataset[];
}
