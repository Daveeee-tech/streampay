/**
 * Audit log export tests (issue #803): fixture export verifies offline,
 * tampering breaks the chain, counts reconcile to the journal, coverage
 * gaps warn explicitly, pagination resumes the chain, CSV round-trips, and
 * telemetry/PII never leaves in a record.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as http from "node:http";
import { Keypair, Networks } from "@stellar/stellar-sdk";

import { StreamStore } from "../store.js";
import { createApp } from "../index.js";
import type { DecodedEvent } from "../types.js";
import {
  AUDIT_GENESIS_HASH,
  auditManifestDigest,
  auditRecordsToCsv,
  buildAuditBundle,
  decodeAuditCursor,
  encodeAuditCursor,
  parseAuditCsv,
  redactAuditData,
  verifyAuditBundle,
  type AuditBundle,
} from "./audit-export.js";

const CORE = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4";
const ADMIN = "CBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBK36U";
const signer = Keypair.random();

function event(partial: Partial<DecodedEvent> & Pick<DecodedEvent, "id" | "name" | "ledger">): DecodedEvent {
  return {
    pagingToken: String(partial.ledger),
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    contractId: CORE,
    streamId: null,
    data: {},
    txHash: `tx-${partial.id}`,
    ...partial,
  };
}

/** Journal spanning governance (both contracts), policy, template, oracle, stream. */
function fixtureStore(): StreamStore {
  const store = new StreamStore(":memory:");
  const events: DecodedEvent[] = [
    event({ id: "0000000100-00001", name: "stream_created", ledger: 100, streamId: "1",
      data: { sender: "Gsender", recipient: "Grecipient", token: "Ctoken", deposit: "1000" } }),
    event({ id: "0000000101-00001", name: "governance_action_proposed", ledger: 101,
      data: { proposed_by: "Ggovernor", executable_at: "200" } }),
    event({ id: "0000000101-00002", name: "policy_asset_queued", ledger: 101, contractId: ADMIN,
      data: { asset: "Ctoken", allowed: true, executable_after: "150" } }),
    event({ id: "0000000102-00001", name: "template_approved", ledger: 102,
      data: { version: 2, token: "Ctoken", duration: "3600" } }),
    event({ id: "0000000103-00001", name: "oracle_config_updated", ledger: 103, contractId: ADMIN,
      data: { threshold: 2, max_stale_seconds: "600" } }),
    event({ id: "0000000104-00001", name: "governance_action_executed", ledger: 104,
      data: { executed_by: "Ggovernor" } }),
    event({ id: "0000000105-00001", name: "withdrawn", ledger: 105, streamId: "1",
      data: { recipient: "Grecipient", amount: "100", withdrawn_total: "100" } }),
  ];
  store.ingestPage(events, "105", 105);
  // Governance coverage is certified by a proven-complete
  // governance-filtered window, never by event ingest itself.
  store.noteGovernanceWindowComplete(100, 105);
  store.setState("complete_event_history_start_ledger", "100");
  return store;
}

function exportRange(store: StreamStore, from: number, to: number, limit = 1000): AuditBundle {
  const page = store.auditEventsPage(from, to, limit);
  return buildAuditBundle({
    fromLedger: from,
    toLedger: to,
    events: page.events,
    totalInRange: store.auditEventCount(from, to),
    hasMore: page.hasMore,
    coverage: store.auditCoverage(),
    signer,
    networkPassphrase: Networks.TESTNET,
    contractIds: [CORE, ADMIN],
    exportedAt: "2026-01-02T00:00:00Z",
  });
}

describe("audit log export (#803)", () => {
  it("fixture export verifies offline and reconciles counts to the journal", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      assert.equal(bundle.records.length, 7);
      assert.equal(bundle.manifest.counts.totalInRange, store.auditEventCount(100, 105));
      assert.equal(bundle.manifest.counts.byCategory.governance, 2);
      assert.equal(bundle.manifest.counts.byCategory.policy, 1);
      assert.equal(bundle.manifest.counts.byCategory.template, 1);
      assert.equal(bundle.manifest.counts.byCategory.oracle, 1);
      assert.equal(bundle.manifest.counts.byCategory.stream, 2);
      // Governance from both contracts is present and attributed.
      const contracts = new Set(bundle.records.map((r) => r.contractId));
      assert.deepEqual([...contracts].sort(), [CORE, ADMIN].sort());
      assert.equal(bundle.records[0].prevHash, AUDIT_GENESIS_HASH);
      assert.equal(bundle.manifest.chainHead, bundle.records.at(-1)!.hash);
      assert.equal(bundle.manifest.complete, true);
      assert.deepEqual(bundle.manifest.coverage.warnings, []);

      const result = verifyAuditBundle(bundle, { pinnedPublicKey: signer.publicKey() });
      assert.deepEqual(result.errors, []);
      assert.equal(result.ok, true);
    } finally {
      store.close();
    }
  });

  it("tampering any record, the manifest, or the order breaks verification", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      const clone = (): AuditBundle => JSON.parse(JSON.stringify(bundle)) as AuditBundle;

      const tamperedData = clone();
      (tamperedData.records[1].data as Record<string, unknown>).proposed_by = "Gattacker";
      assert.equal(verifyAuditBundle(tamperedData).ok, false);
      assert.match(verifyAuditBundle(tamperedData).errors.join("\n"), /tampered/);

      const dropped = clone();
      dropped.records.splice(2, 1);
      assert.equal(verifyAuditBundle(dropped).ok, false);

      const reordered = clone();
      [reordered.records[1], reordered.records[2]] = [reordered.records[2], reordered.records[1]];
      assert.equal(verifyAuditBundle(reordered).ok, false);

      const tamperedManifest = clone();
      tamperedManifest.manifest.counts.totalInRange = 999;
      const manifestResult = verifyAuditBundle(tamperedManifest);
      assert.equal(manifestResult.ok, false);
      assert.match(manifestResult.errors.join("\n"), /signature/);

      const wrongKey = verifyAuditBundle(clone(), { pinnedPublicKey: Keypair.random().publicKey() });
      assert.equal(wrongKey.ok, false);
      assert.match(wrongKey.errors.join("\n"), /pinned/);
    } finally {
      store.close();
    }
  });

  it("gap fixture produces explicit coverage warnings in the signed manifest", () => {
    const store = fixtureStore();
    try {
      // Range starts before certified history (100) and ends past the
      // indexed-through ledger (105): both gaps must be named, not omitted.
      const bundle = exportRange(store, 90, 120);
      const warnings = bundle.manifest.coverage.warnings.join("\n");
      assert.match(warnings, /coverage gap: range starts at ledger 90/);
      assert.match(warnings, /coverage gap: range ends at ledger 120/);
      // Governance ingestion began at the fixture's first ledger (100), so
      // the pre-100 part of the range also warns governance may be missing.
      assert.match(warnings, /governance coverage gap: range starts at ledger 90, before governance ingestion began at ledger 100/);
      // The bundle itself is still authentic — warnings are not failures.
      const result = verifyAuditBundle(bundle, { pinnedPublicKey: signer.publicKey() });
      assert.equal(result.ok, true);
      assert.equal(result.warnings.length, 3);
    } finally {
      store.close();
    }
  });

  it("pagination resumes the chain and the final page reconciles the total", () => {
    const store = fixtureStore();
    try {
      const first = exportRange(store, 100, 105, 3);
      assert.equal(first.records.length, 3);
      assert.equal(first.manifest.complete, false);
      assert.ok(first.manifest.nextCursor);
      assert.equal(verifyAuditBundle(first).ok, true);

      const cursor = decodeAuditCursor(first.manifest.nextCursor!, signer);
      const page = store.auditEventsPage(100, 105, 1000, cursor);
      const second = buildAuditBundle({
        fromLedger: 100,
        toLedger: 105,
        events: page.events,
        totalInRange: store.auditEventCount(100, 105),
        hasMore: page.hasMore,
        cursor,
        coverage: store.auditCoverage(),
        signer,
        exportedAt: "2026-01-02T00:00:00Z",
      });
      assert.equal(second.records.length, 4);
      assert.equal(second.records[0].seq, 3);
      assert.equal(second.records[0].prevHash, first.manifest.chainHead);
      // The final page reaches the end but is not "complete" on its own:
      // completeness is a whole-range claim only a seq-0 bundle can make.
      assert.equal(second.manifest.finalPage, true);
      assert.equal(second.manifest.complete, false);
      assert.equal(second.manifest.nextCursor, null);
      assert.equal(verifyAuditBundle(second).ok, true);

      // A cursor replayed against a different range is refused.
      assert.throws(
        () => buildAuditBundle({
          fromLedger: 100, toLedger: 104, events: [], totalInRange: 0,
          hasMore: false, cursor, coverage: store.auditCoverage(), signer,
        }),
        /different audit export range/,
      );
    } finally {
      store.close();
    }
  });

  it("duplicate source rows are dropped, counted and warned about", () => {
    const store = fixtureStore();
    try {
      const page = store.auditEventsPage(100, 105, 1000);
      const withDuplicate = [...page.events, page.events[1]];
      const bundle = buildAuditBundle({
        fromLedger: 100, toLedger: 105, events: withDuplicate,
        // Journal rows in range, duplicate included: unique records
        // reconcile as totalInRange - duplicatesDropped.
        totalInRange: 8, hasMore: false,
        coverage: store.auditCoverage(), signer,
        exportedAt: "2026-01-02T00:00:00Z",
      });
      assert.equal(bundle.records.length, 7);
      assert.equal(bundle.manifest.counts.duplicatesDropped, 1);
      assert.match(bundle.manifest.coverage.warnings.join("\n"), /duplicate/);
      assert.equal(verifyAuditBundle(bundle).ok, true);
    } finally {
      store.close();
    }
  });

  it("CSV round-trips and verifies against the same manifest", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      const csv = auditRecordsToCsv(bundle.records);
      const parsed = parseAuditCsv(csv);
      assert.deepEqual(parsed, bundle.records);
      const result = verifyAuditBundle(
        { manifest: bundle.manifest, records: parsed },
        { pinnedPublicKey: signer.publicKey() },
      );
      assert.equal(result.ok, true);

      const tampered = csv.replace("Ggovernor", "Gattacker");
      assert.equal(
        verifyAuditBundle({ manifest: bundle.manifest, records: parseAuditCsv(tampered) }).ok,
        false,
      );
    } finally {
      store.close();
    }
  });

  it("telemetry and PII never leave in a record; onchain identifiers stay whole", () => {
    const store = new StreamStore(":memory:");
    try {
      store.ingest(event({
        id: "0000000200-00001", name: "governance_action_proposed", ledger: 200,
        data: {
          proposed_by: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M",
          trace_id: "abc123", spanId: "def456", ip: "203.0.113.7",
          contact: "auditor@example.com",
          nested: { email: "ops@example.com", note: "203.0.113.9" },
        },
      }));
      store.noteGovernanceWindowComplete(200, 200);
      store.setState("lastLedger", "200");
      store.setState("complete_event_history_start_ledger", "200");
      const bundle = exportRange(store, 200, 200);
      const data = bundle.records[0].data as Record<string, unknown>;
      assert.equal(data.proposed_by, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M");
      assert.equal("trace_id" in data, false);
      assert.equal("spanId" in data, false);
      assert.equal("ip" in data, false);
      assert.equal(data.contact, null);
      assert.deepEqual(data.nested, { note: null });
      assert.equal(verifyAuditBundle(bundle).ok, true);
    } finally {
      store.close();
    }
  });

  it("endpoint serves json/csv/manifest, paginates, and 503s unconfigured", async () => {
    const store = fixtureStore();
    const configured = createApp(
      store, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { signer, networkPassphrase: Networks.TESTNET, contractIds: [CORE, ADMIN] },
    );
    const unconfigured = createApp(store);
    const servers = [configured, unconfigured].map((app) => http.createServer(app));
    try {
      const bases: string[] = [];
      for (const server of servers) {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        bases.push(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
      }
      const get = async (url: string) => {
        const res = await fetch(url);
        return { status: res.status, headers: res.headers, text: await res.text() };
      };

      const json = await get(`${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&limit=3`);
      assert.equal(json.status, 200);
      const firstPage = JSON.parse(json.text) as AuditBundle;
      assert.equal(firstPage.records.length, 3);
      assert.equal(verifyAuditBundle(firstPage).ok, true);

      const resumed = await get(
        `${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&cursor=${encodeURIComponent(firstPage.manifest.nextCursor!)}`,
      );
      const secondPage = JSON.parse(resumed.text) as AuditBundle;
      assert.equal(secondPage.records.length, 4);
      assert.equal(secondPage.records[0].prevHash, firstPage.manifest.chainHead);
      assert.equal(verifyAuditBundle(secondPage).ok, true);

      const csv = await get(`${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&format=csv`);
      assert.equal(csv.status, 200);
      assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
      assert.equal(csv.headers.get("x-audit-chain-head"), secondPage.manifest.chainHead);

      const manifestOnly = await get(`${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&format=manifest`);
      assert.equal(JSON.parse(manifestOnly.text).chainHead, secondPage.manifest.chainHead);

      const badRange = await get(`${bases[0]}/api/audit/export?fromLedger=105&toLedger=100`);
      assert.equal(badRange.status, 400);
      const badCursor = await get(`${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&cursor=nope`);
      assert.equal(badCursor.status, 400);

      // A cursor with an altered payload (skip-ahead seq) is refused: the
      // HMAC no longer verifies, so no signed "complete" manifest issues.
      const [payload, mac] = firstPage.manifest.nextCursor!.split(".");
      const altered = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      altered.seq = 6;
      const forgedCursor = `${Buffer.from(JSON.stringify(altered), "utf8").toString("base64url")}.${mac}`;
      const forged = await get(
        `${bases[0]}/api/audit/export?fromLedger=100&toLedger=105&cursor=${encodeURIComponent(forgedCursor)}`,
      );
      assert.equal(forged.status, 400);
      assert.match(forged.text, /cursor signature does not verify/);

      const disabled = await get(`${bases[1]}/api/audit/export?fromLedger=100&toLedger=105`);
      assert.equal(disabled.status, 503);
    } finally {
      for (const server of servers) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      store.close();
    }
  });

  it("cursor is HMAC-signed: altered, unsigned, or foreign cursors are rejected", () => {
    const cursor = {
      fromLedger: 100, toLedger: 105, afterLedger: 102,
      afterId: "0000000102-00001", seq: 3, prevHash: "a".repeat(64),
    };
    const encoded = encodeAuditCursor(cursor, signer);
    assert.deepEqual(decodeAuditCursor(encoded, signer), cursor);

    // Altered payload with the original MAC: the skip-records attack.
    const [payload, mac] = encoded.split(".");
    const altered = { ...JSON.parse(Buffer.from(payload, "base64url").toString("utf8")), seq: 6 };
    const forged = `${Buffer.from(JSON.stringify(altered), "utf8").toString("base64url")}.${mac}`;
    assert.throws(() => decodeAuditCursor(forged, signer), /cursor signature does not verify/);

    // Old unsigned form and a cursor minted by another signer both fail.
    assert.throws(() => decodeAuditCursor(payload, signer), /not a valid audit export cursor/);
    assert.throws(() => decodeAuditCursor(encoded, Keypair.random()), /cursor signature does not verify/);
    assert.throws(() => decodeAuditCursor("nope", signer), /not a valid audit export cursor/);
  });

  it("verifier refuses a completeness claim from a page that does not start the range", () => {
    const store = fixtureStore();
    try {
      const first = exportRange(store, 100, 105, 3);
      const cursor = decodeAuditCursor(first.manifest.nextCursor!, signer);
      const page = store.auditEventsPage(100, 105, 1000, cursor);
      const second = buildAuditBundle({
        fromLedger: 100, toLedger: 105, events: page.events,
        totalInRange: store.auditEventCount(100, 105), hasMore: page.hasMore,
        cursor, coverage: store.auditCoverage(), signer,
        exportedAt: "2026-01-02T00:00:00Z",
      });
      // Re-sign a manifest that lies about completeness: signature valid,
      // claim still refused because the page starts at seq 3.
      const { signature: _sig, signerPublicKey: _pk, ...unsigned } = second.manifest;
      const lying = { ...unsigned, complete: true };
      const bundle: AuditBundle = {
        records: second.records,
        manifest: {
          ...lying,
          signerPublicKey: signer.publicKey(),
          signature: Buffer.from(signer.sign(auditManifestDigest(lying))).toString("base64"),
        },
      };
      const result = verifyAuditBundle(bundle, { pinnedPublicKey: signer.publicKey() });
      assert.equal(result.ok, false);
      assert.match(result.errors.join("\n"), /claims complete but the page starts at seq 3/);
    } finally {
      store.close();
    }
  });

  it("old ranges warn governance events may be missing; unrecorded start warns too", () => {
    const store = fixtureStore();
    try {
      // Governance ingestion recorded from the fixture's first ledger.
      assert.equal(store.auditCoverage().governanceIngestionStartLedger, 100);
      assert.deepEqual(exportRange(store, 100, 105).manifest.coverage.warnings, []);

      // A deployment whose first proven-complete governance window began
      // at ledger 103 must warn for any range reaching before it.
      store.setState("governance_ingestion_start_ledger", "103");
      store.setState("governance_coverage_through_ledger", "105");
      const warnings = exportRange(store, 100, 105).manifest.coverage.warnings.join("\n");
      assert.match(warnings, /governance coverage gap: range starts at ledger 100, before governance ingestion began at ledger 103/);
      assert.doesNotMatch(exportRange(store, 103, 105).manifest.coverage.warnings.join("\n"), /governance/);

      // No recorded start at all: unverified, never silent.
      const coverage = { ...store.auditCoverage(), governanceIngestionStartLedger: null };
      const page = store.auditEventsPage(100, 105, 1000);
      const bundle = buildAuditBundle({
        fromLedger: 100, toLedger: 105, events: page.events,
        totalInRange: store.auditEventCount(100, 105), hasMore: false,
        coverage, signer, exportedAt: "2026-01-02T00:00:00Z",
      });
      assert.match(bundle.manifest.coverage.warnings.join("\n"), /governance coverage unverified/);
      assert.equal(bundle.manifest.coverage.governanceIngestionStartLedger, null);
    } finally {
      store.close();
    }
  });

  it("redaction covers email/IP key variants and IPv6 values", () => {
    const redacted = redactAuditData({
      email_address: "a@example.com",
      ipAddress: "203.0.113.7",
      sender_ip: "203.0.113.8",
      clientIp: "2001:db8::1",
      ipv6: "fe80::1",
      contact: { userEmail: "b@example.com", note: "2001:db8:85a3::8a2e:370:7334" },
      loopback: "::1",
      mapped: "::ffff:203.0.113.9",
      address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M",
      recipient: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBK36U",
      amount: "1000",
    }) as Record<string, unknown>;
    assert.deepEqual(Object.keys(redacted).sort(), ["address", "amount", "contact", "loopback", "mapped", "recipient"]);
    assert.deepEqual(redacted.contact, { note: null });
    assert.equal(redacted.loopback, null);
    assert.equal(redacted.mapped, null);
    assert.equal(redacted.address, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M");
  });

  it("CSV cells starting with formula characters are escaped and round-trip", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      const hostile = bundle.records.map((r, i) =>
        i === 0 ? { ...r, name: "=2+5+cmd|' /C calc'!A0", streamId: "@SUM(1+1)" } : r,
      );
      const csv = auditRecordsToCsv(hostile);
      assert.match(csv, /'=2\+5/);
      assert.match(csv, /'@SUM/);
      assert.deepEqual(parseAuditCsv(csv), hostile);
    } finally {
      store.close();
    }
  });

  it("verify CLI requires --pubkey, names malformed bundles, never crashes", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      const dir = mkdtempSync(join(tmpdir(), "audit-verify-"));
      const bundlePath = join(dir, "bundle.json");
      writeFileSync(bundlePath, JSON.stringify(bundle));
      const cli = fileURLToPath(new URL("./verify-cli.js", import.meta.url));
      const run = (...argv: string[]) => spawnSync(process.execPath, [cli, ...argv], { encoding: "utf8" });

      // No pinned key: refused, even though the bundle is genuine.
      const unpinnedRefused = run(bundlePath);
      assert.equal(unpinnedRefused.status, 2);
      assert.match(unpinnedRefused.stderr, /--pubkey is required/);

      // Explicit escape: internally consistent, loud warning, no OK
      // wording, and a distinct non-zero exit so scripts cannot read an
      // unpinned pass as success.
      const unpinned = run(bundlePath, "--allow-unpinned");
      assert.equal(unpinned.status, 3);
      assert.match(unpinned.stderr, /WARNING: --allow-unpinned/);
      assert.match(unpinned.stdout, /^UNPINNED:/m);
      assert.doesNotMatch(unpinned.stdout, /^OK:/m);

      // Pinned: the real OK.
      const pinned = run(bundlePath, "--pubkey", signer.publicKey());
      assert.equal(pinned.status, 0);
      assert.match(pinned.stdout, /^OK:/m);

      // A forged bundle signed by an attacker's key cannot pass pinned.
      const attacker = Keypair.random();
      const page = store.auditEventsPage(100, 105, 1000);
      const forged = buildAuditBundle({
        fromLedger: 100, toLedger: 105, events: page.events,
        totalInRange: store.auditEventCount(100, 105), hasMore: false,
        coverage: store.auditCoverage(), signer: attacker,
        exportedAt: "2026-01-02T00:00:00Z",
      });
      const forgedPath = join(dir, "forged.json");
      writeFileSync(forgedPath, JSON.stringify(forged));
      assert.equal(run(forgedPath).status, 2);
      const forgedPinned = run(forgedPath, "--pubkey", signer.publicKey());
      assert.equal(forgedPinned.status, 1);
      assert.match(forgedPinned.stderr, /pinned/);

      // Malformed files: clear named error, non-zero exit, no stack trace.
      const brokenPath = join(dir, "broken.json");
      writeFileSync(brokenPath, "{not json");
      const broken = run(brokenPath, "--pubkey", signer.publicKey());
      assert.equal(broken.status, 2);
      assert.match(broken.stderr, /not valid JSON/);
      assert.doesNotMatch(broken.stderr, /\n\s+at\s/);

      const shapelessPath = join(dir, "shapeless.json");
      writeFileSync(shapelessPath, JSON.stringify({ hello: "world" }));
      const shapeless = run(shapelessPath, "--pubkey", signer.publicKey());
      assert.equal(shapeless.status, 2);
      assert.match(shapeless.stderr, /not an audit export bundle/);
      assert.doesNotMatch(shapeless.stderr, /\n\s+at\s/);
    } finally {
      store.close();
    }
  });

  it("export endpoint rate-limits per client with 429 and Retry-After", async () => {
    const store = fixtureStore();
    const app = createApp(
      store, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { signer, rateLimitPerMinute: 2 },
    );
    const server = http.createServer(app);
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const url = `${base}/api/audit/export?fromLedger=100&toLedger=105`;
      assert.equal((await fetch(url)).status, 200);
      assert.equal((await fetch(url)).status, 200);
      const limited = await fetch(url);
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get("retry-after")) >= 1);
      assert.match(await limited.text(), /rate_limited/);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });

  it("backfilling one old non-governance event does not certify governance coverage", () => {
    const store = new StreamStore(":memory:");
    try {
      // Governance-filtered windows only ever proved complete from 103 on.
      store.ingestPage(
        [event({ id: "0000000103-00001", name: "governance_action_proposed", ledger: 103 })],
        "103", 105,
      );
      store.noteGovernanceWindowComplete(103, 105);
      store.setState("complete_event_history_start_ledger", "100");

      // Backfill a single old stream event (both ingest paths). Neither may
      // move the certified governance start or suppress the warning.
      store.ingest(event({ id: "0000000100-00001", name: "stream_created", ledger: 100, streamId: "1" }));
      store.ingestPage(
        [event({ id: "0000000101-00001", name: "withdrawn", ledger: 101, streamId: "1" })],
        "101", 105,
      );
      assert.equal(store.auditCoverage().governanceIngestionStartLedger, 103);
      const warnings = exportRange(store, 100, 105).manifest.coverage.warnings.join("\n");
      assert.match(
        warnings,
        /governance coverage gap: range starts at ledger 100, before governance ingestion began at ledger 103/,
      );

      // A disjoint earlier window that does not reach the segment does not
      // move the start either — the gap between is still uncertified.
      store.noteGovernanceWindowComplete(90, 95);
      assert.equal(store.auditCoverage().governanceIngestionStartLedger, 103);

      // A verified backfill whose windows reach the segment start does.
      store.noteGovernanceWindowComplete(96, 102);
      assert.equal(store.auditCoverage().governanceIngestionStartLedger, 96);
      assert.doesNotMatch(
        exportRange(store, 100, 105).manifest.coverage.warnings.join("\n"),
        /governance/,
      );
    } finally {
      store.close();
    }
  });

  it("empty journal certifies no governance start until a window completes", () => {
    const store = new StreamStore(":memory:");
    try {
      // No window has completed: nothing is certified, whatever a
      // configured start ledger might claim.
      assert.equal(store.auditCoverage().governanceIngestionStartLedger, null);
      const bundle = buildAuditBundle({
        fromLedger: 100, toLedger: 105, events: [], totalInRange: 0,
        hasMore: false, coverage: store.auditCoverage(), signer,
        exportedAt: "2026-01-02T00:00:00Z",
      });
      assert.equal(bundle.manifest.coverage.governanceIngestionStartLedger, null);
      assert.match(bundle.manifest.coverage.warnings.join("\n"), /governance coverage unverified/);

      // A lone start value with no certified-through (the old per-event
      // recording) is not evidence of coverage either.
      store.setState("governance_ingestion_start_ledger", "100");
      assert.equal(store.auditCoverage().governanceIngestionStartLedger, null);

      // First proven-complete governance window certifies from its start.
      store.noteGovernanceWindowComplete(100, 119);
      assert.equal(store.auditCoverage().governanceIngestionStartLedger, 100);
    } finally {
      store.close();
    }
  });

  it("verifier rejects duplicate record ids and unreconciled duplicate counts", () => {
    const store = fixtureStore();
    try {
      const bundle = exportRange(store, 100, 105);
      // Re-sign a bundle whose records repeat an id: signature valid,
      // duplicate still refused by name.
      const dupRecords = [...bundle.records, { ...bundle.records[1], seq: 7 }];
      const { signature: _s, signerPublicKey: _p, ...unsigned } = bundle.manifest;
      const lying = {
        ...unsigned,
        counts: { ...unsigned.counts, returned: dupRecords.length, totalInRange: 8 },
        chainHead: dupRecords.at(-1)!.hash,
      };
      const dupBundle: AuditBundle = {
        records: dupRecords,
        manifest: {
          ...lying,
          signerPublicKey: signer.publicKey(),
          signature: Buffer.from(signer.sign(auditManifestDigest(lying))).toString("base64"),
        },
      };
      const dupResult = verifyAuditBundle(dupBundle, { pinnedPublicKey: signer.publicKey() });
      assert.equal(dupResult.ok, false);
      assert.match(dupResult.errors.join("\n"), /duplicate record id/);

      // duplicatesDropped that does not reconcile with totalInRange fails.
      const badCounts = {
        ...unsigned,
        counts: { ...unsigned.counts, duplicatesDropped: 99 },
      };
      const badBundle: AuditBundle = {
        records: bundle.records,
        manifest: {
          ...badCounts,
          signerPublicKey: signer.publicKey(),
          signature: Buffer.from(signer.sign(auditManifestDigest(badCounts))).toString("base64"),
        },
      };
      const badResult = verifyAuditBundle(badBundle, { pinnedPublicKey: signer.publicKey() });
      assert.equal(badResult.ok, false);
      assert.match(badResult.errors.join("\n"), /duplicatesDropped 99 does not reconcile/);
    } finally {
      store.close();
    }
  });

  it("redaction drops entries whose key itself carries PII", () => {
    const redacted = redactAuditData({
      "auditor@example.com": { amount: "5" },
      "203.0.113.7": { amount: "6" },
      "2001:db8::1": { amount: "7" },
      "user:ops@example.com": "x",
      nested: { "10.0.0.9": "y", keep: "z" },
      GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M: { amount: "8" },
      amount: "1000",
    }) as Record<string, unknown>;
    assert.deepEqual(Object.keys(redacted).sort(), [
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M", "amount", "nested",
    ]);
    assert.deepEqual(redacted.nested, { keep: "z" });
  });

  it("export endpoint sits behind operator:admin when API keys are enabled", async () => {
    const store = fixtureStore();
    const app = createApp(
      store, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      { enabled: true, adminToken: "audit-admin-token" },
      { signer, networkPassphrase: Networks.TESTNET, contractIds: [CORE, ADMIN] },
    );
    const server = http.createServer(app);
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const url = `${base}/api/audit/export?fromLedger=100&toLedger=105`;

      // No key: refused. The admin token alone grants no data-route access.
      assert.equal((await fetch(url)).status, 401);
      assert.equal(
        (await fetch(url, { headers: { authorization: "Bearer audit-admin-token" } })).status,
        401,
      );

      const mint = async (scopes: string[]) => {
        const res = await fetch(`${base}/api/keys`, {
          method: "POST",
          headers: { authorization: "Bearer audit-admin-token", "content-type": "application/json" },
          body: JSON.stringify({ tenant_id: "acme", name: scopes.join("-"), scopes }),
        });
        assert.equal(res.status, 201);
        return (await res.json()).key as string;
      };
      const readKey = await mint(["streams:read"]);
      const denied = await fetch(url, { headers: { "x-api-key": readKey } });
      assert.equal(denied.status, 403);
      assert.match(await denied.text(), /operator:admin/);

      const operatorKey = await mint(["operator:admin"]);
      const ok = await fetch(url, { headers: { "x-api-key": operatorKey } });
      assert.equal(ok.status, 200);
      assert.equal(verifyAuditBundle((await ok.json()) as AuditBundle).ok, true);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});
