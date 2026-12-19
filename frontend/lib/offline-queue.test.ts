import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  validatePreconditions,
  enqueueClaimAllJob,
  loadClaimAllJobs,
  resumeClaimAllJob,
  CLAIM_ALL_MAX_CHUNK_SIZE,
} from "./offline-queue.ts";
import type { PendingTransaction } from "./offline-queue.ts";

// Minimal localStorage shim for Node test runner
const memoryStorage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (k: string) => memoryStorage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memoryStorage.set(k, v);
    },
    removeItem: (k: string) => {
      memoryStorage.delete(k);
    },
    clear: () => {
      memoryStorage.clear();
    },
  },
  configurable: true,
});

describe("Offline Pending Transaction Prechecks", () => {
  const baseTx: PendingTransaction = {
    id: "tx-1",
    scope: "testnet:GB12345",
    action: "withdraw",
    sourceAccount: "GB12345",
    sequenceNumber: "1001",
    signedXdr: "AAAA...",
    minLedger: 500,
    maxLedger: 600,
    minTime: 1700000000,
    maxTime: 1700003600,
    createdAt: 1700000000,
    status: "queued",
  };

  it("accepts valid transaction when preconditions match", () => {
    const result = validatePreconditions(baseTx, "1000", 550, 1700001000);
    assert.equal(result.valid, true);
    assert.equal(result.reason, undefined);
  });

  it("refuses sequence drift when account sequence has moved past tx sequence", () => {
    // Current sequence is 1001, matching or exceeding tx sequence 1001
    const result = validatePreconditions(baseTx, "1001", 550, 1700001000);
    assert.equal(result.valid, false);
    assert.equal(result.reason, "sequence_drift");
    assert.match(result.message || "", /drifted past/);
  });

  it("refuses sequence non-adjacency when a gap exists", () => {
    // Current sequence is 999, so expected next is 1000, but tx is 1001
    const result = validatePreconditions(baseTx, "999", 550, 1700001000);
    assert.equal(result.valid, false);
    assert.equal(result.reason, "precondition_failed");
    assert.match(result.message || "", /not the immediate successor/);
  });

  it("refuses transaction with expired max ledger bound", () => {
    const result = validatePreconditions(baseTx, "1000", 601, 1700001000);
    assert.equal(result.valid, false);
    assert.equal(result.reason, "expired_bounds");
    assert.match(result.message || "", /max ledger bound/);
  });

  it("refuses transaction with expired max timebound", () => {
    const result = validatePreconditions(baseTx, "1000", 550, 1700003601);
    assert.equal(result.valid, false);
    assert.equal(result.reason, "expired_bounds");
    assert.match(result.message || "", /timebound expired/);
  });

  it("refuses transaction before min ledger bound is reached", () => {
    const result = validatePreconditions(baseTx, "1000", 499, 1700001000);
    assert.equal(result.valid, false);
    assert.equal(result.reason, "precondition_failed");
    assert.match(result.message || "", /has not yet been reached/);
  });
});

describe("Offline Chunked Claim-All Queue (Issue #844)", () => {
  const scopeA = "testnet:GRECIPIENT_A";
  const scopeB = "testnet:GRECIPIENT_B";

  beforeEach(() => {
    memoryStorage.clear();
  });

  it("chunks >20 streams into <=20/chunk, survives mid-queue disconnect & reload, and resumes idempotently", async () => {
    const streamIds = Array.from({ length: 25 }, (_, i) => `s_${i + 1}`);
    const job = enqueueClaimAllJob(scopeA, {
      network: "testnet",
      recipient: "GRECIPIENT_A",
      streamIds,
      preSignedChunks: [
        { sequenceNumber: "101", signedXdr: "XDR_CHUNK_0", maxLedger: 600, maxTime: 1700003600 },
        { sequenceNumber: "102", signedXdr: "XDR_CHUNK_1", maxLedger: 600, maxTime: 1700003600 },
      ],
    });

    assert.equal(job.chunks.length, 2);
    assert.equal(job.chunks[0].streamIds.length, CLAIM_ALL_MAX_CHUNK_SIZE);
    assert.equal(job.chunks[1].streamIds.length, 5);

    const submittedChunks: number[] = [];
    let shouldDropNetwork = true;

    // First reconnect: chunk 0 confirms, chunk 1 hits connectivity drop
    const partial = await resumeClaimAllJob(scopeA, job.id, {
      currentNetwork: "testnet",
      currentAccountSeq: "100",
      currentLedger: 550,
      currentTimeSeconds: 1700001000,
      fetchUnsettledStreamIds: async () => streamIds,
      submitChunk: async (chunk) => {
        if (chunk.chunkIndex === 1 && shouldDropNetwork) {
          throw new Error("Network offline");
        }
        submittedChunks.push(chunk.chunkIndex);
        return {
          success: true,
          txHash: `hash_${chunk.chunkIndex}`,
          outcomes: chunk.streamIds.map((id) => ({
            streamId: id,
            status: "claimed" as const,
            asset: "USDC",
            amount: "100",
          })),
        };
      },
    });

    assert.equal(partial.status, "partial");
    assert.equal(partial.chunks[0].status, "confirmed");
    assert.equal(partial.chunks[1].status, "queued");
    assert.equal(partial.assetTotals.USDC, "2000");

    // Simulate reload + SW update: load persisted job from storage
    const reloaded = loadClaimAllJobs(scopeA);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].id, job.id);

    // Second reconnect: stream s_21 was already settled out-of-band -> excluded without double-claim or failure
    shouldDropNetwork = false;
    const completed = await resumeClaimAllJob(scopeA, job.id, {
      currentNetwork: "testnet",
      currentAccountSeq: "101",
      currentLedger: 560,
      currentTimeSeconds: 1700001200,
      fetchUnsettledStreamIds: async () => ["s_22", "s_23", "s_24", "s_25"],
      signChunk: async (chunk, nextSeq) => ({
        signedXdr: `RESIGNED_XDR_${chunk.chunkIndex}`,
        sequenceNumber: nextSeq,
        maxLedger: 700,
        maxTime: 1700004000,
      }),
      submitChunk: async (chunk) => {
        submittedChunks.push(chunk.chunkIndex);
        assert.deepEqual(chunk.streamIds, ["s_22", "s_23", "s_24", "s_25"]);
        return {
          success: true,
          txHash: "hash_1_resumed",
          outcomes: chunk.streamIds.map((id) => ({
            streamId: id,
            status: "claimed" as const,
            asset: "USDC",
            amount: "100",
          })),
        };
      },
    });

    assert.equal(completed.status, "completed");
    assert.deepEqual(submittedChunks, [0, 1]);
    assert.equal(completed.assetTotals.USDC, "2400");
    assert.ok(completed.settledStreamIds.includes("s_21"));
    assert.equal(completed.chunks.every((c) => c.status === "confirmed"), true);
  });

  it("rejects expired bounds and sequence drift with existing reason taxonomy and re-sign flag", async () => {
    const job = enqueueClaimAllJob(scopeA, {
      network: "testnet",
      recipient: "GRECIPIENT_A",
      streamIds: ["s_1", "s_2"],
      preSignedChunks: [
        { sequenceNumber: "50", signedXdr: "STALE_XDR", maxLedger: 100, maxTime: 1700000100 },
      ],
    });

    let submitCalled = false;
    const drifted = await resumeClaimAllJob(scopeA, job.id, {
      currentNetwork: "testnet",
      currentAccountSeq: "55",
      currentLedger: 150,
      currentTimeSeconds: 1700000500,
      fetchUnsettledStreamIds: async () => ["s_1", "s_2"],
      submitChunk: async () => {
        submitCalled = true;
        return { success: true };
      },
    });

    assert.equal(submitCalled, false);
    assert.equal(drifted.status, "needs_resign");
    assert.equal(drifted.chunks[0].status, "rejected");
    assert.equal(drifted.chunks[0].rejectionReason, "sequence_drift");
    assert.equal(drifted.chunks[0].requiresSignature, true);
  });

  it("merges concurrent claim jobs for the same recipient and isolates across account scopes", () => {
    const first = enqueueClaimAllJob(scopeA, {
      network: "testnet",
      recipient: "GRECIPIENT_A",
      streamIds: ["s_1", "s_2"],
    });
    const merged = enqueueClaimAllJob(scopeA, {
      network: "testnet",
      recipient: "GRECIPIENT_A",
      streamIds: ["s_2", "s_3"],
    });

    assert.equal(merged.id, first.id);
    assert.equal(loadClaimAllJobs(scopeA).length, 1);
    assert.equal(loadClaimAllJobs(scopeB).length, 0);
  });

  it("respects newStreamPolicy='exclude' when a new stream arrives while queued", async () => {
    const job = enqueueClaimAllJob(scopeA, {
      network: "testnet",
      recipient: "GRECIPIENT_A",
      streamIds: ["s_1"],
      newStreamPolicy: "exclude",
      preSignedChunks: [{ sequenceNumber: "11", signedXdr: "XDR_1", maxLedger: 600 }],
    });

    const resumed = await resumeClaimAllJob(scopeA, job.id, {
      currentNetwork: "testnet",
      currentAccountSeq: "10",
      currentLedger: 500,
      currentTimeSeconds: 1700000100,
      fetchUnsettledStreamIds: async () => ["s_1", "s_brand_new"],
      submitChunk: async (chunk) => ({
        success: true,
        txHash: "h1",
        outcomes: chunk.streamIds.map((streamId) => ({ streamId, status: "claimed" as const })),
      }),
    });

    assert.equal(resumed.status, "completed");
    assert.equal(resumed.chunks.length, 1);
    assert.deepEqual(resumed.settledStreamIds, ["s_1"]);
  });
});
