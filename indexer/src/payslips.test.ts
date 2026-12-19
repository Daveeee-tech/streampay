import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  authorizePayslipAccess,
  buildPayslipAttestationPayload,
  filterPayslipsForRequester,
  generatePayslip,
  generatePayslipBatch,
  payslipAttestationLinkage,
  reconcilePayslipsWithAnalytics,
  renderPayslipCsv,
  renderPayslipHtml,
  renderPayslipJson,
  verifyPayslipContentHash,
  type PayslipInput,
} from "./payslips.js";

const EMPLOYER = "GEMPLOYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ALICE = "GALICEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const BOB = "GBOBAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

// Period [1000, 2000). Hand-computed fixture:
// - s1 USDC 10000 over [0,10000) = 1/s. Accrued in period 1000.
//   Claims: 400@500 (before), 100@1000 (at start: included),
//   300@1500 fee 5, 999@2000 (at end: excluded, next period).
//   Claimed in period 400, fees 5, outstanding A(2000)-800 = 1200.
// - s2 XLM 5000 over [1000,2000) = 5/s, paused [1200,1500).
//   Actual accrued = 700 active seconds * 5 = 3500 (not schedule 5000).
//   Claim 1000@1600, outstanding 2500.
// - s3 USDC rate amendment: [0,1500) 1500/1500 = 1/s, then
//   [1500,2500) 3000/1000 = 3/s. Accrued in period 500 + 1500 = 2000.
//   Claim 500@1800, outstanding A(2000)-500 = 3000-500 = 2500.
// Totals: USDC accrued 3000 claimed 900 fees 5 outstanding 3700;
//         XLM  accrued 3500 claimed 1000 fees 0 outstanding 2500.
function aliceInput(overrides: Partial<PayslipInput> = {}): PayslipInput {
  return {
    employee: { rosterId: "emp-1", displayName: "Alice", walletAddress: ALICE },
    employer: { senderAddress: EMPLOYER, displayName: "Acme" },
    payrollRunId: "run-2026-12",
    period: { start: 1000, end: 2000, label: "December" },
    dataAsOfLedger: 424242,
    generatedAt: "2026-12-18T00:00:00Z",
    streams: [
      {
        streamId: "s2", asset: "XLM", sender: EMPLOYER, recipient: ALICE,
        deposit: 5000n, startTime: 1000, endTime: 2000, status: "active",
        pauseIntervals: [{ pausedAt: 1200, resumedAt: 1500 }],
        claims: [{ timestamp: 1600, amount: 1000n }],
      },
      {
        streamId: "s1", asset: "USDC", sender: EMPLOYER, recipient: ALICE,
        deposit: 10000n, startTime: 0, endTime: 10000, status: "active",
        claims: [
          { timestamp: 500, amount: 400n },
          { timestamp: 1000, amount: 100n },
          { timestamp: 1500, amount: 300n, fee: 5n },
          { timestamp: 2000, amount: 999n },
        ],
      },
      {
        streamId: "s3", asset: "USDC", sender: EMPLOYER, recipient: ALICE,
        deposit: 4500n, startTime: 0, endTime: 2500, status: "active",
        segments: [
          { startTime: 0, endTime: 1500, allocation: 1500n, basisSeconds: 1500 },
          { startTime: 1500, endTime: 2500, allocation: 3000n, basisSeconds: 1000 },
        ],
        claims: [{ timestamp: 1800, amount: 500n }],
      },
    ],
    ...overrides,
  };
}

describe("generatePayslip (#783)", () => {
  it("matches hand-computed accrued/claimed/outstanding per asset", () => {
    const doc = generatePayslip(aliceInput());
    // Stable ordering: asset, then stream id (input order was s2, s1, s3).
    assert.deepEqual(doc.content.lines.map((l) => l.stream_id), ["s1", "s3", "s2"]);
    const [s1, s3, s2] = doc.content.lines;
    assert.equal(s1!.rate_per_second, "1");
    assert.equal(s1!.accrued_in_period, "1000");
    assert.equal(s1!.claimed_in_period, "400"); // 100@start included, 999@end excluded
    assert.equal(s1!.fees_in_period, "5");
    assert.equal(s1!.outstanding_at_period_end, "1200");
    assert.equal(s2!.accrued_in_period, "3500"); // pause actuals, not 5000 schedule
    assert.equal(s2!.claimed_in_period, "1000");
    assert.equal(s2!.outstanding_at_period_end, "2500");
    assert.ok(s2!.annotations.some((a) => a.includes("paused")));
    // Rate amendment: annotated, segment split, no blended rate.
    assert.equal(s3!.rate_per_second, null);
    assert.deepEqual(s3!.segments.map((s) => [s.rate_per_second, s.accrued_in_period]), [["1", "500"], ["3", "1500"]]);
    assert.equal(s3!.accrued_in_period, "2000");
    assert.equal(s3!.outstanding_at_period_end, "2500");
    assert.ok(s3!.annotations.some((a) => a.includes("rate amended")));
    // Two assets, totals separate, never summed across assets.
    assert.deepEqual(doc.content.totals_by_asset, [
      {
        asset: "USDC", stream_count: 2, accrued_in_period: "3000",
        claimed_in_period: "900", settlement_in_period: "0",
        fees_in_period: "5", outstanding_at_period_end: "3700",
      },
      {
        asset: "XLM", stream_count: 1, accrued_in_period: "3500",
        claimed_in_period: "1000", settlement_in_period: "0",
        fees_in_period: "0", outstanding_at_period_end: "2500",
      },
    ]);
    assert.equal(doc.content.data_as_of_ledger, 424242);
    assert.equal(doc.content.period.boundary, "[start,end)");
  });

  it("regenerating the same data yields identical hash and id, regardless of generatedAt", () => {
    const a = generatePayslip(aliceInput());
    const b = generatePayslip(aliceInput({ generatedAt: "2027-01-01T00:00:00Z" }));
    assert.equal(a.content_hash, b.content_hash);
    assert.equal(a.payslip_id, b.payslip_id);
    assert.match(a.content_hash, /^[0-9a-f]{64}$/);
    assert.equal(a.payslip_id, `payslip_${a.content_hash.slice(0, 32)}`);
    assert.ok(verifyPayslipContentHash(a));
    const tampered = structuredClone(a);
    tampered.content.totals_by_asset[0]!.claimed_in_period = "901";
    assert.equal(verifyPayslipContentHash(tampered), false);
  });

  it("cancelled mid-period: accrual stops at cancellation, settlement settles outstanding", () => {
    const doc = generatePayslip(aliceInput({
      streams: [{
        streamId: "s9", asset: "USDC", sender: EMPLOYER, recipient: ALICE,
        deposit: 10000n, startTime: 0, endTime: 10000, status: "cancelled",
        cancelledAt: 1400,
        claims: [
          { timestamp: 500, amount: 200n },
          { timestamp: 1400, amount: 1200n, kind: "cancellation_settlement" },
        ],
      }],
    }));
    const line = doc.content.lines[0]!;
    assert.equal(line.accrued_in_period, "400"); // A(1400)-A(1000), not A(2000)-A(1000)
    assert.equal(line.claimed_in_period, "1200");
    assert.equal(line.settlement_in_period, "1200");
    assert.equal(line.outstanding_at_period_end, "0");
    assert.ok(line.annotations.some((a) => a.includes("cancelled")));
  });

  it("still-paused stream stays frozen at the pause point", () => {
    const doc = generatePayslip(aliceInput({
      streams: [{
        streamId: "s8", asset: "USDC", sender: EMPLOYER, recipient: ALICE,
        deposit: 10000n, startTime: 0, endTime: 10000, status: "paused",
        pauseIntervals: [{ pausedAt: 1300, resumedAt: null }],
        claims: [],
      }],
    }));
    assert.equal(doc.content.lines[0]!.accrued_in_period, "300"); // 1000..1300 only
    assert.equal(doc.content.lines[0]!.outstanding_at_period_end, "1300");
  });

  it("rejects claims exceeding accrual and party mismatches", () => {
    assert.throws(
      () => generatePayslip(aliceInput({
        streams: [{
          streamId: "bad", asset: "USDC", sender: EMPLOYER, recipient: ALICE,
          deposit: 1000n, startTime: 0, endTime: 1000,
          claims: [{ timestamp: 100, amount: 500n }],
        }],
      })),
      /exceed accrued/,
    );
    assert.throws(
      () => generatePayslip(aliceInput({
        streams: [{
          streamId: "bad", asset: "USDC", sender: EMPLOYER, recipient: BOB,
          deposit: 1000n, startTime: 0, endTime: 1000,
        }],
      })),
      /do not match/,
    );
    assert.throws(() => generatePayslip(aliceInput({ period: { start: 2000, end: 2000 } })), /half-open/);
  });
});

describe("access model (#783)", () => {
  const doc = generatePayslip(aliceInput());
  it("employee sees own, employer sees its run, others are denied", () => {
    assert.deepEqual(authorizePayslipAccess({ walletAddress: ALICE, role: "employee" }, doc), { allowed: true, as: "employee" });
    assert.deepEqual(authorizePayslipAccess({ walletAddress: EMPLOYER, role: "employer" }, doc), { allowed: true, as: "employer" });
    // Cross-tenant: employee B cannot fetch A's payslip.
    assert.equal(authorizePayslipAccess({ walletAddress: BOB, role: "employee" }, doc).allowed, false);
    assert.equal(authorizePayslipAccess({ walletAddress: BOB, role: "employer" }, doc).allowed, false);
    // Even the right wallet with the wrong tenant is denied.
    assert.deepEqual(
      authorizePayslipAccess({ walletAddress: ALICE, role: "employee", tenantId: "other-tenant" }, doc),
      { allowed: false, reason: "tenant_mismatch" },
    );
  });

  it("list filtering is tenant-scoped and run/period filtered", () => {
    const bobDoc = generatePayslip(aliceInput({
      employee: { rosterId: "emp-2", walletAddress: BOB },
      streams: [{
        streamId: "sb", asset: "USDC", sender: EMPLOYER, recipient: BOB,
        deposit: 10000n, startTime: 0, endTime: 10000,
        claims: [{ timestamp: 1500, amount: 100n }],
      }],
    }));
    const all = [doc, bobDoc];
    assert.deepEqual(
      filterPayslipsForRequester({ walletAddress: ALICE, role: "employee" }, all).map((p) => p.payslip_id),
      [doc.payslip_id],
    );
    assert.equal(filterPayslipsForRequester({ walletAddress: EMPLOYER, role: "employer" }, all).length, 2);
    assert.equal(
      filterPayslipsForRequester({ walletAddress: EMPLOYER, role: "employer" }, all, { payrollRunId: "nope" }).length,
      0,
    );
    assert.equal(
      filterPayslipsForRequester({ walletAddress: BOB, role: "employer", tenantId: "other" }, all).length,
      0,
    );
  });
});

describe("batch generation (#783)", () => {
  it("isolates per-employee failures, reports progress, rejects duplicates", () => {
    const bad = aliceInput({
      employee: { rosterId: "emp-bad", walletAddress: BOB },
      streams: [{
        streamId: "bad", asset: "USDC", sender: EMPLOYER, recipient: BOB,
        deposit: 1000n, startTime: 0, endTime: 1000,
        claims: [{ timestamp: 100, amount: 500n }],
      }],
    });
    const progress: string[] = [];
    const result = generatePayslipBatch([aliceInput(), bad, aliceInput()], {
      onProgress: (p) => progress.push(`${p.completed}/${p.total}:${p.status}`),
    });
    assert.equal(result.total, 3);
    assert.equal(result.succeeded, 1);
    assert.equal(result.failed, 2);
    assert.equal(result.failures[0]!.employee_roster_id, "emp-bad");
    assert.equal(result.failures[0]!.code, "claim_exceeds_accrued");
    assert.equal(result.failures[1]!.code, "duplicate_employee");
    assert.deepEqual(progress, ["1/3:generated", "2/3:failed", "3/3:failed"]);
  });
});

describe("reconciliation with analytics (#783)", () => {
  it("claimed withdrawals reconcile per asset for the same sender/period", () => {
    const doc = generatePayslip(aliceInput());
    const rows = [
      { token: "USDC", period_start_ms: 1_000_000, period_end_ms: 2_000_000, claimed: 900n },
      { token: "XLM", period_start_ms: 1_000_000, period_end_ms: 2_000_000, claimed: "1000" },
      { token: "USDC", period_start_ms: 0, period_end_ms: 1_000_000, claimed: 400n }, // other period: ignored
    ];
    const result = reconcilePayslipsWithAnalytics([doc], rows, {
      sender: EMPLOYER, periodStart: 1000, periodEnd: 2000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.payslips_reconciled, 1);
    assert.deepEqual(result.rows.map((r) => [r.asset, r.claimed_difference, r.match]), [
      ["USDC", "0", true],
      ["XLM", "0", true],
    ]);

    const mismatch = reconcilePayslipsWithAnalytics([doc], [
      { token: "USDC", period_start_ms: 1_000_000, period_end_ms: 2_000_000, claimed: 899n },
    ], { sender: EMPLOYER, periodStart: 1000, periodEnd: 2000 });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.rows[0]!.claimed_difference, "1");
    // XLM present only on the payslip side also fails, with analytics zero.
    assert.equal(mismatch.rows[1]!.analytics_claimed, "0");
    assert.equal(mismatch.rows[1]!.match, false);
  });

  it("settlement is excluded from claimed and compared only when analytics supplies it", () => {
    const doc = generatePayslip(aliceInput({
      streams: [{
        streamId: "s9", asset: "USDC", sender: EMPLOYER, recipient: ALICE,
        deposit: 10000n, startTime: 0, endTime: 10000, cancelledAt: 1400,
        claims: [
          { timestamp: 500, amount: 200n },
          { timestamp: 1200, amount: 100n },
          { timestamp: 1400, amount: 1100n, kind: "cancellation_settlement" },
        ],
      }],
    }));
    const result = reconcilePayslipsWithAnalytics([doc], [
      { token: "USDC", period_start_ms: 1_000_000, period_end_ms: 2_000_000, claimed: 100n, settled: 1100n },
    ], { sender: EMPLOYER, periodStart: 1000, periodEnd: 2000 });
    assert.equal(result.ok, true);
    assert.equal(result.rows[0]!.payslip_claimed_withdrawals, "100");
    assert.equal(result.rows[0]!.settlement_difference, "0");
  });
});

describe("rendering (#783)", () => {
  const doc = generatePayslip(aliceInput({
    employee: { rosterId: "emp,1", displayName: "<script>alert(1)</script>", walletAddress: ALICE },
  }));

  it("JSON is deterministic, amounts are strings, hash and instructions included", () => {
    const json = renderPayslipJson(doc);
    assert.equal(json, renderPayslipJson(doc));
    const parsed = JSON.parse(json);
    assert.equal(parsed.content_hash, doc.content_hash);
    assert.equal(parsed.generated_at, "2026-12-18T00:00:00Z");
    assert.equal(typeof parsed.content.lines[0].accrued_in_period, "string");
    assert.ok(parsed.verification.instructions.length >= 3);
    assert.ok(json.includes("half-open"));
  });

  it("CSV has line, per-asset total and verification rows with escaping", () => {
    const csv = renderPayslipCsv(doc);
    assert.equal(csv, renderPayslipCsv(doc));
    const rows = csv.trimEnd().split("\n");
    assert.ok(rows[0]!.startsWith("row_type,payslip_id,content_hash,"));
    assert.equal(rows.filter((r) => r.startsWith("line,")).length, 3);
    assert.equal(rows.filter((r) => r.startsWith("total,")).length, 2);
    assert.ok(rows.some((r) => r.startsWith("verification,") && r.includes(doc.content_hash)));
    assert.ok(csv.includes('"emp,1"')); // comma in identifier is quoted
    assert.ok(csv.includes("never summed across assets"));
  });

  it("HTML is printable, deterministic, escaped, and carries hash + instructions", () => {
    const html = renderPayslipHtml(doc);
    assert.equal(html, renderPayslipHtml(doc));
    assert.ok(html.includes(doc.content_hash));
    assert.ok(html.includes("@media print"));
    assert.ok(html.includes("<h2>Verification</h2>"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(!html.includes("<script>alert"));
    assert.ok(html.includes("3700")); // USDC outstanding total
    assert.ok(html.includes("Data as of ledger: 424242"));
  });

  it("attestation payload binds id, hash, tenant, period and ledger", () => {
    const payload = buildPayslipAttestationPayload(doc);
    const parsed = JSON.parse(payload);
    assert.equal(parsed.schema, "streampay.payslip-attestation/v1");
    assert.equal(parsed.content_hash, doc.content_hash);
    assert.equal(parsed.payslip_id, doc.payslip_id);
    assert.equal(parsed.data_as_of_ledger, 424242);
    const linkage = payslipAttestationLinkage(doc, { signerPublicKey: "GKEY", signature: "c2ln" });
    assert.match(linkage.payload_sha256, /^[0-9a-f]{64}$/);
    const withAttestation = { ...doc, attestation: linkage };
    assert.ok(renderPayslipHtml(withAttestation).includes(linkage.payload_sha256));
    assert.ok(renderPayslipJson(withAttestation).includes('"attestation"'));
    // Attestation lives outside hashed content: hash still verifies.
    assert.ok(verifyPayslipContentHash(withAttestation));
  });
});
