import Database from "better-sqlite3";
import { WarehouseExporter } from "./exporter.js";
import { LocalFsS3Sink } from "./sinks.js";
import type { WarehouseExportMode } from "./types.js";

function parseArgs(argv: string[]) {
  let dbPath = process.env.DATABASE_PATH ?? "./data/indexer.db";
  let outDir = process.env.WAREHOUSE_S3_LOCAL_DIR ?? "./warehouse-out";
  let prefix = process.env.WAREHOUSE_S3_PREFIX ?? "streampay-warehouse";
  let mode: WarehouseExportMode = "incremental";
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--db" && argv[i + 1]) dbPath = argv[++i]!;
    else if (arg === "--out" && argv[i + 1]) outDir = argv[++i]!;
    else if (arg === "--prefix" && argv[i + 1]) prefix = argv[++i]!;
    else if (arg === "--mode" && argv[i + 1]) {
      mode = argv[++i] === "backfill" ? "backfill" : "incremental";
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }
  return { dbPath, outDir, prefix, mode, dryRun };
}

async function main() {
  // Fail closed rather than silently exporting only to local disk when an
  // operator asked for BigQuery: no BigQuery client or staging uploader is
  // wired into this CLI yet, so there is no honest way to honour the request.
  if (process.env.WAREHOUSE_BIGQUERY_DATASET?.trim() || process.env.WAREHOUSE_BIGQUERY_STAGING_URI?.trim()) {
    throw new Error(
      "BigQuery warehouse export is not configured in this CLI: " +
        "WAREHOUSE_BIGQUERY_DATASET / WAREHOUSE_BIGQUERY_STAGING_URI are set, but no " +
        "BigQuery load client or staging uploader is wired. Unset them for a local-filesystem " +
        "export, or construct BigQueryWarehouseSink with a real client + uploadObject in code."
    );
  }
  const args = parseArgs(process.argv.slice(2));
  const db = new Database(args.dbPath);
  const sink = new LocalFsS3Sink(args.outDir, args.prefix);
  const exporter = new WarehouseExporter(db, [sink]);
  const manifest = await exporter.export({ mode: args.mode, dryRun: args.dryRun });
  console.log(JSON.stringify(manifest, null, 2));
  db.close();
}

main().catch((err) => {
  console.error("Warehouse export failed:", err);
  process.exit(1);
});
