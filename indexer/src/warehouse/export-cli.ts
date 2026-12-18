import Database from "better-sqlite3";
import { WarehouseExporter } from "./exporter.js";
import { warehouseSinksFromEnv } from "./clients.js";
import type { WarehouseExportMode } from "./types.js";

function parseArgs(argv: string[]) {
  let dbPath = process.env.DATABASE_PATH ?? "./data/indexer.db";
  // Only an explicit --out (or WAREHOUSE_S3_LOCAL_DIR) selects the local
  // sink; with no sink configured at all a non-dry-run export fails
  // closed instead of silently writing to a default local directory.
  let outDir: string | undefined;
  let prefix: string | undefined;
  let mode: WarehouseExportMode = "incremental";
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--db" && argv[i + 1]) dbPath = argv[++i]!;
    else if (arg === "--out" && argv[i + 1]) outDir = argv[++i]!;
    else if (arg === "--prefix" && argv[i + 1]) prefix = argv[++i]!;
    else if (arg === "--mode" && argv[i + 1]) {
      const value = argv[++i]!;
      if (value !== "backfill" && value !== "incremental") {
        throw new Error(`--mode must be incremental or backfill, got ${JSON.stringify(value)}`);
      }
      mode = value;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return { dbPath, outDir, prefix, mode, dryRun };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // Real env-gated sinks: S3-compatible (SigV4), BigQuery (GCS staging +
  // REST load jobs), and/or local filesystem. Partial configuration for
  // any sink throws here, before the database is even opened.
  const sinks = warehouseSinksFromEnv(process.env, {
    localDir: args.outDir,
    localPrefix: args.prefix,
  });
  if (sinks.length === 0 && !args.dryRun) {
    throw new Error(
      "no warehouse sink is configured: set WAREHOUSE_S3_BUCKET (+ region/credentials), " +
        "WAREHOUSE_BIGQUERY_* (+ GCP service-account credentials), or " +
        "WAREHOUSE_S3_LOCAL_DIR / --out for a local export. Refusing to advance the " +
        "export checkpoint past data written nowhere (use --dry-run to preview)."
    );
  }
  const db = new Database(args.dbPath);
  try {
    const exporter = new WarehouseExporter(db, sinks);
    const manifest = await exporter.export({ mode: args.mode, dryRun: args.dryRun });
    console.log(JSON.stringify(manifest, null, 2));
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error("Warehouse export failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
