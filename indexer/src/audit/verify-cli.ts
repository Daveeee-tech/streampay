/**
 * Offline verification for audit export bundles (issue #803).
 *
 * Usage:
 *   node dist/audit/verify-cli.js bundle.json --pubkey G...
 *   node dist/audit/verify-cli.js records.csv --manifest manifest.json --pubkey G...
 *
 * No network, no indexer: the bundle and the operator public key pinned out
 * of band are the whole input. `--pubkey` is required — without it a forged
 * bundle signed by an attacker's key would verify against the key named in
 * its own manifest. The only escape is an explicit `--allow-unpinned`,
 * which checks internal consistency only, prints a loud warning, never
 * reports OK, and exits 3 even when internally consistent — an unpinned
 * pass must never look like success to a script checking `$?`. Exit
 * status is 0 only when the manifest signature and the full hash chain
 * verify against the pinned key; coverage warnings from the signed manifest
 * are printed either way, because a bundle can be authentic and still
 * cover a range with known gaps. Malformed input fails with a named error,
 * never a stack trace.
 */
import { readFileSync } from "node:fs";
import {
  parseAuditCsv,
  verifyAuditBundle,
  type AuditBundle,
  type AuditManifest,
} from "./audit-export.js";

function fail(message: string): never {
  console.error(`audit-verify: ${message}`);
  process.exit(2);
}

const args = process.argv.slice(2);
let bundlePath: string | undefined;
let manifestPath: string | undefined;
let pinnedPublicKey: string | undefined;
let allowUnpinned = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--manifest") manifestPath = args[++i] ?? fail("--manifest needs a path");
  else if (arg === "--pubkey") pinnedPublicKey = args[++i] ?? fail("--pubkey needs a Stellar public key");
  else if (arg === "--allow-unpinned") allowUnpinned = true;
  else if (arg.startsWith("--")) fail(`unknown flag ${arg}`);
  else if (bundlePath === undefined) bundlePath = arg;
  else fail(`unexpected argument ${arg}`);
}
if (!bundlePath) {
  fail("usage: verify-cli.js bundle.json --pubkey G... | records.csv --manifest manifest.json --pubkey G...");
}
if (!pinnedPublicKey && !allowUnpinned) {
  fail(
    "--pubkey is required: without the operator key pinned out of band, a forged bundle " +
      "verifies against the key named in its own manifest. Pass --pubkey G... or, to check " +
      "internal consistency only, --allow-unpinned.",
  );
}

function readJsonFile(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    fail(`cannot read ${what} file ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(text!);
  } catch {
    fail(`${what} file ${path} is not valid JSON; the bundle is malformed or truncated`);
  }
}

let bundle: AuditBundle;
if (bundlePath.endsWith(".csv")) {
  if (!manifestPath) fail("a CSV export needs its manifest: --manifest manifest.json");
  const manifest = readJsonFile(manifestPath, "manifest") as AuditManifest;
  let csvText: string;
  try {
    csvText = readFileSync(bundlePath, "utf8");
  } catch (err) {
    fail(`cannot read records file ${bundlePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    bundle = { manifest, records: parseAuditCsv(csvText!) };
  } catch (err) {
    fail(`records file ${bundlePath} is not a valid audit CSV export: ${err instanceof Error ? err.message : String(err)}`);
  }
} else {
  const parsed = readJsonFile(bundlePath, "bundle");
  if (parsed === null || typeof parsed !== "object" || !("manifest" in parsed) || !("records" in parsed)) {
    fail(`bundle file ${bundlePath} is not an audit export bundle (expected an object with manifest and records)`);
  }
  bundle = parsed as AuditBundle;
}

const result = verifyAuditBundle(bundle, { pinnedPublicKey });
const { manifest } = bundle;
if (manifest && typeof manifest === "object" && manifest.range) {
  console.log(
    `range ${manifest.range.fromLedger}-${manifest.range.toLedger}: ${result.recordCount} record(s), ` +
      `chain head ${result.chainHead ?? "none"}, complete=${manifest.complete}, finalPage=${manifest.finalPage ?? "unknown"}, signer ${manifest.signerPublicKey}` +
      (pinnedPublicKey ? " (pinned)" : " (NOT pinned)"),
  );
}
for (const warning of result.warnings) console.log(`coverage warning: ${warning}`);
if (!result.ok) {
  for (const error of result.errors) console.error(`FAIL: ${error}`);
  process.exit(1);
}
if (!pinnedPublicKey) {
  console.error(
    "WARNING: --allow-unpinned: the signer was NOT checked against an operator key pinned out of band. " +
      "Anyone can produce a bundle that passes this check.",
  );
  console.log("UNPINNED: manifest signature and hash chain are internally consistent; signer identity NOT verified");
  // Distinct non-zero exit: internal consistency without a pinned signer
  // is not a successful verification, and automation must not read it as one.
  process.exit(3);
}
console.log("OK: manifest signature and hash chain verify against the pinned operator key");
