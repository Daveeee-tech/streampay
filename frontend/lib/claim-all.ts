/**
 * State model for the multi-transaction claim-all flow (#839).
 *
 * `withdraw_all` was removed in #441; claim-all now pages `recipient_streams`
 * (<= 50 ids per page) and settles `withdraw_many` chunks of <= 20 ids in one
 * transaction each. This module owns the pure state machine around that flow:
 * chunk planning, per-chunk status transitions, progress/outcome aggregation,
 * error-code classification and localStorage persistence for resume.
 *
 * Keeping it free of Soroban SDK imports lets the page, the component tests
 * and the unit tests share the exact same rules.
 */

import { MAX_WITHDRAW_BATCH } from "./withdrawal.ts";
import { ERROR_CATALOG } from "./errors.ts";

export const CLAIM_ALL_RUN_VERSION = 1 as const;

export type ClaimAllChunkStatus =
  | "pending"
  | "signing"
  | "submitted"
  | "confirmed"
  | "failed";

export type ClaimAllFailureKind =
  | "signature-rejected"
  | "rpc"
  | "wallet-changed"
  | "wallet-disconnected"
  | "interrupted"
  | "unknown";

export type ClaimAllRunStatus = "ready" | "running" | "paused" | "completed";

export interface ClaimAllAsset {
  token: string;
  code: string;
  decimals: number;
}

export interface ClaimAllEntry {
  streamId: string;
  /** Settled amount in smallest token units, as a decimal string. */
  amount: string;
  /** `0` once settled, otherwise the `StreamError` code that skipped it. */
  code: number;
}

/** Raw entry shape accepted from the settlement call, before serialization. */
export interface ClaimAllEntryInput {
  streamId: string;
  amount: bigint | string;
  code: number;
}

export interface ClaimAllChunk {
  index: number;
  streamIds: string[];
  status: ClaimAllChunkStatus;
  txHash?: string;
  failureKind?: ClaimAllFailureKind;
  errorMessage?: string;
  entries?: ClaimAllEntry[];
}

export interface ClaimAllRun {
  version: typeof CLAIM_ALL_RUN_VERSION;
  address: string;
  network: string;
  createdAt: number;
  updatedAt: number;
  /** Snapshot of the recipient index at pre-flight, in claim order. */
  streamIds: string[];
  /** Stream id -> token contract id, used to attribute settled amounts. */
  tokens: Record<string, string>;
  assets: ClaimAllAsset[];
  /** Estimated claimable amount per token, in smallest token units. */
  estimates: { token: string; amount: string }[];
  /** True when at least one estimate read failed, so zero is not conclusive. */
  incompleteEstimate: boolean;
  chunks: ClaimAllChunk[];
  nextOffset: number | null;
  status: ClaimAllRunStatus;
}

export interface ClaimAllRunInput {
  address: string;
  network: string;
  streamIds: string[];
  nextOffset: number | null;
  tokens: Record<string, string>;
  assets: ClaimAllAsset[];
  estimates: { token: string; amount: string }[];
  incompleteEstimate?: boolean;
  now?: number;
}

/* -------------------------------------------------------------------------- */
/* Planned chunks                                                             */
/* -------------------------------------------------------------------------- */

export function dedupeStreamIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Splits ids into `withdraw_many` chunks of at most `MAX_WITHDRAW_BATCH`. */
export function chunkStreamIds(
  ids: readonly string[],
  batchSize: number = MAX_WITHDRAW_BATCH
): string[][] {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error("Claim-all chunk size must be a positive integer.");
  }
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += batchSize) {
    chunks.push(ids.slice(i, i + batchSize));
  }
  return chunks;
}

export function createClaimAllRun(input: ClaimAllRunInput): ClaimAllRun {
  const now = input.now ?? Date.now();
  const streamIds = dedupeStreamIds(input.streamIds);
  const chunks: ClaimAllChunk[] = chunkStreamIds(streamIds).map(
    (chunkIds, index) => ({
      index,
      streamIds: chunkIds,
      status: "pending",
    })
  );
  return {
    version: CLAIM_ALL_RUN_VERSION,
    address: input.address,
    network: input.network,
    createdAt: now,
    updatedAt: now,
    streamIds,
    tokens: { ...input.tokens },
    assets: input.assets.map((asset) => ({ ...asset })),
    estimates: input.estimates.map((estimate) => ({ ...estimate })),
    incompleteEstimate: Boolean(input.incompleteEstimate),
    chunks,
    nextOffset: input.nextOffset,
    status: chunks.length === 0 ? "completed" : "ready",
  };
}

/** True when the run needs more than one wallet signature / transaction. */
export function isMultiTransactionRun(run: ClaimAllRun): boolean {
  return run.chunks.length > 1;
}

export function estimatedClaimTotal(run: ClaimAllRun): bigint {
  return run.estimates.reduce((sum, estimate) => {
    try {
      return sum + BigInt(estimate.amount);
    } catch {
      return sum;
    }
  }, 0n);
}

/* -------------------------------------------------------------------------- */
/* Per-chunk state transitions                                                */
/* -------------------------------------------------------------------------- */

function replaceChunk(
  run: ClaimAllRun,
  index: number,
  chunk: ClaimAllChunk
): ClaimAllRun {
  return {
    ...run,
    updatedAt: Date.now(),
    chunks: run.chunks.map((current, i) => (i === index ? chunk : current)),
  };
}

export function completeChunk(
  run: ClaimAllRun,
  index: number,
  txHash: string,
  entries: readonly ClaimAllEntryInput[]
): ClaimAllRun {
  const current = run.chunks[index];
  if (!current) return run;
  const chunk: ClaimAllChunk = {
    ...current,
    status: "confirmed",
    txHash: txHash || current.txHash,
    entries: entries.map((entry) => ({
      streamId: entry.streamId,
      amount: String(entry.amount),
      code: entry.code,
    })),
  };
  delete chunk.failureKind;
  delete chunk.errorMessage;
  return replaceChunk(run, index, chunk);
}

export function failChunk(
  run: ClaimAllRun,
  index: number,
  failureKind: ClaimAllFailureKind,
  errorMessage?: string
): ClaimAllRun {
  const current = run.chunks[index];
  if (!current) return run;
  const chunk: ClaimAllChunk = {
    ...current,
    status: "failed",
    failureKind,
  };
  if (errorMessage) chunk.errorMessage = errorMessage;
  delete chunk.entries;
  return replaceChunk(run, index, chunk);
}

export function setChunkStatus(
  run: ClaimAllRun,
  index: number,
  status: ClaimAllChunkStatus,
  patch: Partial<ClaimAllChunk> = {}
): ClaimAllRun {
  const current = run.chunks[index];
  if (!current) return run;
  return replaceChunk(run, index, { ...current, ...patch, status });
}

/** Index of the first chunk that still needs settlement, or -1 when done. */
export function firstResumableChunkIndex(run: ClaimAllRun): number {
  return run.chunks.findIndex((chunk) => chunk.status !== "confirmed");
}

/* -------------------------------------------------------------------------- */
/* Failure classification                                                     */
/* -------------------------------------------------------------------------- */

export class ClaimAllHaltError extends Error {
  readonly kind: "wallet-changed" | "wallet-disconnected";

  constructor(kind: "wallet-changed" | "wallet-disconnected", message: string) {
    super(message);
    this.name = "ClaimAllHaltError";
    this.kind = kind;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SIGNATURE_REJECTION_PATTERN =
  /(user|request|signature|signing|transaction).*(reject|declin|deni|cancel|closed)|reject(ed)?|declin(ed)?|denied|cancel(l)?ed?|user closed|popup/i;

export function classifyChunkFailure(error: unknown): ClaimAllFailureKind {
  if (error instanceof ClaimAllHaltError) return error.kind;
  const message = errorMessage(error);
  if (SIGNATURE_REJECTION_PATTERN.test(message)) return "signature-rejected";
  if (message.trim()) return "rpc";
  return "unknown";
}

/** Maps a per-stream `StreamError` code to its localized reason key. */
export type ClaimAllReasonKey =
  | "claimAll.reason.streamNotFound"
  | "claimAll.reason.streamNotActive"
  | "claimAll.reason.mathOverflow"
  | "claimAll.reason.notAuthorized"
  | "claimAll.reason.nothingToWithdraw";

const CLAIM_REASON_KEYS: Record<number, ClaimAllReasonKey> = {
  1: "claimAll.reason.streamNotFound",
  5: "claimAll.reason.streamNotActive",
  11: "claimAll.reason.mathOverflow",
  12: "claimAll.reason.notAuthorized",
  13: "claimAll.reason.nothingToWithdraw",
};

export function claimFailureReasonKey(code: number): ClaimAllReasonKey | null {
  return CLAIM_REASON_KEYS[code] ?? null;
}

/** Whether the error catalog marks this per-stream code as retryable. */
export function isRetryableClaimFailure(code: number): boolean {
  return ERROR_CATALOG[code]?.retryable ?? false;
}

export type ClaimAllFailureParam =
  | "signatureRejected"
  | "rpc"
  | "walletChanged"
  | "walletDisconnected"
  | "interrupted"
  | "unknown";

export function claimFailureKindParam(
  kind: ClaimAllFailureKind | undefined
): ClaimAllFailureParam {
  switch (kind) {
    case "signature-rejected":
      return "signatureRejected";
    case "rpc":
      return "rpc";
    case "wallet-changed":
      return "walletChanged";
    case "wallet-disconnected":
      return "walletDisconnected";
    case "interrupted":
      return "interrupted";
    default:
      return "unknown";
  }
}

/* -------------------------------------------------------------------------- */
/* Progress and outcome aggregation                                           */
/* -------------------------------------------------------------------------- */

export interface ClaimAllFailedStream {
  streamId: string;
  code: number;
  retryable: boolean;
}

export interface ClaimAllProgress {
  totalChunks: number;
  confirmedChunks: number;
  settledCount: number;
  skippedCount: number;
  failedStreams: ClaimAllFailedStream[];
  retryableFailedStreams: ClaimAllFailedStream[];
  nonRetryableFailedStreams: ClaimAllFailedStream[];
  totals: { token: string; amount: bigint }[];
  settledStreamIds: string[];
}

export function computeClaimAllProgress(run: ClaimAllRun): ClaimAllProgress {
  const totalsByToken = new Map<string, bigint>();
  const failedStreams: ClaimAllFailedStream[] = [];
  const settledStreamIds: string[] = [];
  let confirmedChunks = 0;
  let settledCount = 0;

  for (const chunk of run.chunks) {
    if (chunk.status !== "confirmed") continue;
    confirmedChunks += 1;
    for (const entry of chunk.entries ?? []) {
      if (entry.code === 0) {
        settledCount += 1;
        settledStreamIds.push(entry.streamId);
        const token = run.tokens[entry.streamId];
        if (!token) continue;
        let amount = 0n;
        try {
          amount = BigInt(entry.amount);
        } catch {
          amount = 0n;
        }
        if (amount > 0n) {
          totalsByToken.set(token, (totalsByToken.get(token) ?? 0n) + amount);
        }
      } else {
        failedStreams.push({
          streamId: entry.streamId,
          code: entry.code,
          retryable: isRetryableClaimFailure(entry.code),
        });
      }
    }
  }

  const retryableFailedStreams = failedStreams.filter((entry) => entry.retryable);
  return {
    totalChunks: run.chunks.length,
    confirmedChunks,
    settledCount,
    skippedCount: failedStreams.length,
    failedStreams,
    retryableFailedStreams,
    nonRetryableFailedStreams: failedStreams.filter((entry) => !entry.retryable),
    totals: [...totalsByToken.entries()].map(([token, amount]) => ({
      token,
      amount,
    })),
    settledStreamIds,
  };
}

/* -------------------------------------------------------------------------- */
/* Execution with progress, failure and resume                                */
/* -------------------------------------------------------------------------- */

export interface SettleChunkArgs {
  recipient: string;
  streamIds: string[];
  signer: (xdr: string, network: string) => Promise<string>;
  onStage?: (stage: "signing" | "submitted", txHash?: string) => void;
}

export interface SettleChunkResult {
  txHash: string;
  entries: ClaimAllEntryInput[];
}

export interface ExecuteClaimAllOptions {
  signer: (xdr: string, network: string) => Promise<string>;
  settleChunk: (args: SettleChunkArgs) => Promise<SettleChunkResult>;
  /** Reads the currently connected wallet address (null when disconnected). */
  getConnectedAddress: () => string | null;
  onUpdate?: (run: ClaimAllRun) => void;
}

/**
 * Runs (or resumes) a planned claim-all run.
 *
 * Only chunks that are not `confirmed` are settled, so resume never re-claims
 * an already settled chunk. A failure halts the loop and returns a `paused`
 * run whose failed chunk is the resume point. Wallet disconnect or an account
 * switch halts before the next signature / submission.
 */
export async function executeClaimAllRun(
  initial: ClaimAllRun,
  options: ExecuteClaimAllOptions
): Promise<ClaimAllRun> {
  let state: ClaimAllRun = { ...initial, status: "running" };
  const emit = (next: ClaimAllRun) => {
    state = next;
    options.onUpdate?.(next);
  };

  const startIndex = firstResumableChunkIndex(state);
  if (startIndex < 0) {
    emit({
      ...state,
      status: state.chunks.length === 0 ? state.status : "completed",
      updatedAt: Date.now(),
    });
    return state;
  }
  emit({ ...state, status: "running", updatedAt: Date.now() });

  for (let index = startIndex; index < state.chunks.length; index += 1) {
    const connected = options.getConnectedAddress();
    if (connected === null) {
      emit({
        ...failChunk(state, index, "wallet-disconnected", "Wallet disconnected"),
        status: "paused",
        updatedAt: Date.now(),
      });
      return state;
    }
    if (connected !== state.address) {
      emit({
        ...failChunk(state, index, "wallet-changed", "Wallet account changed"),
        status: "paused",
        updatedAt: Date.now(),
      });
      return state;
    }

    const chunk = state.chunks[index];
    emit(setChunkStatus(state, index, "signing", { streamIds: chunk.streamIds }));

    const guardedSigner = async (xdr: string, network: string): Promise<string> => {
      const before = options.getConnectedAddress();
      if (before === null) {
        throw new ClaimAllHaltError(
          "wallet-disconnected",
          "Wallet disconnected before signing."
        );
      }
      if (before !== state.address) {
        throw new ClaimAllHaltError(
          "wallet-changed",
          "Wallet account changed before signing."
        );
      }
      const signed = await options.signer(xdr, network);
      const after = options.getConnectedAddress();
      if (after === null) {
        throw new ClaimAllHaltError(
          "wallet-disconnected",
          "Wallet disconnected after signing."
        );
      }
      if (after !== state.address) {
        throw new ClaimAllHaltError(
          "wallet-changed",
          "Wallet account changed after signing."
        );
      }
      return signed;
    };

    try {
      const result = await options.settleChunk({
        recipient: state.address,
        streamIds: chunk.streamIds,
        signer: guardedSigner,
        onStage: (stage, txHash) => {
          if (stage === "submitted") {
            emit(setChunkStatus(state, index, "submitted", txHash ? { txHash } : {}));
          }
        },
      });
      const allConfirmed = state.chunks.every(
        (current, i) => i === index || current.status === "confirmed"
      );
      emit({
        ...completeChunk(state, index, result.txHash, result.entries),
        status: allConfirmed ? "completed" : "running",
        updatedAt: Date.now(),
      });
    } catch (error) {
      const kind = classifyChunkFailure(error);
      emit({
        ...failChunk(state, index, kind, errorMessage(error)),
        status: "paused",
        updatedAt: Date.now(),
      });
      return state;
    }
  }

  return state;
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

export type ClaimAllStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): ClaimAllStorage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Storage can be blocked by browser privacy settings.
  }
  return null;
}

export function claimAllStorageKey(network: string, address: string): string {
  return `streampay:${network}:${address}:claimAllRun`;
}

const CHUNK_STATUSES: readonly ClaimAllChunkStatus[] = [
  "pending",
  "signing",
  "submitted",
  "confirmed",
  "failed",
];

const RUN_STATUSES: readonly ClaimAllRunStatus[] = [
  "ready",
  "running",
  "paused",
  "completed",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a persisted run and turns a mid-flow state into a resumable one:
 * a chunk that was signing/submitted when the page unloaded becomes `failed`
 * with an `interrupted` reason, while `confirmed` chunks stay confirmed.
 */
export function normalizeRestoredRun(value: unknown): ClaimAllRun | null {
  if (!isRecord(value)) return null;
  if (value.version !== CLAIM_ALL_RUN_VERSION) return null;
  if (typeof value.address !== "string" || typeof value.network !== "string") {
    return null;
  }
  if (!Array.isArray(value.streamIds) || !Array.isArray(value.chunks)) {
    return null;
  }
  if (!isRecord(value.tokens)) return null;
  if (typeof value.createdAt !== "number" || typeof value.updatedAt !== "number") {
    return null;
  }

  const chunks: ClaimAllChunk[] = [];
  for (const rawChunk of value.chunks) {
    if (!isRecord(rawChunk)) return null;
    if (!Array.isArray(rawChunk.streamIds)) return null;
    const status = CHUNK_STATUSES.includes(rawChunk.status as ClaimAllChunkStatus)
      ? (rawChunk.status as ClaimAllChunkStatus)
      : "failed";
    const index = typeof rawChunk.index === "number" ? rawChunk.index : chunks.length;
    const streamIds = rawChunk.streamIds.map((id) => String(id));
    const chunk: ClaimAllChunk = { index, streamIds, status };

    if (typeof rawChunk.txHash === "string") chunk.txHash = rawChunk.txHash;
    if (status === "signing" || status === "submitted") {
      chunk.status = "failed";
      chunk.failureKind = "interrupted";
    } else if (typeof rawChunk.failureKind === "string") {
      chunk.failureKind = rawChunk.failureKind as ClaimAllFailureKind;
    }
    if (typeof rawChunk.errorMessage === "string") {
      chunk.errorMessage = rawChunk.errorMessage;
    }
    if (status === "confirmed" && Array.isArray(rawChunk.entries)) {
      chunk.entries = rawChunk.entries.flatMap((entry) => {
        if (!isRecord(entry)) return [];
        return [
          {
            streamId: String(entry.streamId),
            amount: String(entry.amount),
            code: typeof entry.code === "number" ? entry.code : 0,
          },
        ];
      });
    }
    chunks.push(chunk);
  }

  const tokens: Record<string, string> = {};
  for (const [id, token] of Object.entries(value.tokens)) {
    if (typeof token === "string") tokens[id] = token;
  }

  const assets: ClaimAllAsset[] = Array.isArray(value.assets)
    ? value.assets.flatMap((asset) => {
        if (!isRecord(asset)) return [];
        if (typeof asset.token !== "string" || typeof asset.code !== "string") {
          return [];
        }
        return [
          {
            token: asset.token,
            code: asset.code,
            decimals: typeof asset.decimals === "number" ? asset.decimals : 7,
          },
        ];
      })
    : [];

  const estimates = Array.isArray(value.estimates)
    ? value.estimates.flatMap((estimate) => {
        if (!isRecord(estimate)) return [];
        if (typeof estimate.token !== "string") return [];
        return [{ token: estimate.token, amount: String(estimate.amount) }];
      })
    : [];

  let status = RUN_STATUSES.includes(value.status as ClaimAllRunStatus)
    ? (value.status as ClaimAllRunStatus)
    : "paused";
  if (status === "running") status = "paused";
  if (chunks.length > 0 && chunks.every((chunk) => chunk.status === "confirmed")) {
    status = "completed";
  } else if (status === "completed") {
    status = "paused";
  }

  return {
    version: CLAIM_ALL_RUN_VERSION,
    address: value.address,
    network: value.network,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    streamIds: value.streamIds.map((id) => String(id)),
    tokens,
    assets,
    estimates,
    incompleteEstimate: Boolean(value.incompleteEstimate),
    chunks,
    nextOffset:
      typeof value.nextOffset === "number" ? value.nextOffset : null,
    status,
  };
}

export function saveClaimAllRun(
  run: ClaimAllRun,
  storage: ClaimAllStorage | null = defaultStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(
      claimAllStorageKey(run.network, run.address),
      JSON.stringify(run)
    );
  } catch {
    // A full or blocked storage must not break the live claim flow.
  }
}

export function loadClaimAllRun(
  network: string,
  address: string,
  storage: ClaimAllStorage | null = defaultStorage()
): ClaimAllRun | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(claimAllStorageKey(network, address));
    if (!raw) return null;
    const run = normalizeRestoredRun(JSON.parse(raw));
    if (!run) return null;
    if (run.network !== network || run.address !== address) return null;
    return run;
  } catch {
    return null;
  }
}

export function clearClaimAllRun(
  network: string,
  address: string,
  storage: ClaimAllStorage | null = defaultStorage()
): void {
  if (!storage) return;
  try {
    storage.removeItem(claimAllStorageKey(network, address));
  } catch {
    // Ignore unavailable storage.
  }
}
