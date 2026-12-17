"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WithdrawEntry } from "@streampay/sdk";
import { useStreamPay } from "./provider.js";

/** Contract cap for one `withdraw_many` call (`MAX_WITHDRAW_BATCH`). */
export const CLAIM_ALL_MAX_CHUNK_SIZE = 20;
const DEFAULT_PAGE_SIZE = 50;

export type ClaimAllStatus =
  | "idle"
  | "planning"
  | "claiming"
  | "done"
  | "partial"
  | "error"
  | "cancelled";

export type ClaimChunkStatus = "pending" | "claiming" | "done" | "failed" | "unknown";

export interface ClaimChunk {
  index: number;
  streamIds: readonly bigint[];
  status: ClaimChunkStatus;
  /** Per-stream outcome from `withdraw_many`, once the chunk settles. */
  entries: readonly WithdrawEntry[] | undefined;
  /** Sum of settled entry amounts in this chunk. */
  claimed: bigint;
  error: Error | undefined;
}

export interface UseClaimAllOptions {
  /** Streams per `withdraw_many` chunk, 1..20. Defaults to 20. */
  chunkSize?: number;
  /** Page size while paging `recipient_streams`. Defaults to 50. */
  pageSize?: number;
}

export interface ClaimAllState {
  status: ClaimAllStatus;
  /** Index of the chunk currently claiming (or next to claim). */
  chunkIndex: number;
  chunkCount: number;
  chunks: readonly ClaimChunk[];
  /** Total settled amount across completed chunks. */
  claimedTotal: bigint;
  /** Stream ids in failed/unknown chunks, plus per-entry rejections. */
  failedIds: readonly bigint[];
  error: Error | undefined;
  pending: boolean;
  /**
   * Plan (page all recipient streams, fixed at plan time) and claim every
   * chunk. Calling again re-plans from scratch; use `resume()` to retry
   * only the remainder of the current plan. A second call while a run is
   * in flight returns the in-flight promise instead of starting over.
   */
  claimAll(): Promise<void>;
  /** Retry only pending/failed/unknown chunks of the current plan. */
  resume(): Promise<void>;
  /** Stop before the next chunk (or next planning page). */
  cancel(): void;
  reset(): void;
}

interface InternalState {
  status: ClaimAllStatus;
  chunkIndex: number;
  chunks: ClaimChunk[];
  error: Error | undefined;
}

const IDLE: InternalState = { status: "idle", chunkIndex: 0, chunks: [], error: undefined };

export function useClaimAll(recipient: string, options: UseClaimAllOptions = {}): ClaimAllState {
  const { client } = useStreamPay();
  const chunkSize = options.chunkSize ?? CLAIM_ALL_MAX_CHUNK_SIZE;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > CLAIM_ALL_MAX_CHUNK_SIZE) {
    throw new RangeError(`chunkSize must be an integer between 1 and ${CLAIM_ALL_MAX_CHUNK_SIZE}`);
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError("pageSize must be a positive integer");
  }

  const [state, setState] = useState<InternalState>(IDLE);
  const mounted = useRef(true);
  const busy = useRef<Promise<void> | undefined>(undefined);
  const cancelled = useRef(false);
  const plan = useRef<ClaimChunk[]>([]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelled.current = true;
    };
  }, []);

  const publish = useCallback((next: InternalState) => {
    if (mounted.current) setState(next);
  }, []);

  const runChunks = useCallback(async (): Promise<void> => {
    const chunks = plan.current;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      if (chunk.status === "done") continue;
      if (cancelled.current) {
        publish({ status: "cancelled", chunkIndex: i, chunks: [...chunks], error: undefined });
        return;
      }
      chunks[i] = { ...chunk, status: "claiming", error: undefined };
      publish({ status: "claiming", chunkIndex: i, chunks: [...chunks], error: undefined });
      try {
        const entries = await client.admin.withdrawMany({
          recipient,
          streamIds: [...chunk.streamIds],
          strict: false,
        });
        if (!Array.isArray(entries) || entries.length !== chunk.streamIds.length) {
          // Outcome unknown: the chunk may have partially settled on-chain.
          // Mark it unknown; resume() retries it (claiming only what is
          // still accrued) or claimAll() re-plans from scratch.
          chunks[i] = {
            ...chunk,
            status: "unknown",
            entries: Array.isArray(entries) ? entries : undefined,
            claimed: sumSettled(entries),
            error: new Error("withdraw_many returned an unexpected result for this chunk"),
          };
          publish({ status: "partial", chunkIndex: i, chunks: [...chunks], error: chunks[i]!.error });
          return;
        }
        chunks[i] = { ...chunk, status: "done", entries, claimed: sumSettled(entries), error: undefined };
        publish({ status: "claiming", chunkIndex: i, chunks: [...chunks], error: undefined });
      } catch (cause) {
        const error = asError(cause);
        chunks[i] = { ...chunk, status: "failed", claimed: 0n, error };
        publish({ status: "partial", chunkIndex: i, chunks: [...chunks], error });
        return;
      }
    }
    const remaining = chunks.some((chunk) => chunk.status !== "done");
    publish({
      status: remaining ? "partial" : "done",
      chunkIndex: chunks.length,
      chunks: [...chunks],
      error: undefined,
    });
  }, [client, publish, recipient]);

  const start = useCallback((work: () => Promise<void>): Promise<void> => {
    if (busy.current) return busy.current;
    cancelled.current = false;
    const promise = work().finally(() => {
      if (busy.current === promise) busy.current = undefined;
    });
    busy.current = promise;
    return promise;
  }, []);

  const claimAll = useCallback((): Promise<void> => start(async () => {
    publish({ status: "planning", chunkIndex: 0, chunks: [], error: undefined });
    const ids: bigint[] = [];
    const seen = new Set<string>();
    try {
      for (let offset = 0; ; offset += pageSize) {
        if (cancelled.current) {
          plan.current = [];
          publish({ status: "cancelled", chunkIndex: 0, chunks: [], error: undefined });
          return;
        }
        const page = await client.recipientStreams({ recipient, offset, limit: pageSize });
        for (const id of page) {
          const key = String(id);
          if (!seen.has(key)) {
            seen.add(key);
            ids.push(BigInt(id));
          }
        }
        if (page.length < pageSize) break;
      }
    } catch (cause) {
      publish({ status: "error", chunkIndex: 0, chunks: [], error: asError(cause) });
      return;
    }
    // Chunk contents are fixed at plan time, even if the recipient's
    // stream list changes while claiming.
    plan.current = chunkIds(ids, chunkSize).map((streamIds, index) => ({
      index,
      streamIds,
      status: "pending" as const,
      entries: undefined,
      claimed: 0n,
      error: undefined,
    }));
    if (plan.current.length === 0) {
      publish({ status: "done", chunkIndex: 0, chunks: [], error: undefined });
      return;
    }
    await runChunks();
  }), [chunkSize, client, pageSize, publish, recipient, runChunks, start]);

  const resume = useCallback((): Promise<void> => start(async () => {
    if (plan.current.length === 0) return;
    await runChunks();
  }), [runChunks, start]);

  const cancel = useCallback(() => {
    cancelled.current = true;
  }, []);

  const reset = useCallback(() => {
    if (busy.current) return;
    plan.current = [];
    publish(IDLE);
  }, [publish]);

  return useMemo<ClaimAllState>(() => {
    const claimedTotal = state.chunks.reduce((sum, chunk) => sum + chunk.claimed, 0n);
    const failedIds: bigint[] = [];
    for (const chunk of state.chunks) {
      if (chunk.status === "failed" || chunk.status === "unknown") {
        failedIds.push(...chunk.streamIds);
      } else if (chunk.entries) {
        for (const entry of chunk.entries) {
          if (entry.code !== 0) failedIds.push(entry.streamId);
        }
      }
    }
    return {
      status: state.status,
      chunkIndex: state.chunkIndex,
      chunkCount: state.chunks.length,
      chunks: state.chunks,
      claimedTotal,
      failedIds,
      error: state.error,
      pending: state.status === "planning" || state.status === "claiming",
      claimAll,
      resume,
      cancel,
      reset,
    };
  }, [cancel, claimAll, reset, resume, state]);
}

function chunkIds(ids: readonly bigint[], size: number): bigint[][] {
  const chunks: bigint[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return chunks;
}

function sumSettled(entries: readonly WithdrawEntry[] | undefined): bigint {
  if (!entries) return 0n;
  return entries.reduce((sum, entry) => sum + (entry.code === 0 ? entry.amount : 0n), 0n);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
