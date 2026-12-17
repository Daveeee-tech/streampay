import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

import {
  applyPayrollDecision,
  batchToPayrollRun,
  deserializePayrollApprovalState,
  isRunExecuted,
  loadPayrollApprovalState,
  markPayrollRunExecuted,
  payrollReleaseGate,
  policyForMaker,
  requestPayrollApproval,
  savePayrollApprovalState,
  serializePayrollApprovalState,
  setPolicyForMaker,
  type PayrollApprovalState,
} from "./payroll-approval-store";
import {
  buildAttestationPayload,
  canonicalJsonStringify,
  hashPayrollRun,
  sep53Digest,
  type PayrollApprovalPolicy,
  type PayrollRun,
} from "./payroll-approvals";

const MAKER = Keypair.random();
const OTHER_MAKER = Keypair.random();
const CHECKER = Keypair.random();
const EMPLOYEE = Keypair.random().publicKey();
const TOKEN = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const NETWORK = "Test SDF Network ; September 2015";
const PUBLIC_NETWORK = "Public Global Stellar Network ; September 2015";
const NOW = 1_800_000_000;

const entries = [
  { recipient: EMPLOYEE, deposit: "900000000", duration: "2592000" },
];

const policy: PayrollApprovalPolicy = {
  approvers: [CHECKER.publicKey()],
  requiredApprovals: 1,
  thresholdAmount: 500_000_000n,
  approvalTtlSeconds: 7 * 24 * 3600,
};

const params = {
  maker: MAKER.publicKey(),
  token: TOKEN,
  entries,
  cancelable: true,
  network: NETWORK,
  now: NOW,
};

function stateWithPolicy(): PayrollApprovalState {
  return setPolicyForMaker({ policies: {}, runs: [] }, MAKER.publicKey(), policy);
}

function approve(
  state: PayrollApprovalState,
  run: PayrollRun,
  network: string = NETWORK,
  decidedAt: number = NOW,
): PayrollApprovalState {
  const payload = buildAttestationPayload({
    run,
    approver: CHECKER.publicKey(),
    decision: "approve",
    decidedAt,
    network,
  });
  const attestation = Buffer.from(
    CHECKER.sign(sep53Digest(canonicalJsonStringify(payload))),
  ).toString("base64");
  const decided = applyPayrollDecision(
    state,
    run.id,
    {
      approver: CHECKER.publicKey(),
      decision: "approve",
      attestation,
      decidedAt,
      network,
    },
    decidedAt,
    network,
  );
  expect(decided.error).toBeNull();
  return decided.state;
}

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("payroll approval store + release gate", () => {
  it("blocks above threshold with no request and before quorum; unlocks after approval", () => {
    let state = stateWithPolicy();
    expect(payrollReleaseGate(state, params).allowed).toBe(false);
    expect(payrollReleaseGate(state, params).message).toMatch(
      /no approval request/,
    );

    const run = batchToPayrollRun({ ...params, instanceId: "run-1" });
    state = requestPayrollApproval(state, run, NOW).state;
    const blocked = payrollReleaseGate(state, params);
    expect(blocked.allowed).toBe(false);
    expect(blocked.message).toMatch(/Waiting on 1 more approval/);

    state = approve(state, run);
    expect(payrollReleaseGate(state, params).allowed).toBe(true);

    // Editing the batch after approval blocks release again.
    const edited = [
      { recipient: EMPLOYEE, deposit: "950000000", duration: "2592000" },
    ];
    expect(
      payrollReleaseGate(state, { ...params, entries: edited }).allowed,
    ).toBe(false);

    // Execution consumes the run and is appended to the audit log.
    state = markPayrollRunExecuted(state, run.id, MAKER.publicKey(), NOW);
    expect(isRunExecuted(state.runs[0])).toBe(true);
    expect(state.runs[0].executedAt).toBe(NOW);
    expect(state.runs[0].auditLog.map((entry) => entry.action)).toEqual([
      "run_created",
      "approval_requested",
      "approved",
      "executed",
    ]);
    // Idempotent: consuming again appends nothing.
    const again = markPayrollRunExecuted(state, run.id, MAKER.publicKey(), NOW + 1);
    expect(again.runs[0].auditLog).toHaveLength(4);
    expect(again.runs[0].executedAt).toBe(NOW);
  });

  it("executed runs cannot re-release; identical future payroll needs fresh approval", () => {
    let state = stateWithPolicy();
    const run = batchToPayrollRun({ ...params, instanceId: "run-1" });
    state = requestPayrollApproval(state, run, NOW).state;
    state = approve(state, run);
    expect(payrollReleaseGate(state, params).allowed).toBe(true);
    state = markPayrollRunExecuted(state, run.id, MAKER.publicKey(), NOW);

    // Double-pay guard: same batch, approvals still within TTL.
    const replay = payrollReleaseGate(state, { ...params, now: NOW + 60 });
    expect(replay.allowed).toBe(false);
    expect(replay.message).toMatch(/already released/);

    // Decisions on a consumed run are refused.
    const late = applyPayrollDecision(
      state,
      run.id,
      {
        approver: CHECKER.publicKey(),
        decision: "approve",
        decidedAt: NOW,
        network: NETWORK,
      },
      NOW,
      NETWORK,
    );
    expect(late.error).toMatch(/already executed/);

    // Identical future payroll: fresh instance, fresh quorum. The old
    // approval attests the old instance hash and cannot count.
    const next = batchToPayrollRun({
      ...params,
      instanceId: "run-2",
      now: NOW + 30 * 24 * 3600,
    });
    expect(next.id).not.toBe(run.id);
    expect(hashPayrollRun(next)).not.toBe(hashPayrollRun(run));
    const later = NOW + 30 * 24 * 3600;
    const requested = requestPayrollApproval(state, next, later);
    expect(requested.created).toBe(true);
    state = requested.state;
    expect(
      payrollReleaseGate(state, { ...params, now: later }).allowed,
    ).toBe(false);
    state = approve(state, requested.run, NETWORK, later);
    expect(
      payrollReleaseGate(state, { ...params, now: later }).allowed,
    ).toBe(true);
  });

  it("flipping cancelable after quorum re-blocks release", () => {
    let state = stateWithPolicy();
    const run = batchToPayrollRun({ ...params, instanceId: "run-1" });
    state = requestPayrollApproval(state, run, NOW).state;
    state = approve(state, run);
    expect(payrollReleaseGate(state, params).allowed).toBe(true);

    const flipped = payrollReleaseGate(state, { ...params, cancelable: false });
    expect(flipped.allowed).toBe(false);
    // And the hash itself binds cancelable.
    expect(
      hashPayrollRun({ ...run, cancelable: false }),
    ).not.toBe(hashPayrollRun(run));
  });

  it("cross-network approvals never count", () => {
    let state = stateWithPolicy();
    const run = batchToPayrollRun({ ...params, instanceId: "run-1" });
    state = requestPayrollApproval(state, run, NOW).state;

    // A decision signed for mainnet is refused in testnet evaluation.
    const payload = buildAttestationPayload({
      run,
      approver: CHECKER.publicKey(),
      decision: "approve",
      decidedAt: NOW,
      network: PUBLIC_NETWORK,
    });
    const attestation = Buffer.from(
      CHECKER.sign(sep53Digest(canonicalJsonStringify(payload))),
    ).toString("base64");
    const refused = applyPayrollDecision(
      state,
      run.id,
      {
        approver: CHECKER.publicKey(),
        decision: "approve",
        attestation,
        decidedAt: NOW,
        network: PUBLIC_NETWORK,
      },
      NOW,
      NETWORK,
    );
    expect(refused.error).toMatch(/cross-network/);

    // Even if a testnet approval is already stored, mainnet evaluation
    // does not count it.
    state = approve(state, run);
    expect(payrollReleaseGate(state, params).allowed).toBe(true);
    expect(
      payrollReleaseGate(state, { ...params, network: PUBLIC_NETWORK })
        .allowed,
    ).toBe(false);
  });

  it("no policy for this maker does not block; another maker's policy does not gate", () => {
    // Opt-in: unconfigured maker releases ungated.
    expect(
      payrollReleaseGate({ policies: {}, runs: [] }, params).allowed,
    ).toBe(true);
    // Policy scoped to a different maker leaves this maker ungated...
    const other = setPolicyForMaker(
      { policies: {}, runs: [] },
      OTHER_MAKER.publicKey(),
      policy,
    );
    expect(payrollReleaseGate(other, params).allowed).toBe(true);
    // ...while gating its own maker above threshold.
    expect(
      payrollReleaseGate(other, { ...params, maker: OTHER_MAKER.publicKey() })
        .allowed,
    ).toBe(false);
    // Legacy unscoped policy gates nobody until re-saved per maker.
    const legacy: PayrollApprovalState = {
      policies: {},
      unscopedPolicy: policy,
      runs: [],
    };
    expect(payrollReleaseGate(legacy, params).allowed).toBe(true);
    expect(policyForMaker(legacy, MAKER.publicKey())).toBeNull();
  });

  it("allows below-threshold batches without a request", () => {
    const small = [
      { recipient: EMPLOYEE, deposit: "1000", duration: "2592000" },
    ];
    const gate = payrollReleaseGate(stateWithPolicy(), {
      ...params,
      entries: small,
    });
    expect(gate.allowed).toBe(true);
  });

  it("persists per-maker policies, runs, executed state and audit log", () => {
    const storage = fakeStorage();
    const run = batchToPayrollRun({ ...params, instanceId: "run-1" });
    let state = requestPayrollApproval(stateWithPolicy(), run, NOW).state;
    state = markPayrollRunExecuted(state, run.id, MAKER.publicKey(), NOW);
    savePayrollApprovalState(state, storage, "testnet");
    const loaded = loadPayrollApprovalState(storage, "testnet");
    expect(
      policyForMaker(loaded, MAKER.publicKey())?.thresholdAmount,
    ).toBe(500_000_000n);
    expect(loaded.runs[0].run.lineItems[0].amount).toBe(900_000_000n);
    expect(loaded.runs[0].run.instanceId).toBe("run-1");
    expect(loaded.runs[0].run.cancelable).toBe(true);
    expect(isRunExecuted(loaded.runs[0])).toBe(true);
    expect(
      deserializePayrollApprovalState(serializePayrollApprovalState(state)),
    ).toEqual(state);

    // Legacy single-policy shape migrates to unscoped (gates nobody),
    // runs and their executed audit entries survive.
    const legacyRaw = JSON.stringify({
      policy: { ...policy, thresholdAmount: "500000000" },
      runs: JSON.parse(serializePayrollApprovalState(state)).runs,
    });
    const migrated = deserializePayrollApprovalState(legacyRaw);
    expect(migrated.policies).toEqual({});
    expect(migrated.unscopedPolicy?.thresholdAmount).toBe(500_000_000n);
    expect(isRunExecuted(migrated.runs[0])).toBe(true);

    // Corrupt storage never throws.
    storage.setItem("streampay:testnet:payrollApprovals:v1", "{nope");
    expect(loadPayrollApprovalState(storage, "testnet")).toEqual({
      policies: {},
      runs: [],
    });
  });
});
