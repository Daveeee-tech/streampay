import { describe, expect, it, vi } from "vitest";
import {
  chunkStreamIds,
  claimAllStorageKey,
  claimFailureKindParam,
  claimFailureReasonKey,
  classifyChunkFailure,
  clearClaimAllRun,
  completeChunk,
  computeClaimAllProgress,
  createClaimAllRun,
  dedupeStreamIds,
  estimatedClaimTotal,
  executeClaimAllRun,
  failChunk,
  firstResumableChunkIndex,
  isMultiTransactionRun,
  isRetryableClaimFailure,
  loadClaimAllRun,
  normalizeRestoredRun,
  saveClaimAllRun,
  setChunkStatus,
  type ClaimAllRun,
  type ClaimAllStorage,
  type ExecuteClaimAllOptions,
} from "./claim-all.ts";

const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER_ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEGWF";
const TOKEN_A = "CAAP5FRQLPBOHD3CH7XMD4JY4WAX5PP3HNRWZP6Y3LZJZ4RQAB4D";
const TOKEN_B = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function memoryStorage(): ClaimAllStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

function makeRun(count: number, now = 1_700_000_000): ClaimAllRun {
  const ids = Array.from({ length: count }, (_, i) => String(i + 1));
  const tokens: Record<string, string> = {};
  for (const id of ids) {
    tokens[id] = Number(id) <= Math.ceil(count / 2) ? TOKEN_A : TOKEN_B;
  }
  return createClaimAllRun({
    address: ADDRESS,
    network: "testnet",
    streamIds: ids,
    nextOffset: null,
    tokens,
    assets: [
      { token: TOKEN_A, code: "USDC", decimals: 6 },
      { token: TOKEN_B, code: "XLM", decimals: 7 },
    ],
    estimates: [{ token: TOKEN_A, amount: "1000000" }],
    now,
  });
}

function settleAll(amountFor: (id: string) => bigint = () => 1_000_000n) {
  return vi.fn<ExecuteClaimAllOptions["settleChunk"]>(
    async ({ streamIds, onStage }) => {
      onStage?.("signing");
      onStage?.("submitted", `tx-${streamIds[0]}`);
      return {
        txHash: `tx-${streamIds[0]}`,
        entries: streamIds.map((id) => ({
          streamId: id,
          amount: amountFor(id),
          code: 0,
        })),
      };
    }
  );
}

describe("claim-all chunk planning", () => {
  it("chunks 200 streams into 10 transactions of 20", () => {
    const ids = Array.from({ length: 200 }, (_, i) => String(i + 1));
    const chunks = chunkStreamIds(ids);
    expect(chunks).toHaveLength(10);
    expect(chunks.every((chunk) => chunk.length <= 20)).toBe(true);
    expect(chunks.flat()).toEqual(ids);
  });

  it("handles >50 streams (beyond one recipient_streams page)", () => {
    const ids = Array.from({ length: 55 }, (_, i) => String(i + 1));
    const chunks = chunkStreamIds(ids);
    expect(chunks.map((chunk) => chunk.length)).toEqual([20, 20, 15]);
  });

  it("does not duplicate ids when the recipient index grows between pages", () => {
    const paged = ["1", "2", "3", "1", "2", "4", "5"];
    expect(dedupeStreamIds(paged)).toEqual(["1", "2", "3", "4", "5"]);
    const run = makeRun(20);
    expect(run.chunks).toHaveLength(1);
    expect(isMultiTransactionRun(run)).toBe(false);
    expect(isMultiTransactionRun(makeRun(21))).toBe(true);
  });

  it("creates a ready run and marks an empty run completed", () => {
    const run = makeRun(45);
    expect(run.status).toBe("ready");
    expect(run.chunks.map((chunk) => chunk.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    expect(firstResumableChunkIndex(run)).toBe(0);

    const empty = createClaimAllRun({
      address: ADDRESS,
      network: "testnet",
      streamIds: [],
      nextOffset: null,
      tokens: {},
      assets: [],
      estimates: [],
    });
    expect(empty.status).toBe("completed");
    expect(empty.chunks).toEqual([]);
    expect(estimatedClaimTotal(empty)).toBe(0n);
  });

  it("sums estimated claimable amounts with bigint precision", () => {
    const run = makeRun(5);
    run.estimates = [
      { token: TOKEN_A, amount: "9007199254740993" },
      { token: TOKEN_B, amount: "7" },
    ];
    expect(estimatedClaimTotal(run)).toBe(9_007_199_254_741_000n);
  });
});

describe("claim-all progress and outcomes", () => {
  it("aggregates settled/skipped counts, per-stream reasons and retryable flags", () => {
    let run = makeRun(4);
    run = completeChunk(run, 0, "tx-1", [
      { streamId: "1", amount: 1_500_000n, code: 0 },
      { streamId: "2", amount: 0n, code: 13 },
      { streamId: "3", amount: 0n, code: 5 },
      { streamId: "4", amount: 500_000n, code: 0 },
    ]);
    const progress = computeClaimAllProgress(run);
    expect(progress.confirmedChunks).toBe(1);
    expect(progress.settledCount).toBe(2);
    expect(progress.skippedCount).toBe(2);
    expect(progress.failedStreams).toHaveLength(2);
    expect(progress.failedStreams.find((f) => f.streamId === "2")).toEqual({
      streamId: "2",
      code: 13,
      retryable: true,
    });
    expect(progress.failedStreams.find((f) => f.streamId === "3")).toEqual({
      streamId: "3",
      code: 5,
      retryable: false,
    });
    expect(progress.retryableFailedStreams.map((f) => f.streamId)).toEqual(["2"]);
    expect(progress.nonRetryableFailedStreams.map((f) => f.streamId)).toEqual(["3"]);
    expect(progress.totals).toEqual([
      { token: TOKEN_A, amount: 1_500_000n },
      { token: TOKEN_B, amount: 500_000n },
    ]);
    expect(progress.settledStreamIds).toEqual(["1", "4"]);
  });

  it("maps stream error codes to localized reason keys and retryability", () => {
    expect(claimFailureReasonKey(1)).toBe("claimAll.reason.streamNotFound");
    expect(claimFailureReasonKey(5)).toBe("claimAll.reason.streamNotActive");
    expect(claimFailureReasonKey(11)).toBe("claimAll.reason.mathOverflow");
    expect(claimFailureReasonKey(12)).toBe("claimAll.reason.notAuthorized");
    expect(claimFailureReasonKey(13)).toBe("claimAll.reason.nothingToWithdraw");
    expect(claimFailureReasonKey(99)).toBeNull();
    expect(isRetryableClaimFailure(13)).toBe(true);
    expect(isRetryableClaimFailure(5)).toBe(false);
  });

  it("completes with all streams skipped instead of failing the chunk", async () => {
    const run = makeRun(21);
    const settle = vi.fn<ExecuteClaimAllOptions["settleChunk"]>(
      async ({ streamIds }) => ({
        txHash: "tx-skip",
        entries: streamIds.map((id, index) => ({
          streamId: id,
          amount: 0n,
          code: index === 0 ? 5 : 13,
        })),
      })
    );
    const final = await executeClaimAllRun(run, {
      signer: async () => "signed",
      settleChunk: settle,
      getConnectedAddress: () => ADDRESS,
    });
    expect(final.status).toBe("completed");
    expect(final.chunks.every((chunk) => chunk.status === "confirmed")).toBe(true);
    const progress = computeClaimAllProgress(final);
    expect(progress.settledCount).toBe(0);
    expect(progress.skippedCount).toBe(21);
    expect(progress.totals).toEqual([]);
    expect(firstResumableChunkIndex(final)).toBe(-1);
  });

  it("does not call the chunk tx a failure when resume sees an already-settled stream code", async () => {
    let run = makeRun(21);
    run = completeChunk(run, 0, "tx-1", run.chunks[0].streamIds.map((id) => ({
      streamId: id,
      amount: 1_000_000n,
      code: 0,
    })));
    run = failChunk(run, 1, "interrupted", "reloaded");
    const settle = settleAll();
    const final = await executeClaimAllRun(
      { ...run, status: "paused" },
      {
        signer: async () => "signed",
        settleChunk: settle,
        getConnectedAddress: () => ADDRESS,
      }
    );
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls[0][0].streamIds).toEqual(["21"]);
    expect(final.status).toBe("completed");
    expect(computeClaimAllProgress(final).settledCount).toBe(21);
  });
});

describe("claim-all execution, failure and resume", () => {
  it("reports pending -> signing -> submitted -> confirmed progress per chunk", async () => {
    const run = makeRun(25);
    const statuses: string[] = [];
    const updates: ClaimAllRun[] = [];
    const settle = vi.fn<ExecuteClaimAllOptions["settleChunk"]>(
      async ({ streamIds, onStage }) => {
        onStage?.("signing");
        onStage?.("submitted", `tx-${streamIds[0]}`);
        return {
          txHash: `tx-${streamIds[0]}`,
          entries: streamIds.map((id) => ({
            streamId: id,
            amount: 1_000_000n,
            code: 0,
          })),
        };
      }
    );
    const final = await executeClaimAllRun(run, {
      signer: async () => "signed",
      settleChunk: settle,
      getConnectedAddress: () => ADDRESS,
      onUpdate: (updated) => {
        updates.push(updated);
        const chunkZero = updated.chunks[0];
        statuses.push(chunkZero.status);
      },
    });
    expect(settle).toHaveBeenCalledTimes(2);
    expect(final.status).toBe("completed");
    expect(final.chunks.map((chunk) => chunk.status)).toEqual([
      "confirmed",
      "confirmed",
    ]);
    expect(statuses).toContain("signing");
    expect(statuses).toContain("submitted");
    expect(statuses).toContain("confirmed");
  });

  it("pauses on a rejected signature and resumes without resubmitting completed chunks", async () => {
    const run = makeRun(45);
    const calls: string[][] = [];
    let failed = false;
    const settle = vi.fn<ExecuteClaimAllOptions["settleChunk"]>(
      async ({ streamIds, onStage }) => {
        calls.push(streamIds);
        if (!failed && streamIds[0] === "21") {
          failed = true;
          throw new Error("User rejected the request.");
        }
        onStage?.("submitted", `tx-${streamIds[0]}`);
        return {
          txHash: `tx-${streamIds[0]}`,
          entries: streamIds.map((id) => ({
            streamId: id,
            amount: 1_000_000n,
            code: 0,
          })),
        };
      }
    );
    const updates: ClaimAllRun[] = [];
    const paused = await executeClaimAllRun(run, {
      signer: async () => "signed",
      settleChunk: settle,
      getConnectedAddress: () => ADDRESS,
      onUpdate: (updated) => updates.push(updated),
    });

    expect(paused.status).toBe("paused");
    expect(paused.chunks[0].status).toBe("confirmed");
    expect(paused.chunks[1].status).toBe("failed");
    expect(paused.chunks[1].failureKind).toBe("signature-rejected");
    expect(paused.chunks[2].status).toBe("pending");
    expect(firstResumableChunkIndex(paused)).toBe(1);
    expect(updates.at(-1)?.status).toBe("paused");

    const resumed = await executeClaimAllRun(paused, {
      signer: async () => "signed",
      settleChunk: settle,
      getConnectedAddress: () => ADDRESS,
    });
    expect(resumed.status).toBe("completed");
    // Chunk 0 was never resubmitted; only chunks 1 and 2 ran.
    expect(calls.map((ids) => ids[0])).toEqual(["1", "21", "21", "41"]);
    const progress = computeClaimAllProgress(resumed);
    expect(progress.settledCount).toBe(45);
    expect(progress.totals).toEqual([
      { token: TOKEN_A, amount: 23_000_000n },
      { token: TOKEN_B, amount: 22_000_000n },
    ]);
  });

  it("classifies an RPC failure as retryable at the chunk level", async () => {
    const run = makeRun(25);
    const settle = vi.fn<ExecuteClaimAllOptions["settleChunk"]>(
      async () => {
        throw new Error("Simulation failed: RPC timeout");
      }
    );
    const paused = await executeClaimAllRun(run, {
      signer: async () => "signed",
      settleChunk: settle,
      getConnectedAddress: () => ADDRESS,
    });
    expect(paused.status).toBe("paused");
    expect(paused.chunks[0].status).toBe("failed");
    expect(paused.chunks[0].failureKind).toBe("rpc");
    expect(paused.chunks[1].status).toBe("pending");
  });

  it("halts before the next chunk when the wallet account switches", async () => {
    const run = makeRun(25);
    let connected = ADDRESS;
    const settle = vi.fn<ExecuteClaimAllOptions["settleChunk"]>(
      async ({ streamIds }) => {
        connected = OTHER_ADDRESS;
        return {
          txHash: "tx-1",
          entries: streamIds.map((id) => ({
            streamId: id,
            amount: 1_000_000n,
            code: 0,
          })),
        };
      }
    );
    const paused = await executeClaimAllRun(run, {
      signer: async () => "signed",
      settleChunk: settle,
      getConnectedAddress: () => connected,
    });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(paused.status).toBe("paused");
    expect(paused.chunks[0].status).toBe("confirmed");
    expect(paused.chunks[1].status).toBe("failed");
    expect(paused.chunks[1].failureKind).toBe("wallet-changed");
  });

  it("does not submit when the account switches during the signature prompt", async () => {
    const run = makeRun(25);
    let connected: string | null = ADDRESS;
    const settle = vi.fn<ExecuteClaimAllOptions["settleChunk"]>(
      async ({ streamIds, signer }) => {
        await signer("xdr", "testnet");
        return {
          txHash: "tx-1",
          entries: streamIds.map((id) => ({
            streamId: id,
            amount: 1_000_000n,
            code: 0,
          })),
        };
      }
    );
    const paused = await executeClaimAllRun(run, {
      signer: async () => {
        connected = OTHER_ADDRESS;
        return "signed";
      },
      settleChunk: settle,
      getConnectedAddress: () => connected,
    });
    expect(paused.status).toBe("paused");
    expect(paused.chunks[0].status).toBe("failed");
    expect(paused.chunks[0].failureKind).toBe("wallet-changed");
  });

  it("halts immediately when the wallet disconnects", async () => {
    const run = makeRun(25);
    const settle = settleAll();
    const paused = await executeClaimAllRun(run, {
      signer: async () => "signed",
      settleChunk: settle,
      getConnectedAddress: () => null,
    });
    expect(settle).not.toHaveBeenCalled();
    expect(paused.status).toBe("paused");
    expect(paused.chunks[0].failureKind).toBe("wallet-disconnected");
    expect(classifyChunkFailure(new Error("User declined access"))).toBe(
      "signature-rejected"
    );
    expect(claimFailureKindParam("signature-rejected")).toBe("signatureRejected");
  });
});

describe("claim-all persistence and reload resume", () => {
  it("saves a mid-flow run and restores it as paused without losing completed chunks", () => {
    const storage = memoryStorage();
    let run = makeRun(45, 111);
    run = completeChunk(run, 0, "tx-1", run.chunks[0].streamIds.map((id) => ({
      streamId: id,
      amount: 1_000_000n,
      code: 0,
    })));
    run = setChunkStatus(run, 1, "submitted", { txHash: "tx-2" });
    run = { ...run, status: "running" };
    saveClaimAllRun(run, storage);

    const restored = loadClaimAllRun("testnet", ADDRESS, storage);
    expect(restored).not.toBeNull();
    expect(restored?.status).toBe("paused");
    expect(restored?.chunks[0].status).toBe("confirmed");
    expect(restored?.chunks[0].entries).toHaveLength(20);
    expect(restored?.chunks[1].status).toBe("failed");
    expect(restored?.chunks[1].failureKind).toBe("interrupted");
    expect(restored?.chunks[1].txHash).toBe("tx-2");
    expect(restored?.chunks[2].status).toBe("pending");
    expect(firstResumableChunkIndex(restored!)).toBe(1);
  });

  it("scopes persisted runs by network and address and ignores corrupt data", () => {
    const storage = memoryStorage();
    const run = makeRun(25);
    saveClaimAllRun(run, storage);
    expect(loadClaimAllRun("testnet", OTHER_ADDRESS, storage)).toBeNull();
    expect(loadClaimAllRun("public", ADDRESS, storage)).toBeNull();
    expect(loadClaimAllRun("testnet", ADDRESS, storage)?.address).toBe(ADDRESS);

    storage.data.set(claimAllStorageKey("testnet", ADDRESS), "{not-json");
    expect(loadClaimAllRun("testnet", ADDRESS, storage)).toBeNull();
    storage.data.set(
      claimAllStorageKey("testnet", ADDRESS),
      JSON.stringify({ ...run, version: 99 })
    );
    expect(loadClaimAllRun("testnet", ADDRESS, storage)).toBeNull();

    clearClaimAllRun("testnet", ADDRESS, storage);
    expect(storage.data.size).toBe(0);
    expect(normalizeRestoredRun({ version: 1 })).toBeNull();
  });

  it("restores all-confirmed runs as completed and does not resubmit on execute", async () => {
    const run = makeRun(21);
    const confirmed = completeChunk(run, 0, "tx-1", run.chunks[0].streamIds.map((id) => ({
      streamId: id,
      amount: 1_000_000n,
      code: 0,
    })));
    const done = completeChunk(confirmed, 1, "tx-2", confirmed.chunks[1].streamIds.map((id) => ({
      streamId: id,
      amount: 1_000_000n,
      code: 0,
    })));
    const restored = normalizeRestoredRun(JSON.parse(JSON.stringify({ ...done, status: "running" })));
    expect(restored?.status).toBe("completed");
    const settle = settleAll();
    const final = await executeClaimAllRun(restored!, {
      signer: async () => "signed",
      settleChunk: settle,
      getConnectedAddress: () => ADDRESS,
    });
    expect(settle).not.toHaveBeenCalled();
    expect(final.status).toBe("completed");
  });
});
