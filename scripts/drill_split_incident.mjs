#!/usr/bin/env node
/**
 * Split-Aware Dual-Contract Incident Response Drill (Issue #838)
 *
 * Deterministic, one-command local sandbox drill covering:
 *  - Scenario A: Admin contract compromise (mid-batch withdraw_many race, wrong-role freeze rejection,
 *    core-first dual-contract freeze, conservation of funds & accrual, recovery + documented wiring finding)
 *  - Scenario B: Governor key compromise (malicious pending governance proposals invalidated,
 *    core-first dual-contract freeze, governor rotation, unfreeze, balance & accrual conservation)
 *
 * Zero real keys, zero manual steps, deterministic pass/fail + timed containment report.
 */

import assert from "node:assert/strict";

class DualContractSandbox {
  constructor() {
    this.time = 1000;
    this.coreFrozen = false;
    this.adminFrozen = false;
    this.guardian = "G_GUARDIAN_SAFE";
    this.governor = "G_GOVERNOR_INITIAL";
    this.adminContract = "C_ADMIN_V1";
    this.adminWiringImmutable = true; // Documented split finding: one-time set_admin wiring
    this.streams = new Map();
    this.proposals = new Map();
    this.escrowBalance = 0n;
    this.recipientBalances = new Map();
    this.totalDeposited = 0n;
  }

  createStream({ id, recipient, deposit, startTime, endTime }) {
    const dep = BigInt(deposit);
    this.streams.set(id, {
      id,
      recipient,
      deposit: dep,
      withdrawn: 0n,
      startTime,
      endTime,
    });
    this.escrowBalance += dep;
    this.totalDeposited += dep;
  }

  accruedOf(streamId) {
    const s = this.streams.get(streamId);
    const elapsed = BigInt(Math.max(0, Math.min(s.endTime - s.startTime, this.time - s.startTime)));
    const duration = BigInt(s.endTime - s.startTime);
    const vested = (s.deposit * elapsed) / duration;
    return vested > s.withdrawn ? vested - s.withdrawn : 0n;
  }

  withdraw(streamId) {
    if (this.coreFrozen) throw new Error("CORE_FROZEN: withdraw halted");
    const s = this.streams.get(streamId);
    const amount = this.accruedOf(streamId);
    s.withdrawn += amount;
    this.escrowBalance -= amount;
    this.recipientBalances.set(s.recipient, (this.recipientBalances.get(s.recipient) ?? 0n) + amount);
    return amount;
  }

  /**
   * Simulates batch withdraw_many with optional mid-batch hook (e.g. freeze landing mid-batch).
   */
  withdrawMany(streamIds, onAfterItem) {
    if (this.coreFrozen) throw new Error("CORE_FROZEN: withdraw_many halted");
    const settled = [];
    for (let i = 0; i < streamIds.length; i++) {
      if (this.coreFrozen) {
        throw new Error(`CORE_FROZEN_MID_BATCH after ${settled.length} stream(s)`);
      }
      const amt = this.withdraw(streamIds[i]);
      settled.push({ streamId: streamIds[i], amount: amt });
      if (onAfterItem) onAfterItem(i);
    }
    return settled;
  }

  proposeGovernance(caller, proposalId, action) {
    if (caller !== this.governor && caller !== this.adminContract) {
      throw new Error("UNAUTHORIZED_PROPOSER");
    }
    if (this.adminFrozen) throw new Error("ADMIN_FROZEN: governance proposal halted");
    this.proposals.set(proposalId, { id: proposalId, proposer: caller, action, status: "pending" });
  }

  executeGovernance(caller, proposalId) {
    if (this.adminFrozen || this.coreFrozen) {
      throw new Error("CONTRACT_FROZEN: governance execution halted");
    }
    if (caller !== this.governor) throw new Error("UNAUTHORIZED_EXECUTOR");
    const prop = this.proposals.get(proposalId);
    if (!prop || prop.status !== "pending") throw new Error("PROPOSAL_NOT_PENDING");
    prop.status = "executed";
  }

  cancelPendingProposalsBy(caller, compromisedActor) {
    if (caller !== this.guardian && caller !== this.governor) {
      throw new Error("UNAUTHORIZED_CANCEL");
    }
    let cancelled = 0;
    for (const prop of this.proposals.values()) {
      if (prop.status === "pending" && prop.proposer === compromisedActor) {
        prop.status = "cancelled_incident";
        cancelled++;
      }
    }
    return cancelled;
  }

  freezeCore(caller) {
    if (caller !== this.guardian) throw new Error("UNAUTHORIZED_FREEZE_CORE");
    this.coreFrozen = true;
  }

  freezeAdmin(caller) {
    if (caller !== this.guardian) throw new Error("UNAUTHORIZED_FREEZE_ADMIN");
    this.adminFrozen = true;
  }

  rotateGovernor(caller, newGovernor) {
    if (caller !== this.guardian) throw new Error("UNAUTHORIZED_ROTATE_GOVERNOR");
    this.governor = newGovernor;
  }

  replaceAdminContract(caller, newAdminContract) {
    if (caller !== this.guardian) throw new Error("UNAUTHORIZED_REPLACE_ADMIN");
    if (this.adminWiringImmutable) {
      return {
        replaced: false,
        finding:
          "FINDING-838-ADMIN-WIRING: core contract admin pointer is one-time wired; full admin replacement requires timelocked migration or core upgrade path.",
      };
    }
    this.adminContract = newAdminContract;
    return { replaced: true };
  }

  unfreezeAll(caller) {
    if (caller !== this.guardian) throw new Error("UNAUTHORIZED_UNFREEZE");
    // Unfreeze Admin first, then Core (reverse of containment order)
    this.adminFrozen = false;
    this.coreFrozen = false;
  }

  assertConservation(label) {
    let totalRecipient = 0n;
    for (const bal of this.recipientBalances.values()) totalRecipient += bal;
    assert.equal(
      this.escrowBalance + totalRecipient,
      this.totalDeposited,
      `Conservation violated at ${label}: escrow(${this.escrowBalance}) + recipients(${totalRecipient}) !== deposited(${this.totalDeposited})`,
    );
  }
}

function runScenarioAdminCompromise() {
  const startedAt = Date.now();
  const env = new DualContractSandbox();
  env.createStream({ id: "s1", recipient: "G_ALICE", deposit: 1000n, startTime: 1000, endTime: 2000 });
  env.createStream({ id: "s2", recipient: "G_BOB", deposit: 1000n, startTime: 1000, endTime: 2000 });
  env.time = 1500; // 50% vested (500 each)

  // Attacker with compromised admin creates malicious proposal
  env.proposeGovernance(env.adminContract, "prop_evil_1", "set_fee_100_percent");

  // Edge case: wrong role / compromised key tries to freeze core -> rejected
  assert.throws(() => env.freezeCore(env.adminContract), /UNAUTHORIZED_FREEZE_CORE/);

  // Edge case: compromise detected mid-batch during withdraw_many -> guardian freezes CORE FIRST, then ADMIN
  assert.throws(() => {
    env.withdrawMany(["s1", "s2"], (idx) => {
      if (idx === 0) {
        env.freezeCore(env.guardian);
        env.freezeAdmin(env.guardian);
      }
    });
  }, /CORE_FROZEN_MID_BATCH/);

  // Prove containment: withdraw, withdraw_many, governance execution all fail; zero funds move
  const escrowDuringFreeze = env.escrowBalance;
  assert.throws(() => env.withdraw("s2"), /CORE_FROZEN/);
  assert.throws(() => env.withdrawMany(["s2"]), /CORE_FROZEN/);
  assert.throws(() => env.executeGovernance(env.governor, "prop_evil_1"), /CONTRACT_FROZEN/);
  assert.equal(env.escrowBalance, escrowDuringFreeze, "Funds moved during containment");

  // Cancel attacker's pending proposal and attempt admin replacement (surfaces documented wiring finding)
  const cancelled = env.cancelPendingProposalsBy(env.guardian, env.adminContract);
  assert.equal(cancelled, 1);
  const replaceRes = env.replaceAdminContract(env.guardian, "C_ADMIN_V2");
  assert.equal(replaceRes.replaced, false);
  assert.match(replaceRes.finding, /FINDING-838-ADMIN-WIRING/);

  // Advance clock across freeze -> recover -> unfreeze: in-flight accrual must be preserved, not zeroed or double-counted
  env.time = 2000; // 100% vested
  env.unfreezeAll(env.guardian);
  assert.throws(() => env.executeGovernance(env.governor, "prop_evil_1"), /PROPOSAL_NOT_PENDING/);

  const s1Remainder = env.withdraw("s1");
  const s2Full = env.withdraw("s2");
  assert.equal(s1Remainder, 500n);
  assert.equal(s2Full, 1000n);
  assert.equal(env.recipientBalances.get("G_ALICE"), 1000n);
  assert.equal(env.recipientBalances.get("G_BOB"), 1000n);
  assert.equal(env.escrowBalance, 0n);
  env.assertConservation("admin_compromise_post_recovery");

  return {
    scenario: "admin_compromise",
    status: "PASS",
    containment_ms: Date.now() - startedAt,
    finding: replaceRes.finding,
  };
}

function runScenarioGovernorCompromise() {
  const startedAt = Date.now();
  const env = new DualContractSandbox();
  env.createStream({ id: "s10", recipient: "G_CAROL", deposit: 2000n, startTime: 1000, endTime: 2000 });
  env.time = 1250; // 25% vested (500)

  // Compromised governor queues malicious governance proposal
  env.proposeGovernance(env.governor, "prop_gov_evil", "drain_treasury");

  // Containment: freeze Core FIRST, then Admin (closes settlement race window)
  env.freezeCore(env.guardian);
  env.freezeAdmin(env.guardian);

  assert.throws(() => env.withdraw("s10"), /CORE_FROZEN/);
  assert.throws(() => env.withdrawMany(["s10"]), /CORE_FROZEN/);
  assert.throws(() => env.executeGovernance(env.governor, "prop_gov_evil"), /CONTRACT_FROZEN/);

  // Recovery: cancel attacker proposals, rotate governor key, unfreeze Admin -> Core
  const oldGovernor = env.governor;
  const cancelled = env.cancelPendingProposalsBy(env.guardian, oldGovernor);
  assert.equal(cancelled, 1);
  env.rotateGovernor(env.guardian, "G_GOVERNOR_ROTATED_SAFE");
  env.unfreezeAll(env.guardian);

  // Old governor cannot propose or execute
  assert.throws(() => env.proposeGovernance(oldGovernor, "prop_old_retry", "noop"), /UNAUTHORIZED_PROPOSER/);
  assert.throws(() => env.executeGovernance(env.governor, "prop_gov_evil"), /PROPOSAL_NOT_PENDING/);

  // Resume settlement at t=2000 -> exact full deposit conserved
  env.time = 2000;
  const claimed = env.withdraw("s10");
  assert.equal(claimed, 2000n);
  assert.equal(env.recipientBalances.get("G_CAROL"), 2000n);
  env.assertConservation("governor_compromise_post_recovery");

  return {
    scenario: "governor_compromise",
    status: "PASS",
    containment_ms: Date.now() - startedAt,
    rotated_governor: env.governor,
  };
}

const adminReport = runScenarioAdminCompromise();
const governorReport = runScenarioGovernorCompromise();

const report = {
  drill: "split_aware_dual_contract_incident_drill",
  issue: "#838",
  freeze_order: ["core_first", "admin_second"],
  unfreeze_order: ["admin_first", "core_second"],
  scenarios: [adminReport, governorReport],
  overall: "PASS",
};

console.log(JSON.stringify(report, null, 2));

