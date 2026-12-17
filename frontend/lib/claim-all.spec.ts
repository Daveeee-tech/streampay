import { describe, expect, it, vi } from "vitest";
import {
  applyClaimProgress,
  claimAllStorageKey,
  claimFailureReasonKey,
  createClaimAllPlan,
  isRetryableClaimCode,
  loadClaimAllState,
  runClaimAll,
  saveClaimAllState,
  summarizeClaimAll,
  type ClaimAllState,
} from "./claim-all";
import {
  ClaimAllChunkError,
  type ClaimAllChunkProgress,
  type ClaimAllRunOptions,
  type TxSigner,
  type WithdrawAllResult,
} from "./stellar";

function ids(count: number, start = 0): string[] {
  return Array.from({ length: count }, (_, i) => String(start + i + 1));
}

function planWith(count: number): ClaimAllState {
  const streamIds = ids(count);
  const tokens: Record<string, string> = {};
  for (const id of streamIds) tokens[id] = "XLM";
  return createClaimAllPlan({
    recipient: "GRECIPIENT",
    streamIds,
    tokens,
    estimate: [{ token: "XLM", amount: "70000000" }],
    nextOffset: null,
    now: 1,
  });
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

describe("claim-all plan", () => {
  it("chunks 55 streams into 20 + 20 + 15 transactions", () => {
    const plan = planWith(55);
    expect(plan.chunks.map((chunk) => chunk.streamIds.length)).toEqual([
      20, 20, 15,
    ]);
    expect(plan.chunks.every((chunk) => chunk.phase === "pending")).toBe(true);
    expect(plan.status).toBe("preflight");
  });

  it("chunks 200 streams into 10 transactions and keeps a single stream unchunked", () => {
    expect(planWith(200).chunks).toHaveLength(10);
    const single = planWith(1);
    expect(single.chunks).toHaveLength(1);
    expect(single.chunks[0].streamIds).toEqual(["1"]);
  });
});

describe("claim-all progress and outcomes", () => {
  it("applies pending → signing → submitted → confirmed per chunk", () => {
    let state = planWith(25);
    state = { ...state, status: "running" };
    const base = {
      chunkIndex: 0,
      totalChunks: 2,
      streamIds: state.chunks[0].streamIds,
    };
    state = applyClaimProgress(state, { ...base, phase: "signing" }, 10);
    expect(state.chunks[0].phase).toBe("signing");
    state = applyClaimProgress(
      state,
      { ...base, phase: "submitted", txHash: "tx-1" },
      11
    );
    expect(state.chunks[0].phase).toBe("submitted");
    expect(state.chunks[0].txHash).toBe("tx-1");
    state = applyClaimProgress(
      state,
      {
        ...base,
        phase: "confirmed",
        txHash: "tx-1",
        entries: [
          { streamId: "1", amount: 10_000_000n, code: 0 },
          { streamId: "2", amount: 0n, code: 13 },
        ],
      },
      12
    );
    expect(state.chunks[0].phase).toBe("confirmed");
    expect(state.chunks[0].entries).toEqual([
      { streamId: "1", amount: "10000000", code: 0 },
      { streamId: "2", amount: "0", code: 13 },
    ]);
  });

  it("maps skip codes to human-readable reasons and identifies the retryable subset", () => {
    expect(claimFailureReasonKey(1)).toBe("claimAll.reason.streamNotFound");
    expect(claimFailureReasonKey(5)).toBe("claimAll.reason.streamNotActive");
    expect(claimFailureReasonKey(13)).toBe(
      "claimAll.reason.nothingToWithdraw"
    );
    expect(claimFailureReasonKey(28)).toBe("claimAll.reason.payoutFailed");
    expect(claimFailureReasonKey(999)).toBe("claimAll.reason.unknown");
    expect(isRetryableClaimCode(13)).toBe(false);
    expect(isRetryableClaimCode(28)).toBe(true);

    const plan = planWith(2);
    const state = applyClaimProgress(
      { ...plan, status: "running" },
      {
        chunkIndex: 0,
        totalChunks: 1,
        streamIds: plan.chunks[0].streamIds,
        phase: "confirmed",
        txHash: "tx",
        entries: [
          { streamId: "1", amount: 0n, code: 28 },
          { streamId: "2", amount: 0n, code: 13 },
        ],
      }
    );
    const summary = summarizeClaimAll(state);
    expect(summary.settledCount).toBe(0);
    expect(summary.skippedCount).toBe(2);
    expect(summary.retryableSkipped).toEqual([{ streamId: "1", code: 28 }]);
  });
});

const signer: TxSigner = vi.fn(async () => "signed-xdr");

/** Fake settlement engine honoring completedChunks and emitting progress. */
function fakeWithdraw(
  outcomes: Record<
    number,
    | {
        ok: true;
        entries: { streamId: string; amount: bigint; code: number }[];
      }
    | { ok: false; kind: "rejected" | "rpc"; message: string }
  >,
  calls: number[][]
) {
  return async (
    _recipient: string,
    _signer: TxSigner,
    _pageBounds: { offset: number; limit: number } | undefined,
    options?: ClaimAllRunOptions
  ): Promise<WithdrawAllResult> => {
    const state = (fakeWithdraw as unknown as { lastState?: ClaimAllState })
      .lastState;
    void state;
    const streamIds = options?.streamIds ?? [];
    const chunks: string[][] = [];
    for (let i = 0; i < streamIds.length; i += 20) {
      chunks.push(streamIds.slice(i, i + 20));
    }
    const completed = new Set(options?.completedChunks ?? []);
    for (let index = 0; index < chunks.length; index++) {
      if (completed.has(index)) continue;
      options?.onProgress?.({
        chunkIndex: index,
        totalChunks: chunks.length,
        streamIds: chunks[index],
        phase: "pending",
      });
      calls.push(chunks[index].map(Number));
      const guard = options?.accountGuard?.() ?? "ok";
      if (guard !== "ok") {
        const error = {
          kind: guard as "disconnected" | "accountChanged",
          message: guard,
        };
        options?.onProgress?.({
          chunkIndex: index,
          totalChunks: chunks.length,
          streamIds: chunks[index],
          phase: "failed",
          error,
        });
        throw new ClaimAllChunkError(index, error.kind, error.message);
      }
      options?.onProgress?.({
        chunkIndex: index,
        totalChunks: chunks.length,
        streamIds: chunks[index],
        phase: "signing",
      });
      const outcome = outcomes[index];
      if (!outcome || !outcome.ok) {
        const error = outcome ?? {
          kind: "rpc" as const,
          message: "RPC down",
        };
        options?.onProgress?.({
          chunkIndex: index,
          totalChunks: chunks.length,
          streamIds: chunks[index],
          phase: "failed",
          error: { kind: error.kind, message: error.message },
        });
        throw new ClaimAllChunkError(index, error.kind, error.message);
      }
      options?.onProgress?.({
        chunkIndex: index,
        totalChunks: chunks.length,
        streamIds: chunks[index],
        phase: "confirmed",
        txHash: `tx-${index}`,
        entries: outcome.entries,
      });
    }
    return {
      transfers: [],
      successfulStreamIds: [],
      failedStreams: [],
      nextOffset: null,
    };
  };
}

describe("claim-all failure and resume", () => {
  it("stops at a rejected signature, keeps earlier chunks, and resumes without re-claiming them", async () => {
    const states: ClaimAllState[] = [];
    const firstCalls: number[][] = [];
    const firstWithdraw = fakeWithdraw(
      {
        0: {
          ok: true,
          entries: ids(20).map((id) => ({
            streamId: id,
            amount: 10_000_000n,
            code: 0,
          })),
        },
        1: { ok: false, kind: "rejected", message: "User declined" },
      },
      firstCalls
    );
    const paused = await runClaimAll(planWith(45), {
      signer,
      onState: (state) => states.push(state),
      withdraw: firstWithdraw as never,
    });

    expect(paused.status).toBe("paused");
    expect(paused.chunks[0].phase).toBe("confirmed");
    expect(paused.chunks[1].phase).toBe("failed");
    expect(paused.chunks[1].error?.kind).toBe("rejected");
    expect(paused.chunks[2].phase).toBe("pending");
    expect(firstCalls).toEqual([ids(20).map(Number), ids(20, 20).map(Number)]);

    // The paused state is what gets persisted; a reload restores it.
    const storage = memoryStorage();
    saveClaimAllState(paused, storage);
    expect(storage.getItem(claimAllStorageKey("GRECIPIENT"))).not.toBeNull();
    const loaded = loadClaimAllState("GRECIPIENT", "testnet", storage);
    expect(loaded?.status).toBe("paused");
    expect(loaded?.chunks[0].phase).toBe("confirmed");
    expect(loaded?.chunks[1].phase).toBe("failed");

    const secondCalls: number[][] = [];
    const secondWithdraw = fakeWithdraw(
      {
        1: {
          ok: true,
          entries: ids(20, 20).map((id) => ({
            streamId: id,
            amount: 5_000_000n,
            code: 0,
          })),
        },
        2: {
          ok: true,
          entries: ids(5, 40).map((id) => ({
            streamId: id,
            amount: 0n,
            code: 13,
          })),
        },
      },
      secondCalls
    );
    const done = await runClaimAll(loaded!, {
      signer,
      withdraw: secondWithdraw as never,
    });
    expect(done.status).toBe("completed");
    expect(secondCalls.map((chunk) => chunk.length)).toEqual([20, 5]);
    expect(secondCalls.flat()).not.toContain(1);
    const summary = summarizeClaimAll(done);
    expect(summary.settledCount).toBe(40);
    expect(summary.skippedCount).toBe(5);
    expect(summary.transfers).toEqual([{ token: "XLM", amount: 300_000_000n }]);
  });

  it("turns an interrupted submitted chunk into a retryable failure on reload", () => {
    let state = planWith(25);
    state = applyClaimProgress(
      { ...state, status: "running" },
      {
        chunkIndex: 0,
        totalChunks: 2,
        streamIds: state.chunks[0].streamIds,
        phase: "signing",
      }
    );
    state = applyClaimProgress(state, {
      chunkIndex: 0,
      totalChunks: 2,
      streamIds: state.chunks[0].streamIds,
      phase: "submitted",
      txHash: "tx-in-flight",
    });
    const storage = memoryStorage();
    saveClaimAllState({ ...state, status: "running" }, storage);
    const loaded = loadClaimAllState("GRECIPIENT", "testnet", storage)!;
    expect(loaded.status).toBe("paused");
    expect(loaded.chunks[0].phase).toBe("failed");
    expect(loaded.chunks[0].error?.kind).toBe("interrupted");
    expect(loaded.chunks[0].retryable).toBe(true);
    expect(loaded.chunks[1].phase).toBe("pending");
  });

  it("halts safely without signing when the wallet account changes mid-flow", async () => {
    const calls: number[][] = [];
    const withdraw = fakeWithdraw(
      {
        0: {
          ok: true,
          entries: ids(20).map((id) => ({
            streamId: id,
            amount: 1n,
            code: 0,
          })),
        },
      },
      calls
    );
    let account = "GRECIPIENT";
    const paused = await runClaimAll(planWith(45), {
      signer,
      accountGuard: () => {
        account = "GOTHER";
        return account === "GRECIPIENT" ? "ok" : "accountChanged";
      },
      withdraw: (async (
        recipient: string,
        s: TxSigner,
        pageBounds: { offset: number; limit: number } | undefined,
        options?: ClaimAllRunOptions
      ) => {
        // Guard is checked before the first chunk signs.
        const guard = options?.accountGuard?.() ?? "ok";
        if (guard !== "ok") {
          options?.onProgress?.({
            chunkIndex: 0,
            totalChunks: 3,
            streamIds: ids(20),
            phase: "failed",
            error: { kind: guard, message: "accountChanged" },
          });
          throw new ClaimAllChunkError(0, guard, "accountChanged");
        }
        return withdraw(recipient, s, pageBounds, options);
      }) as never,
    });
    expect(paused.status).toBe("paused");
    expect(paused.haltReason).toBe("accountChanged");
    expect(paused.chunks[0].phase).toBe("failed");
    expect(paused.chunks[0].error?.kind).toBe("accountChanged");
    expect(calls).toEqual([]);
    expect(signer).not.toHaveBeenCalled();
  });

  it("records a failed chunk unambiguously when a non-chunk error happens", async () => {
    const paused = await runClaimAll(planWith(1), {
      signer,
      withdraw: (async () => {
        throw new Error("index RPC unavailable");
      }) as never,
    });
    expect(paused.status).toBe("paused");
    expect(paused.chunks[0].phase).toBe("failed");
    expect(paused.chunks[0].error?.kind).toBe("unknown");
  });
});

describe("claim-all progress events", () => {
  it("emits the lifecycle phases in order through onProgress", async () => {
    const phases: ClaimAllChunkProgress["phase"][] = [];
    const events = fakeWithdraw(
      {
        0: {
          ok: true,
          entries: [{ streamId: "1", amount: 1n, code: 0 }],
        },
      },
      []
    );
    await runClaimAll(planWith(1), {
      signer,
      onState: () => undefined,
      withdraw: ((...args: Parameters<typeof events>) => {
        const [recipient, s, pageBounds, options] = args;
        const wrapped: ClaimAllRunOptions = {
          ...options,
          onProgress: (event) => {
            phases.push(event.phase);
            options?.onProgress?.(event);
          },
        };
        return events(recipient, s, pageBounds, wrapped);
      }) as never,
    });
    expect(phases).toEqual(["pending", "signing", "confirmed"]);
  });
});
