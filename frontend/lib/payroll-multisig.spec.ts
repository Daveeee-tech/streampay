import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import {
  classifySenderMultisig,
  decodePayrollProposal,
  encodePayrollMultisigProposals,
  evaluateMultisigProposal,
  MULTISIG_MAX_CALLS,
  MultisigPayrollReleaseService,
  reconcilePayrollRunWithProposal,
  requiredApprovalsForProposal,
  type MultisigContractAdapter,
  type MultisigContractConfig,
  type PayrollMultisigProposal,
} from "./payroll-multisig";
import type { PayrollRun } from "./payroll-approvals";

const MULTISIG_ADDR =
  "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const STREAM_CONTRACT =
  "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const TOKEN_ADDR =
  "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFCT4";

const MAKER = Keypair.random().publicKey();
const SIGNER_1 = Keypair.random().publicKey();
const SIGNER_2 = Keypair.random().publicKey();
const SIGNER_3 = Keypair.random().publicKey();
const RECIP_A = Keypair.random().publicKey();
const RECIP_B = Keypair.random().publicKey();

function makeRun(overrides?: Partial<PayrollRun>): PayrollRun {
  return {
    id: "run-2026-12",
    maker: MAKER,
    asset: TOKEN_ADDR,
    lineItems: [
      { recipient: RECIP_A, amount: 1_000_0000000n, durationSeconds: 2_592_000n, label: "Alice" },
      { recipient: RECIP_B, amount: 2_500_0000000n, durationSeconds: 2_592_000n, label: "Bob" },
    ],
    createdAt: 1_750_000_000,
    revision: 1,
    cancelable: true,
    ...overrides,
  };
}

function makeInMemoryAdapter(
  initialConfig: MultisigContractConfig,
  initialBalances: Record<string, bigint>
): {
  adapter: MultisigContractAdapter;
  config: MultisigContractConfig;
  balances: Record<string, bigint>;
  proposals: Map<bigint, PayrollMultisigProposal>;
  nextStreamId: { value: bigint };
} {
  let nextProposalId = 1n;
  const proposals = new Map<bigint, PayrollMultisigProposal>();
  const state = {
    config: initialConfig,
    balances: initialBalances,
    proposals,
    nextStreamId: { value: 100n },
  };

  const adapter: MultisigContractAdapter = {
    async getConfig() {
      return state.config;
    },
    async getProposal(_addr, id) {
      return proposals.get(id) ?? null;
    },
    async getBalances() {
      return state.balances;
    },
    async propose({ multisigAddress, proposer, chunk, expiresAt }) {
      const id = nextProposalId++;
      const p: PayrollMultisigProposal = {
        proposalId: id,
        multisigAddress,
        proposer,
        runId: chunk.runId,
        runHash: chunk.runHash,
        chunkIndex: chunk.chunkIndex,
        totalChunks: chunk.totalChunks,
        calls: chunk.calls,
        approvals: [proposer],
        epoch: state.config.epoch,
        expiresAt,
        status: "Pending",
      };
      proposals.set(id, p);
      return p;
    },
    async approve({ proposalId, signer }) {
      const p = proposals.get(proposalId);
      if (!p) throw new Error("not found");
      if (!p.approvals.includes(signer)) {
        p.approvals = [...p.approvals, signer];
      }
      return p;
    },
    async revoke({ proposalId }) {
      const p = proposals.get(proposalId);
      if (!p) throw new Error("not found");
      p.status = "Revoked";
      return p;
    },
    async execute({ proposalId }) {
      const p = proposals.get(proposalId);
      if (!p) throw new Error("not found");
      p.status = "Executed";
      const createdStreamIds = p.calls.map(() => state.nextStreamId.value++);
      return { proposal: p, createdStreamIds };
    },
  };

  return { adapter, ...state };
}

describe("Multi-sig payroll release (#787)", () => {
  it("runs end-to-end: run -> proposal -> K approvals -> execute -> streams created", async () => {
    const run = makeRun();
    const { adapter } = makeInMemoryAdapter(
      {
        address: MULTISIG_ADDR,
        signers: [SIGNER_1, SIGNER_2, SIGNER_3],
        threshold: 2,
        epoch: 1,
        policies: [],
      },
      { [TOKEN_ADDR]: 5_000_0000000n }
    );

    const service = new MultisigPayrollReleaseService(
      adapter,
      STREAM_CONTRACT,
      () => 1_750_000_100
    );

    const { plan, proposals } = await service.createProposals({
      multisigAddress: MULTISIG_ADDR,
      proposer: SIGNER_1,
      run,
    });
    expect(proposals.length).toBe(1);
    expect(plan.totalsByAsset[TOKEN_ADDR]).toBe(3_500_0000000n);

    const proposal = proposals[0]!;
    const decoded = decodePayrollProposal(proposal, run);
    expect(decoded.runHashMatches).toBe(true);
    expect(decoded.signingBlocked).toBe(false);
    expect(decoded.totalsByAsset[TOKEN_ADDR]).toBe(3_500_0000000n);
    expect(decoded.recipients).toEqual([RECIP_A, RECIP_B]);

    // Second signer approves -> reaches 2-of-3 threshold
    await service.approveProposal({
      multisigAddress: MULTISIG_ADDR,
      proposalId: proposal.proposalId,
      signer: SIGNER_2,
      currentRun: run,
      runApproved: true,
    });

    const exec = await service.executeProposal({
      multisigAddress: MULTISIG_ADDR,
      proposalId: proposal.proposalId,
      currentRun: run,
      runApproved: true,
    });
    expect(exec.executed).toBe(true);
    expect(exec.createdStreamIds).toEqual([100n, 101n]);
    expect(exec.reconciliation.status).toBe("executed");
  });

  it("blocks signing and execution when run is edited after proposal (stale run hash)", async () => {
    const run = makeRun();
    const { adapter } = makeInMemoryAdapter(
      {
        address: MULTISIG_ADDR,
        signers: [SIGNER_1, SIGNER_2],
        threshold: 2,
        epoch: 1,
        policies: [],
      },
      { [TOKEN_ADDR]: 5_000_0000000n }
    );
    const service = new MultisigPayrollReleaseService(
      adapter,
      STREAM_CONTRACT,
      () => 1_750_000_100
    );
    const { proposals } = await service.createProposals({
      multisigAddress: MULTISIG_ADDR,
      proposer: SIGNER_1,
      run,
    });
    const proposal = proposals[0]!;

    // Edit payroll run after proposal creation
    const editedRun = makeRun({
      revision: 2,
      lineItems: [
        { recipient: RECIP_A, amount: 1_500_0000000n, durationSeconds: 2_592_000n, label: "Alice" },
        { recipient: RECIP_B, amount: 2_500_0000000n, durationSeconds: 2_592_000n, label: "Bob" },
      ],
    });

    const decoded = decodePayrollProposal(proposal, editedRun);
    expect(decoded.runHashMatches).toBe(false);
    expect(decoded.signingBlocked).toBe(true);

    await expect(
      service.approveProposal({
        multisigAddress: MULTISIG_ADDR,
        proposalId: proposal.proposalId,
        signer: SIGNER_2,
        currentRun: editedRun,
        runApproved: true,
      })
    ).rejects.toThrow(/hash mismatches/i);

    const exec = await service.executeProposal({
      multisigAddress: MULTISIG_ADDR,
      proposalId: proposal.proposalId,
      currentRun: editedRun,
      runApproved: true,
    });
    expect(exec.executed).toBe(false);
    expect(exec.reconciliation.status).toBe("action-required");
  });

  it("respects per-function threshold policies, signer-set rotation, maker-checker, and insufficient balance", () => {
    const run = makeRun();
    const plan = encodePayrollMultisigProposals(run, STREAM_CONTRACT);
    const config: MultisigContractConfig = {
      address: MULTISIG_ADDR,
      signers: [MAKER, SIGNER_1, SIGNER_2, SIGNER_3],
      threshold: 2,
      epoch: 1,
      policies: [
        { contract: STREAM_CONTRACT, func: "create_stream", threshold: 3 },
      ],
    };

    const required = requiredApprovalsForProposal(config, plan.chunks[0]!.calls);
    expect(required).toBe(3);

    const proposal: PayrollMultisigProposal = {
      proposalId: 1n,
      multisigAddress: MULTISIG_ADDR,
      proposer: SIGNER_1,
      runId: run.id,
      runHash: plan.runHash,
      chunkIndex: 0,
      totalChunks: 1,
      calls: plan.chunks[0]!.calls,
      approvals: [SIGNER_1, SIGNER_2, SIGNER_3],
      epoch: 1,
      expiresAt: 1_750_100_000,
      status: "Pending",
    };

    // Maker-checker policy blocks maker self-approval by default
    const evalMaker = evaluateMultisigProposal({
      proposal: { ...proposal, approvals: [SIGNER_1] },
      config,
      currentRun: run,
      runApproved: true,
      nowSeconds: 1_750_000_100,
    });
    expect(evalMaker.canApprove(MAKER).allowed).toBe(false);
    expect(evalMaker.canApprove(MAKER).reason).toContain("Maker-checker");

    // Insufficient multisig balance blocks execution cleanly
    const evalLowBal = evaluateMultisigProposal({
      proposal,
      config,
      currentRun: run,
      runApproved: true,
      nowSeconds: 1_750_000_100,
      multisigBalances: { [TOKEN_ADDR]: 100n },
    });
    expect(evalLowBal.canExecute).toBe(false);
    expect(evalLowBal.blockReasons.join(" ")).toContain("Insufficient multisig balance");

    // Signer set rotation (epoch bump) invalidates prior approvals
    const rotated = evaluateMultisigProposal({
      proposal,
      config: { ...config, epoch: 2 },
      currentRun: run,
      runApproved: true,
      nowSeconds: 1_750_000_100,
    });
    expect(rotated.isStaleEpoch).toBe(true);
    expect(rotated.validApprovals).toEqual([]);
    expect(rotated.canExecute).toBe(false);
  });

  it("chunks large payroll runs exceeding MAX_CALLS and reconciles third-party execution", () => {
    const manyItems = Array.from({ length: MULTISIG_MAX_CALLS + 3 }, () => ({
      recipient: Keypair.random().publicKey(),
      amount: 100_0000000n,
      durationSeconds: 86_400n,
    }));
    const largeRun = makeRun({ lineItems: manyItems });
    const plan = encodePayrollMultisigProposals(largeRun, STREAM_CONTRACT);
    expect(plan.exceedsSingleProposalLimit).toBe(true);
    expect(plan.chunks.length).toBe(2);
    expect(plan.chunks[0]!.calls.length).toBe(MULTISIG_MAX_CALLS);
    expect(plan.chunks[1]!.calls.length).toBe(3);
    expect(plan.limitsMessage).toContain(`${MULTISIG_MAX_CALLS}-call`);

    // Third-party execution reconciliation
    const executedProposal: PayrollMultisigProposal = {
      proposalId: 7n,
      multisigAddress: MULTISIG_ADDR,
      proposer: SIGNER_1,
      runId: largeRun.id,
      runHash: plan.runHash,
      chunkIndex: 0,
      totalChunks: 2,
      calls: plan.chunks[0]!.calls,
      approvals: [SIGNER_1, SIGNER_2],
      epoch: 1,
      expiresAt: 1_750_100_000,
      status: "Executed",
    };
    const evalExec = evaluateMultisigProposal({
      proposal: executedProposal,
      config: {
        address: MULTISIG_ADDR,
        signers: [SIGNER_1, SIGNER_2],
        threshold: 2,
        epoch: 1,
        policies: [],
      },
      currentRun: largeRun,
      runApproved: true,
      nowSeconds: 1_750_000_100,
    });
    const reconciled = reconcilePayrollRunWithProposal({
      localRunExecuted: false,
      proposal: executedProposal,
      evaluation: evalExec,
    });
    expect(reconciled.status).toBe("executed");
    expect(reconciled.executedByThirdParty).toBe(true);
  });

  it("classifies contract multisig vs classic Stellar G... multisig with trade-offs", () => {
    const contractCls = classifySenderMultisig(MULTISIG_ADDR);
    expect(contractCls.kind).toBe("contract-multisig");
    expect(contractCls.supportsOnChainProposals).toBe(true);
    expect(contractCls.supportsPerFunctionPolicies).toBe(true);

    const classicCls = classifySenderMultisig(SIGNER_1, {
      classicSignerCount: 3,
      classicMedThreshold: 2,
    });
    expect(classicCls.kind).toBe("classic-multisig");
    expect(classicCls.supportsOnChainProposals).toBe(false);
    expect(classicCls.explanation).toContain("docs/MULTISIG.md");
  });
});

