import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { filterBreaks, reconcileOfframp } from "./reconcile.js";
import {
  assertNoKycOrBankFields,
  exportAuditCsv,
  exportAuditJson,
  OfframpAuditTrail,
} from "./audit-export.js";
import { ALL_BREAKS_OFFRAMP_FIXTURE, CLEAN_OFFRAMP_FIXTURE } from "./fixtures.js";
import type { OfframpBreakType } from "./types.js";

const REFERENCE_NOW = "2026-12-01T12:00:00.000Z";

describe("off-ramp reconciliation & audit trail (#778)", () => {
  it("reconciles clean end-to-end fixture with zero breaks and stable export hash", () => {
    const res1 = reconcileOfframp(CLEAN_OFFRAMP_FIXTURE, { now: REFERENCE_NOW });
    const res2 = reconcileOfframp(CLEAN_OFFRAMP_FIXTURE, { now: "2026-12-02T00:00:00.000Z" });

    assert.equal(res1.breaks.length, 0);
    assert.equal(res1.summary.reconciledCount, 1);
    assert.equal(res1.summary.brokenCount, 0);
    assert.equal(res1.records[0]?.fiatSettlementRef, "FIAT-SET-20261201-001");
    assert.ok(res1.records[0]!.timeline.length >= 5);

    const json1 = exportAuditJson(res1.records);
    const json2 = exportAuditJson(res2.records);
    assert.equal(json1.contentHash, json2.contentHash);

    const csv1 = exportAuditCsv(res1.records);
    const csv2 = exportAuditCsv(res2.records);
    assert.equal(csv1.contentHash, csv2.contentHash);
    assert.ok(csv1.payload.includes("100.0000000"));
    assert.ok(csv1.payload.includes("1000000000"));
  });

  it("detects and classifies all six break types from fixture dataset", () => {
    const res = reconcileOfframp(ALL_BREAKS_OFFRAMP_FIXTURE, {
      now: REFERENCE_NOW,
      staleThresholdMs: 24 * 60 * 60 * 1000,
    });

    const expectedTypes: OfframpBreakType[] = [
      "claimed_but_never_initiated",
      "paid_but_anchor_unknown",
      "amount_mismatch",
      "refunded_but_not_recorded",
      "duplicate_payment",
      "stale_non_terminal",
    ];

    assert.equal(res.breaks.length, 6);
    for (const t of expectedTypes) {
      assert.equal(res.summary.breaksByType[t], 1, `Expected 1 break of type ${t}`);
    }

    // Severity ranking: critical (1) before high (2) before medium (3)
    for (let i = 1; i < res.breaks.length; i++) {
      assert.ok(res.breaks[i]!.severityRank >= res.breaks[i - 1]!.severityRank);
    }
  });

  it("links duplicate_payment and amount_mismatch breaks to both pieces of evidence", () => {
    const res = reconcileOfframp(ALL_BREAKS_OFFRAMP_FIXTURE, { now: REFERENCE_NOW });

    const dup = res.breaks.find((b) => b.type === "duplicate_payment");
    assert.ok(dup);
    assert.equal(dup.evidence.length, 2);
    assert.deepEqual(
      dup.evidence.map((e) => e.id).sort(),
      ["tx-pay-b5-one", "tx-pay-b5-two"]
    );

    const drift = res.breaks.find((b) => b.type === "amount_mismatch");
    assert.ok(drift);
    assert.equal(drift.evidence.length, 2);
    assert.equal(drift.evidence[0]?.leg, "stellar_payment");
    assert.equal(drift.evidence[1]?.leg, "anchor_status");
  });

  it("is idempotent across re-runs without creating duplicate break records", () => {
    const first = reconcileOfframp(ALL_BREAKS_OFFRAMP_FIXTURE, { now: REFERENCE_NOW });
    const second = reconcileOfframp(ALL_BREAKS_OFFRAMP_FIXTURE, {
      now: REFERENCE_NOW,
      existingBreaks: first.breaks,
    });

    assert.equal(second.breaks.length, first.breaks.length);
    assert.deepEqual(
      second.breaks.map((b) => b.breakId),
      first.breaks.map((b) => b.breakId)
    );
  });

  it("enforces zero KYC/bank/personal fields in audit trail and exports", () => {
    const res = reconcileOfframp(CLEAN_OFFRAMP_FIXTURE, { now: REFERENCE_NOW });
    const trail = new OfframpAuditTrail();
    for (const r of res.records) {
      trail.append(r, REFERENCE_NOW);
      assertNoKycOrBankFields(r);
    }

    assert.throws(() => {
      assertNoKycOrBankFields({
        ...res.records[0],
        nested: { iban: "DE89370400440532013000" },
      });
    }, /Forbidden KYC\/bank\/PII field/);
  });

  it("supports operator filters by anchor, asset, age, and type", () => {
    const res = reconcileOfframp(ALL_BREAKS_OFFRAMP_FIXTURE, { now: REFERENCE_NOW });

    const gammaBreaks = filterBreaks(res.breaks, { anchor: "anchor-gamma.example" });
    assert.equal(gammaBreaks.length, 2);

    const eurcBreaks = filterBreaks(res.breaks, { asset: "EURC" });
    assert.equal(eurcBreaks.length, 1);
    assert.equal(eurcBreaks[0]?.type, "amount_mismatch");

    const oldBreaks = filterBreaks(res.breaks, { minAgeMs: 48 * 60 * 60 * 1000 });
    assert.equal(oldBreaks.length, 1);
    assert.equal(oldBreaks[0]?.type, "stale_non_terminal");
  });
});
