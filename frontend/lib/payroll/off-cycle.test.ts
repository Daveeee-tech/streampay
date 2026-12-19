import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  OffCyclePayrollRegister,
  applyAdvanceRecoveryToPeriod,
} from "./off-cycle.ts";

describe("Off-Cycle Payments, Duplicate Protection & Advance Recovery (#785)", () => {
  it("blocks near-duplicates inside window, supports audited override, and enforces idempotent execution", async () => {
    const reg = new OffCyclePayrollRegister();
    const now = 1_750_000_000_000;

    const { payment: first } = reg.create({
      id: "oc_1",
      idempotencyKey: "idem_oc_1",
      recipient: "G_ALICE",
      departmentId: "eng",
      asset: "USDC",
      amount: 50_000n,
      reasonCode: "bonus",
      relatedPeriod: "2026-06",
      requestedBy: "hr_maker",
      nowMs: now,
    });

    // Near-duplicate inside window blocked by default
    assert.throws(
      () =>
        reg.create({
          id: "oc_2",
          idempotencyKey: "idem_oc_2",
          recipient: "G_ALICE",
          departmentId: "eng",
          asset: "USDC",
          amount: 50_000n,
          reasonCode: "bonus",
          relatedPeriod: "2026-06",
          requestedBy: "hr_maker",
          nowMs: now + 60_000,
        }),
      /Near-duplicate/,
    );

    // Legitimate second bonus allowed with explicit approver override comment
    const { payment: second, duplicateCheck } = reg.create({
      id: "oc_2",
      idempotencyKey: "idem_oc_2",
      recipient: "G_ALICE",
      departmentId: "eng",
      asset: "USDC",
      amount: 50_000n,
      reasonCode: "bonus",
      relatedPeriod: "2026-06",
      requestedBy: "hr_maker",
      duplicateOverride: { approver: "vp_eng", comment: "Second referral bonus approved" },
      nowMs: now + 60_000,
    });
    assert.equal(duplicateCheck.isDuplicate, true);
    assert.equal(second.duplicateOverride?.approver, "vp_eng");

    // Maker-checker enforced
    assert.throws(() => reg.approve(first.id, "hr_maker"), /Maker-checker/);
    reg.approve(first.id, "finance_checker");

    // Idempotent execution: retry after ambiguous outcome never double-pays
    let executions = 0;
    const exec1 = await reg.execute(first.id, async () => {
      executions++;
      return { txHash: "tx_hash_once" };
    });
    const exec2 = await reg.execute(first.id, async () => {
      executions++;
      return { txHash: "tx_hash_should_not_run" };
    });

    assert.equal(executions, 1);
    assert.equal(exec1.deduplicated, false);
    assert.equal(exec2.deduplicated, true);
    assert.equal(exec2.payment.txHash, "tx_hash_once");

    // Appears in department actuals
    const actuals = reg.toDepartmentActuals("2026-06");
    assert.equal(actuals.length, 1);
    assert.equal(actuals[0].claimedAmount, 50_000n);
  });

  it("enforces mandatory reason/period/termination rules and rolls forward excess advance recovery without negative pay", () => {
    const reg = new OffCyclePayrollRegister();

    // Termination without finalAccrualRule rejected
    assert.throws(
      () =>
        reg.create({
          id: "oc_term",
          idempotencyKey: "idem_term",
          recipient: "G_BOB",
          asset: "USDC",
          amount: 100_000n,
          reasonCode: "termination",
          relatedPeriod: "2026-06",
          requestedBy: "hr",
        }),
      /finalAccrualRule/,
    );

    // Correction on already-reported period flags restatement
    const { payment: correction } = reg.create({
      id: "oc_corr",
      idempotencyKey: "idem_corr",
      recipient: "G_BOB",
      asset: "USDC",
      amount: 10_000n,
      reasonCode: "correction",
      relatedPeriod: "2026-05",
      reportedPeriods: ["2026-05"],
      requestedBy: "hr",
    });
    assert.equal(correction.isRestatement, true);

    // Advance recovery exceeding next period earnings rolls forward cleanly (never negative payslip)
    const { payment: advance } = reg.create({
      id: "oc_adv",
      idempotencyKey: "idem_adv",
      recipient: "G_CAROL",
      asset: "USDC",
      amount: 100_000n,
      reasonCode: "advance",
      relatedPeriod: "2026-06",
      recoveryPeriods: ["2026-07"],
      requestedBy: "hr",
    });

    const july = applyAdvanceRecoveryToPeriod({
      payment: advance,
      period: "2026-07",
      periodGrossEarnings: 60_000n,
      nextPeriod: "2026-08",
    });
    assert.equal(july.deductionLine.deductedAmount, 60_000n);
    assert.equal(july.deductionLine.rolledForwardAmount, 40_000n);
    assert.equal(july.netAfterRecovery, 0n);

    const aug = applyAdvanceRecoveryToPeriod({
      payment: advance,
      period: "2026-08",
      periodGrossEarnings: 90_000n,
    });
    assert.equal(aug.deductionLine.deductedAmount, 40_000n);
    assert.equal(aug.netAfterRecovery, 50_000n);
  });

  it("concurrent execute() with the same idempotency key pays exactly once", async () => {
    const reg = new OffCyclePayrollRegister();
    const { payment } = reg.create({
      id: "oc_race",
      idempotencyKey: "idem_race",
      recipient: "G_BOB",
      asset: "USDC",
      amount: 10_000n,
      reasonCode: "bonus",
      relatedPeriod: "2026-06",
      requestedBy: "hr_maker",
      nowMs: 1_750_000_000_000,
    });
    reg.approve(payment.id, "finance_checker");
    let executions = 0;
    const slowPay = async () => {
      executions++;
      await new Promise((r) => setTimeout(r, 25));
      return { txHash: "tx_race_once" };
    };
    const [a, b] = await Promise.all([
      reg.execute(payment.id, slowPay),
      reg.execute(payment.id, slowPay),
    ]);
    assert.equal(executions, 1);
    assert.equal([a.deduplicated, b.deduplicated].filter(Boolean).length, 1);
    assert.equal(a.payment.txHash, "tx_race_once");
    assert.equal(b.payment.txHash, "tx_race_once");
  });
});
