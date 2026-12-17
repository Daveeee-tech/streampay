/**
 * Signed, hash-chained audit log export (issue #803).
 *
 * An export bundle is a page of journalled events — governance actions
 * (policy/template/oracle changes) and stream lifecycle events from both the
 * core and admin contracts — in deterministic order, each record carrying the
 * hash of the previous one, plus a manifest (range, counts, chain head,
 * coverage warnings) signed with the operator's Ed25519 key. An external
 * auditor verifies the bundle offline with `verify-cli.ts`: no indexer, no
 * network, only the bundle and the operator public key they pinned out of
 * band. Tampering with any record, reordering, dropping or inserting one
 * breaks the chain; tampering with the manifest breaks the signature.
 *
 * Trust model, stated plainly (cf. docs/ATTESTATION.md): the signature proves
 * the bundle is what the holder of the operator key exported, and the chain
 * proves the records in it are internally consistent and complete *as
 * exported*. Neither proves the indexer saw every onchain event — that is
 * what the coverage section is for. Gaps the indexer knows about (a range
 * starting before its certified history, ending past its indexed tip,
 * records journalled before contract ids were persisted) are reported as
 * explicit warnings in the signed manifest, never silently omitted. The
 * auditor's remaining check is against the chain itself: every record names
 * its ledger, transaction hash and contract id, so any record can be
 * re-derived from Soroban RPC `getEvents`.
 *
 * Redaction (docs/PRIVACY.md): an audit export is the opposite surface from
 * telemetry. Public onchain identifiers — addresses, contract ids, tx
 * hashes, amounts — are exported in full, because verifying against the
 * chain is the point. What never leaves is offchain telemetry/PII that may
 * have ridden along in a payload: trace/span ids, IPs, emails, user agents
 * and similar keys are stripped recursively before hashing, so the exported
 * record is exactly the record the chain commits to.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";

export const AUDIT_SCHEMA = "streampay.audit-export/v1";
export const AUDIT_RECORD_PREFIX = "STREAMPAY_AUDIT_RECORD_V1\0";
export const AUDIT_MANIFEST_PREFIX = "STREAMPAY_AUDIT_MANIFEST_V1\0";
export const AUDIT_GENESIS_PREFIX = "STREAMPAY_AUDIT_GENESIS_V1\0";
export const AUDIT_CURSOR_PREFIX = "STREAMPAY_AUDIT_CURSOR_V1\0";
const AUDIT_CURSOR_KEY_PREFIX = "STREAMPAY_AUDIT_CURSOR_KEY_V1\0";

/** Hash every chain starts from; the first record's `prevHash`. */
export const AUDIT_GENESIS_HASH = createHash("sha256").update(AUDIT_GENESIS_PREFIX).digest("hex");

export type AuditCategory = "governance" | "policy" | "template" | "oracle" | "stream" | "other";

/**
 * Event-name → audit category. Governance/policy/template/oracle are the
 * administrative trail issue #803 names; everything else the journal holds is
 * stream lifecycle or `other`, and is exported too — an export that silently
 * filtered the journal could not reconcile its counts to the indexer.
 */
const CATEGORY_BY_NAME: Record<string, AuditCategory> = {
  governance_action_proposed: "governance",
  governance_action_signed: "governance",
  governance_action_executed: "governance",
  governance_action_vetoed: "governance",
  governance_signers_set: "governance",
  contract_frozen_state_changed: "governance",
  contract_upgraded: "governance",
  upgrade_proposed: "governance",
  upgrade_cancelled: "governance",
  fee_withdrawn: "governance",
  policy_initialized: "policy",
  policy_asset_queued: "policy",
  policy_asset_executed: "policy",
  policy_handoff_proposed: "policy",
  policy_handoff_accepted: "policy",
  policy_handoff_cancelled: "policy",
  stream_policy_set: "policy",
  template_approved: "template",
  template_instantiated: "template",
  oracle_config_updated: "oracle",
  oracle_time_reported: "oracle",
  oracle_stale_fallback: "oracle",
};

export function auditCategory(name: string): AuditCategory {
  return CATEGORY_BY_NAME[name] ?? (name.startsWith("stream") || name === "withdrawn" ? "stream" : "other");
}

/**
 * Governance/policy/template/oracle event names the ingester must subscribe
 * to for the audit trail to exist at all. Before #803 the topic filters named
 * only stream lifecycle events, so governance traffic from either contract
 * was never journalled.
 */
export const AUDIT_GOVERNANCE_EVENT_NAMES = Object.keys(CATEGORY_BY_NAME).sort();

/** One journal row, as the store hands it to the exporter. */
export interface AuditSourceEvent {
  id: string;
  name: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string | null;
  contractId: string | null;
  streamId: string | null;
  data: Record<string, unknown>;
}

export interface AuditRecord {
  /** Position in the full range export, 0-based; pages continue the count. */
  seq: number;
  id: string;
  name: string;
  category: AuditCategory;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string | null;
  contractId: string | null;
  streamId: string | null;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface AuditCoverage {
  /** First ledger present in the journal, or null when it is empty. */
  journalFloorLedger: number | null;
  /** Ledger from which the indexer certifies complete event history, if known. */
  completeHistoryStartLedger: number | null;
  /** Highest ledger the ingester reports having processed, if known. */
  indexedThroughLedger: number | null;
  /**
   * First ledger of the contiguous segment the ingest pipeline proved
   * complete while subscribed to the governance/policy/template/oracle
   * event names. Before #803 the ingester never subscribed to them, so
   * ranges starting before this ledger may silently lack governance
   * records unless the manifest warns. Null when no governance-filtered
   * window has ever completed — individual event ingest and a configured
   * start ledger certify nothing.
   */
  governanceIngestionStartLedger: number | null;
  /** Explicit coverage warnings; empty means none were detected. */
  warnings: string[];
}

export interface AuditManifest {
  schema: typeof AUDIT_SCHEMA;
  /** ISO timestamp of the export; informational, covered by the signature. */
  exportedAt: string;
  networkPassphrase: string | null;
  /** Contracts the operator declares this indexer governs (core + admin). */
  contractIds: string[];
  range: { fromLedger: number; toLedger: number };
  ordering: string;
  counts: {
    /** Journal rows in the full requested range — reconciles to the indexer. */
    totalInRange: number;
    /** Records in this page. */
    returned: number;
    /**
     * Duplicate source rows dropped before chaining (reorg/redelivery),
     * cumulative across the pages of this export up to and including this
     * page. `totalInRange - duplicatesDropped` is the unique record count
     * a complete/final export must hold.
     */
    duplicatesDropped: number;
    byCategory: Record<string, number>;
    byName: Record<string, number>;
  };
  /** Seq of the first record in this page (0 for the first page). */
  firstSeq: number;
  /** Hash the first record chains from (genesis, or the previous page head). */
  prevChainHead: string;
  /** Hash of the last record in this page; genesis when the page is empty. */
  chainHead: string;
  /**
   * True only when this bundle alone is the whole range: it starts at the
   * first record (seq 0, genesis prevHash) and reaches the end. A later
   * page is never "complete" on its own, however it ends.
   */
  complete: boolean;
  /** True when this page reaches the end of the range (no next page). */
  finalPage: boolean;
  /** Opaque cursor for the next page, or null when complete. */
  nextCursor: string | null;
  coverage: AuditCoverage;
  signerPublicKey: string;
  /** Base64 Ed25519 signature over the manifest digest (see below). */
  signature: string;
}

export interface AuditBundle {
  manifest: AuditManifest;
  records: AuditRecord[];
}

/** Resumption state carried between pages; opaque to clients. */
export interface AuditCursor {
  fromLedger: number;
  toLedger: number;
  afterLedger: number;
  afterId: string;
  seq: number;
  prevHash: string;
  /**
   * Duplicate source rows dropped on earlier pages of this export, so the
   * final page's manifest can reconcile records present against
   * `counts.totalInRange` (which counts journal rows, duplicates
   * included). Absent on cursors issued before this field existed.
   */
  duplicatesDropped?: number;
}

/**
 * Cursor HMAC key, derived from the operator signing secret under its own
 * domain separator so cursor authentication never reuses the manifest
 * signing key directly. Rotating the audit signer invalidates outstanding
 * cursors; clients restart pagination from the first page.
 */
function auditCursorKey(signer: Keypair): Buffer {
  return createHmac("sha256", signer.rawSecretKey()).update(AUDIT_CURSOR_KEY_PREFIX).digest();
}

function auditCursorMac(cursor: AuditCursor, signer: Keypair): Buffer {
  return createHmac("sha256", auditCursorKey(signer))
    .update(AUDIT_CURSOR_PREFIX)
    .update(canonicalJson(cursor))
    .digest();
}

/**
 * Encode a resumption cursor as `base64url(payload).base64url(hmac)`. The
 * cursor carries chain state (seq, prevHash, position), so an unsigned one
 * would let a client skip records and still receive a signed manifest
 * claiming the export is complete; the server only honours cursors it
 * issued itself.
 */
export function encodeAuditCursor(cursor: AuditCursor, signer: Keypair): string {
  const payload = Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
  return `${payload}.${auditCursorMac(cursor, signer).toString("base64url")}`;
}

export function decodeAuditCursor(raw: string, signer: Keypair): AuditCursor {
  const invalid = (): Error => new Error("cursor is not a valid audit export cursor");
  const parts = raw.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }
  const c = parsed as Partial<AuditCursor>;
  if (
    !Number.isInteger(c.fromLedger) || !Number.isInteger(c.toLedger) ||
    !Number.isInteger(c.afterLedger) || typeof c.afterId !== "string" ||
    !Number.isInteger(c.seq) || (c.seq as number) < 0 ||
    (c.duplicatesDropped !== undefined &&
      (!Number.isInteger(c.duplicatesDropped) || c.duplicatesDropped < 0)) ||
    typeof c.prevHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(c.prevHash)
  ) {
    throw invalid();
  }
  const presented = Buffer.from(parts[1], "base64url");
  const expected = auditCursorMac(c as AuditCursor, signer);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    throw new Error("cursor signature does not verify: the cursor was altered or issued by a different signer");
  }
  return c as AuditCursor;
}

/**
 * Canonical JSON: object keys sorted recursively, bigints as decimal
 * strings, `undefined` dropped. The hash chain and the manifest signature
 * commit to these bytes, so exporter and offline verifier must produce them
 * identically from the same logical value.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("cannot canonicalize a non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new Error(`cannot canonicalize ${typeof value}`);
}

/**
 * Payload keys that are telemetry/PII, never onchain data (docs/PRIVACY.md),
 * compared after normalising case and separators away — `email_address`,
 * `emailAddress` and `EMAIL-ADDRESS` are the same key for this purpose.
 * Bare `address` is deliberately absent: onchain addresses are the point of
 * the export.
 */
const REDACTED_KEYS = new Set([
  "traceid", "spanid", "parentspanid",
  "ip", "ipaddress", "ipv4", "ipv4address", "ipv6", "ipv6address",
  "remoteaddress", "remoteaddr", "clientip", "clientaddress",
  "xforwardedfor", "forwardedfor", "forwarded",
  "email", "emailaddress", "useremail", "contactemail",
  "useragent", "telegramid", "chatid", "sessionid", "requestid",
  "apikey", "authorization", "phone", "phonenumber",
]);

function isRedactedKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (REDACTED_KEYS.has(normalized)) return true;
  // Variants the set cannot enumerate: anything email-shaped, and ip as a
  // whole word segment (sender_ip, ip_addr, clientIp) without touching
  // unrelated keys that merely contain the letters.
  if (normalized.includes("email")) return true;
  return /(^|[^a-z])ip([^a-z]|$)/.test(key.toLowerCase()) || normalized.endsWith("ipaddress");
}

const EMAIL_VALUE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const IPV4_VALUE = /^\d{1,3}(\.\d{1,3}){3}$/;
// Full and compressed IPv6, including IPv4-mapped tails and zone ids. A
// Stellar address or tx hash never contains a colon, so this cannot eat
// onchain identifiers.
const IPV6_VALUE =
  /^(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}$|^(?:[0-9a-f]{1,4}:){1,7}:$|^(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}$|^(?:[0-9a-f]{1,4}:){1,5}(?::[0-9a-f]{1,4}){1,2}$|^(?:[0-9a-f]{1,4}:){1,4}(?::[0-9a-f]{1,4}){1,3}$|^(?:[0-9a-f]{1,4}:){1,3}(?::[0-9a-f]{1,4}){1,4}$|^[0-9a-f]{1,4}:(?:(?::[0-9a-f]{1,4}){1,5})$|^:(?:(?::[0-9a-f]{1,4}){1,7}|:)$|^fe80:(?::[0-9a-f]{0,4}){0,4}%[0-9a-z]+$|^::(?:ffff(?::0{1,4})?:)?(?:\d{1,3}\.){3}\d{1,3}$|^(?:[0-9a-f]{1,4}:){1,4}:(?:\d{1,3}\.){3}\d{1,3}$/i;

const EMAIL_IN_KEY = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const IPV4_IN_KEY = /(?:^|[^0-9])(?:\d{1,3}\.){3}\d{1,3}(?:$|[^0-9])/;

/**
 * PII can ride in the key itself — `{"auditor@example.com": {...}}`,
 * `{"203.0.113.7": ...}`, a map keyed by client IP. A key that is, or
 * contains, an email or IP address drops the whole entry; keeping the key
 * with a redacted value would still export the identifier. Stellar
 * addresses and tx hashes contain no `@`, dots or colons, so they are
 * never caught by this.
 */
function keyCarriesPii(key: string): boolean {
  return EMAIL_IN_KEY.test(key) || IPV4_IN_KEY.test(key) || IPV6_VALUE.test(key.trim());
}

/**
 * Strip telemetry/PII from an event payload before it is hashed or exported.
 * Public onchain identifiers pass through untouched; a value that is itself
 * an email or IP address (v4 or v6) is dropped whatever key it rode in
 * under, and an entry whose key itself carries PII is dropped whole.
 */
export function redactAuditData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAuditData);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (isRedactedKey(key) || keyCarriesPii(key)) continue;
      out[key] = redactAuditData(v);
    }
    return out;
  }
  if (typeof value === "string" && (EMAIL_VALUE.test(value) || IPV4_VALUE.test(value) || IPV6_VALUE.test(value))) {
    return null;
  }
  return value;
}

function recordHash(record: Omit<AuditRecord, "hash">): string {
  return createHash("sha256")
    .update(AUDIT_RECORD_PREFIX)
    .update(canonicalJson(record))
    .digest("hex");
}

/** Digest the operator signs: domain-separated hash of the unsigned manifest. */
export function auditManifestDigest(manifest: Omit<AuditManifest, "signature" | "signerPublicKey">): Buffer {
  return createHash("sha256")
    .update(AUDIT_MANIFEST_PREFIX)
    .update(canonicalJson(manifest))
    .digest();
}

export interface BuildAuditBundleOptions {
  fromLedger: number;
  toLedger: number;
  /** Page of source rows, already range-filtered; sorted and deduped here. */
  events: AuditSourceEvent[];
  /** Journal rows in the full range (for count reconciliation). */
  totalInRange: number;
  /** True when more rows remain after this page. */
  hasMore: boolean;
  /** Cursor this page resumed from, if any. */
  cursor?: AuditCursor;
  coverage: Omit<AuditCoverage, "warnings">;
  signer: Keypair;
  networkPassphrase?: string | null;
  contractIds?: string[];
  exportedAt?: string;
}

/**
 * Build one signed export page. Source rows are deduplicated by event id
 * (reorg/redelivery duplicates are counted and reported, never chained
 * twice) and ordered deterministically by (ledger, event id) — the RPC
 * event id encodes transaction/event position within its ledger.
 */
export function buildAuditBundle(options: BuildAuditBundleOptions): AuditBundle {
  const { fromLedger, toLedger } = options;
  if (!Number.isInteger(fromLedger) || !Number.isInteger(toLedger) || fromLedger < 0 || toLedger < fromLedger) {
    throw new Error("audit export range must be integers with 0 <= fromLedger <= toLedger");
  }
  if (options.cursor && (options.cursor.fromLedger !== fromLedger || options.cursor.toLedger !== toLedger)) {
    throw new Error("cursor was issued for a different audit export range");
  }

  const sorted = [...options.events].sort(
    (a, b) => a.ledger - b.ledger || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const seen = new Set<string>();
  const unique: AuditSourceEvent[] = [];
  let duplicatesDropped = options.cursor?.duplicatesDropped ?? 0;
  for (const event of sorted) {
    if (seen.has(event.id)) {
      duplicatesDropped += 1;
      continue;
    }
    seen.add(event.id);
    unique.push(event);
  }

  const firstSeq = options.cursor?.seq ?? 0;
  let prevHash = options.cursor?.prevHash ?? AUDIT_GENESIS_HASH;
  const prevChainHead = prevHash;
  const records: AuditRecord[] = unique.map((event, index) => {
    const unsigned: Omit<AuditRecord, "hash"> = {
      seq: firstSeq + index,
      id: event.id,
      name: event.name,
      category: auditCategory(event.name),
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt,
      txHash: event.txHash,
      contractId: event.contractId,
      streamId: event.streamId,
      data: redactAuditData(event.data) as Record<string, unknown>,
      prevHash,
    };
    const hash = recordHash(unsigned);
    prevHash = hash;
    return { ...unsigned, hash };
  });

  const byCategory: Record<string, number> = {};
  const byName: Record<string, number> = {};
  for (const record of records) {
    byCategory[record.category] = (byCategory[record.category] ?? 0) + 1;
    byName[record.name] = (byName[record.name] ?? 0) + 1;
  }

  const warnings: string[] = [];
  const { journalFloorLedger, completeHistoryStartLedger, indexedThroughLedger } = options.coverage;
  const certifiedFrom = completeHistoryStartLedger ?? journalFloorLedger;
  if (certifiedFrom === null) {
    warnings.push("journal is empty: no coverage can be certified for this range");
  } else if (fromLedger < certifiedFrom) {
    warnings.push(
      completeHistoryStartLedger !== null
        ? `coverage gap: range starts at ledger ${fromLedger}, before the indexer's certified complete history start ${certifiedFrom}; events in [${fromLedger}, ${certifiedFrom - 1}] may be missing`
        : `coverage unverified: range starts at ledger ${fromLedger}, before the first journalled event at ${certifiedFrom}, and no certified history start is recorded; earlier events may be missing`,
    );
  }
  if (indexedThroughLedger === null) {
    warnings.push("coverage unverified: the indexer reports no indexed-through ledger, so the end of this range cannot be certified complete");
  } else if (toLedger > indexedThroughLedger) {
    warnings.push(
      `coverage gap: range ends at ledger ${toLedger}, past the indexer's indexed-through ledger ${indexedThroughLedger}; events in [${indexedThroughLedger + 1}, ${toLedger}] are not yet indexed`,
    );
  }
  const governanceStart = options.coverage.governanceIngestionStartLedger;
  if (governanceStart === null || governanceStart === undefined) {
    warnings.push(
      "governance coverage unverified: no governance-ingestion start ledger is recorded, and governance/policy/template/oracle events were not journalled before the indexer subscribed to them; they may be missing from this range",
    );
  } else if (fromLedger < governanceStart) {
    warnings.push(
      `governance coverage gap: range starts at ledger ${fromLedger}, before governance ingestion began at ledger ${governanceStart}; governance/policy/template/oracle events in [${fromLedger}, ${governanceStart - 1}] were not journalled and may be missing`,
    );
  }
  const missingContractId = records.filter((r) => r.contractId === null).length;
  if (missingContractId > 0) {
    warnings.push(
      `${missingContractId} record(s) carry no contract id (journalled before contract ids were persisted); their emitting contract cannot be confirmed from the export alone`,
    );
  }
  if (duplicatesDropped > 0) {
    warnings.push(
      `${duplicatesDropped} duplicate source row(s) dropped before chaining so far in this export (reorg/redelivery); ` +
        `unique records reconcile as counts.totalInRange - counts.duplicatesDropped`,
    );
  }

  const last = records[records.length - 1];
  const finalPage = !options.hasMore;
  // "Complete" is a claim about the whole range, so only a bundle that
  // starts at the first record can make it; a resumed final page reaches
  // the end without proving nothing before it was skipped.
  const complete = finalPage && firstSeq === 0;
  const unsignedManifest: Omit<AuditManifest, "signature" | "signerPublicKey"> = {
    schema: AUDIT_SCHEMA,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    networkPassphrase: options.networkPassphrase ?? null,
    contractIds: options.contractIds ?? [],
    range: { fromLedger, toLedger },
    ordering: "ledger ASC, event id ASC (RPC event id encodes transaction/event position within the ledger)",
    counts: {
      totalInRange: options.totalInRange,
      returned: records.length,
      duplicatesDropped,
      byCategory,
      byName,
    },
    firstSeq,
    prevChainHead,
    chainHead: last?.hash ?? prevChainHead,
    complete,
    finalPage,
    nextCursor:
      finalPage || !last
        ? null
        : encodeAuditCursor(
            {
              fromLedger,
              toLedger,
              afterLedger: last.ledger,
              afterId: last.id,
              seq: last.seq + 1,
              prevHash: last.hash,
              duplicatesDropped,
            },
            options.signer,
          ),
    coverage: { ...options.coverage, warnings },
  };
  const signature = options.signer.sign(auditManifestDigest(unsignedManifest));
  return {
    manifest: {
      ...unsignedManifest,
      signerPublicKey: options.signer.publicKey(),
      signature: Buffer.from(signature).toString("base64"),
    },
    records,
  };
}

export interface AuditVerification {
  ok: boolean;
  /** Named failures; empty when `ok`. */
  errors: string[];
  /** Coverage warnings carried by the (signature-verified) manifest. */
  warnings: string[];
  recordCount: number;
  chainHead: string | null;
}

/**
 * Verify a bundle offline: manifest signature against the pinned operator
 * key (or the key named in the manifest when none is pinned — weaker, and
 * reported), then every record hash, the chain linkage, sequence continuity,
 * ordering, and the manifest counts. Any tampering names its failure.
 */
export function verifyAuditBundle(
  bundle: AuditBundle,
  options: { pinnedPublicKey?: string } = {},
): AuditVerification {
  const errors: string[] = [];
  const { manifest, records } = bundle ?? ({} as AuditBundle);
  if (!manifest || typeof manifest !== "object" || manifest.schema !== AUDIT_SCHEMA) {
    return { ok: false, errors: [`manifest schema is not ${AUDIT_SCHEMA}`], warnings: [], recordCount: 0, chainHead: null };
  }
  if (!Array.isArray(records)) {
    return { ok: false, errors: ["bundle records is not an array"], warnings: [], recordCount: 0, chainHead: null };
  }
  // A truncated or hand-edited bundle must fail with named errors, not a
  // TypeError deep in the checks below.
  const shapeProblems: string[] = [];
  if (!manifest.range || !Number.isInteger(manifest.range.fromLedger) || !Number.isInteger(manifest.range.toLedger)) {
    shapeProblems.push("manifest.range is missing or not integer ledgers");
  }
  if (!manifest.counts || typeof manifest.counts !== "object") shapeProblems.push("manifest.counts is missing");
  if (!Number.isInteger(manifest.firstSeq)) shapeProblems.push("manifest.firstSeq is missing or not an integer");
  if (typeof manifest.prevChainHead !== "string") shapeProblems.push("manifest.prevChainHead is missing");
  if (typeof manifest.chainHead !== "string") shapeProblems.push("manifest.chainHead is missing");
  if (typeof manifest.signerPublicKey !== "string") shapeProblems.push("manifest.signerPublicKey is missing");
  if (typeof manifest.signature !== "string") shapeProblems.push("manifest.signature is missing");
  records.forEach((record, index) => {
    if (!record || typeof record !== "object" || typeof record.hash !== "string" || typeof record.prevHash !== "string") {
      shapeProblems.push(`record at index ${index} is malformed`);
    }
  });
  if (shapeProblems.length > 0) {
    return { ok: false, errors: shapeProblems, warnings: [], recordCount: records.length, chainHead: null };
  }

  const { signature, signerPublicKey, ...unsigned } = manifest;
  const verifyKey = options.pinnedPublicKey ?? signerPublicKey;
  if (options.pinnedPublicKey && options.pinnedPublicKey !== signerPublicKey) {
    errors.push(`manifest signer ${signerPublicKey} does not match the pinned operator key ${options.pinnedPublicKey}`);
  }
  try {
    const valid = Keypair.fromPublicKey(verifyKey).verify(
      auditManifestDigest(unsigned),
      Buffer.from(signature, "base64"),
    );
    if (!valid) errors.push("manifest signature does not verify");
  } catch (err) {
    errors.push(`manifest signature cannot be checked: ${err instanceof Error ? err.message : String(err)}`);
  }

  let prevHash = manifest.prevChainHead;
  const byCategory: Record<string, number> = {};
  const byName: Record<string, number> = {};
  const seenIds = new Set<string>();
  records.forEach((record, index) => {
    const label = `record seq ${record.seq} (${record.id})`;
    if (seenIds.has(record.id)) {
      errors.push(
        `${label}: duplicate record id ${record.id} appears more than once in this bundle; ` +
          `an export chains each journal event exactly once`,
      );
    }
    seenIds.add(record.id);
    if (record.seq !== manifest.firstSeq + index) {
      errors.push(`${label}: sequence gap, expected seq ${manifest.firstSeq + index}`);
    }
    if (record.prevHash !== prevHash) {
      errors.push(`${label}: prevHash does not match the previous record hash (chain broken)`);
    }
    const { hash, ...unsignedRecord } = record;
    if (recordHash(unsignedRecord) !== hash) {
      errors.push(`${label}: hash does not match record contents (tampered)`);
    }
    if (record.ledger < manifest.range.fromLedger || record.ledger > manifest.range.toLedger) {
      errors.push(`${label}: ledger ${record.ledger} is outside the manifest range`);
    }
    if (index > 0) {
      const prev = records[index - 1];
      if (record.ledger < prev.ledger || (record.ledger === prev.ledger && record.id <= prev.id)) {
        errors.push(`${label}: out of deterministic (ledger, id) order`);
      }
    }
    byCategory[record.category] = (byCategory[record.category] ?? 0) + 1;
    byName[record.name] = (byName[record.name] ?? 0) + 1;
    prevHash = hash;
  });

  const chainHead = records.length > 0 ? records[records.length - 1].hash : manifest.prevChainHead;
  if (manifest.chainHead !== chainHead) {
    errors.push("manifest chainHead does not match the last record hash");
  }
  if (manifest.counts.returned !== records.length) {
    errors.push(`manifest counts.returned ${manifest.counts.returned} != ${records.length} records present`);
  }
  if (canonicalJson(manifest.counts.byCategory) !== canonicalJson(byCategory)) {
    errors.push("manifest counts.byCategory does not reconcile to the records present");
  }
  if (canonicalJson(manifest.counts.byName) !== canonicalJson(byName)) {
    errors.push("manifest counts.byName does not reconcile to the records present");
  }
  if (manifest.complete && manifest.firstSeq !== 0) {
    errors.push(
      `manifest claims complete but the page starts at seq ${manifest.firstSeq}, not the first record of the range; one page cannot certify the whole range unless it starts at seq 0`,
    );
  }
  if (manifest.complete && manifest.prevChainHead !== AUDIT_GENESIS_HASH) {
    errors.push("manifest claims complete but prevChainHead is not the genesis hash; the page does not start the chain");
  }
  // totalInRange counts journal rows including duplicate source rows the
  // exporter dropped before chaining; the unique records a complete or
  // final export must hold is totalInRange - duplicatesDropped
  // (cumulative across pages). Anything else does not reconcile.
  const duplicatesDropped = manifest.counts.duplicatesDropped;
  const duplicatesValid =
    Number.isInteger(duplicatesDropped) && duplicatesDropped >= 0 &&
    Number.isInteger(manifest.counts.totalInRange) &&
    duplicatesDropped <= manifest.counts.totalInRange;
  if (!duplicatesValid) {
    errors.push(
      `manifest counts.duplicatesDropped ${duplicatesDropped} does not reconcile with counts.totalInRange ${manifest.counts.totalInRange}`,
    );
  }
  const expectedUnique = duplicatesValid ? manifest.counts.totalInRange - duplicatesDropped : null;
  if (manifest.complete && expectedUnique !== null && manifest.firstSeq + records.length !== expectedUnique) {
    errors.push(
      `complete export holds ${manifest.firstSeq + records.length} unique records but manifest counts reconcile to ` +
        `${expectedUnique} (totalInRange ${manifest.counts.totalInRange} - duplicatesDropped ${duplicatesDropped})`,
    );
  }
  if (manifest.finalPage && manifest.nextCursor) {
    errors.push("manifest is the final page but still carries a nextCursor");
  }
  if (!manifest.complete && !manifest.finalPage && !manifest.nextCursor) {
    errors.push("manifest is incomplete but carries no nextCursor to resume from");
  }
  if (manifest.finalPage && expectedUnique !== null && manifest.firstSeq + records.length !== expectedUnique) {
    errors.push(
      `final page ends at unique record ${manifest.firstSeq + records.length} but manifest counts reconcile to ` +
        `${expectedUnique} (totalInRange ${manifest.counts.totalInRange} - duplicatesDropped ${duplicatesDropped}); ` +
        `the pages presented do not reach the end of the range`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings: manifest.coverage?.warnings ?? [],
    recordCount: records.length,
    chainHead,
  };
}

// ── CSV form ────────────────────────────────────────────────────────────────
// The CSV carries the same records (data as canonical JSON in one column);
// the manifest travels separately as JSON and is verified identically.

export const AUDIT_CSV_COLUMNS = [
  "seq", "id", "name", "category", "ledger", "ledger_closed_at", "tx_hash",
  "contract_id", "stream_id", "data", "prev_hash", "hash",
] as const;

/**
 * Spreadsheet formula injection: a cell whose text starts with `=`, `+`,
 * `-` or `@` (optionally after whitespace/control characters) is executed
 * as a formula when the CSV is opened in a spreadsheet. Prefixing a single
 * quote neutralises it; `parseAuditCsv` strips exactly that prefix back
 * off, so the round-trip to the signed records is lossless.
 */
const CSV_FORMULA_START = /^[\s\u0000-\u001f]*[=+\-@]/;

function csvCell(value: string): string {
  const safe = CSV_FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function csvUnescape(value: string): string {
  return value.startsWith("'") && CSV_FORMULA_START.test(value.slice(1)) ? value.slice(1) : value;
}

export function auditRecordsToCsv(records: AuditRecord[]): string {
  const lines = [AUDIT_CSV_COLUMNS.join(",")];
  for (const r of records) {
    lines.push(
      [
        String(r.seq), r.id, r.name, r.category, String(r.ledger), r.ledgerClosedAt,
        r.txHash ?? "", r.contractId ?? "", r.streamId ?? "",
        canonicalJson(r.data), r.prevHash, r.hash,
      ].map(csvCell).join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Minimal RFC 4180 reader, enough for files `auditRecordsToCsv` produces. */
export function parseAuditCsv(text: string): AuditRecord[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) { row.push(cell); rows.push(row); }

  const [header, ...body] = rows;
  if (!header || header.join(",") !== AUDIT_CSV_COLUMNS.join(",")) {
    throw new Error(`CSV header is not the audit export header (${AUDIT_CSV_COLUMNS.join(",")})`);
  }
  return body.map((cells) => {
    if (cells.length !== AUDIT_CSV_COLUMNS.length) {
      throw new Error(`CSV row has ${cells.length} cells, expected ${AUDIT_CSV_COLUMNS.length}`);
    }
    const [seq, id, name, category, ledger, ledgerClosedAt, txHash, contractId, streamId, data, prevHash, hash] =
      cells.map(csvUnescape);
    let parsedData: Record<string, unknown>;
    try {
      parsedData = JSON.parse(data) as Record<string, unknown>;
    } catch {
      throw new Error(`CSV record ${id} has a data cell that is not valid JSON`);
    }
    return {
      seq: Number(seq),
      id,
      name,
      category: category as AuditCategory,
      ledger: Number(ledger),
      ledgerClosedAt,
      txHash: txHash === "" ? null : txHash,
      contractId: contractId === "" ? null : contractId,
      streamId: streamId === "" ? null : streamId,
      data: parsedData,
      prevHash,
      hash,
    };
  });
}
