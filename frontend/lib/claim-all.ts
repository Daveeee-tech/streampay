/**
 * Multi-transaction claim-all state model.
 *
 * Claim-all pages the recipient index and settles `withdraw_many` chunks of at
 * most `MAX_WITHDRAW_BATCH` streams against stream-admin. Each chunk is its
 * own transaction with no cross-chunk atomicity, so the client keeps a durable
 * plan: completed chunks stand, a failed chunk pauses the run, and resuming
 * starts at the first unconfirmed chunk without re-claiming settled streams.
 */
import {
  ClaimAllChunkError,
  MAX_PAGE_SIZE,
  MAX_WITHDRAW_BATCH,
  NETWORK_LABEL,
  fetchRecipientStreamIds,
  readAvailable,
  readStream,
  withdrawAllFromStreams,
  type ClaimAllChunkPhase,
  type ClaimAllChunkProgress,
  type ClaimAllErrorKind,
  type ClaimAllRunOptions,
  type TxSigner,
} from "./stellar";

export const CLAIM_ALL_STATE_VERSION = 1;

export interface ClaimAllEntryState {
  streamId: string;
  /** Smallest token units, kept as a decimal string so JSON never loses precision. */
  amount: string;
  /** `0` once settled, otherwise the StreamError code that skipped it. */
  code: number;
}

export interface ClaimAllChunkState {
  index: number;
  streamIds: string[];
  phase: ClaimAllChunkPhase;
  txHash?: string;
  entries?: ClaimAllEntryState[];
  error?: { kind: ClaimAllErrorKind; message: string };
  /** Failed chunk transactions can always be retried from the paused state. */
  retryable: boolean;
  startedAt?: number;
  finishedAt?: number;
}

export interface ClaimAllAssetEstimate {
  token: string;
  /** Smallest token units, kept as a decimal string. */
  amount: string;
}

export type ClaimAllStatus = "preflight" | "running" | "paused" | "completed";

export interface ClaimAllState {
  version: typeof CLAIM_ALL_STATE_VERSION;
  recipient: string;
  network: string;
  createdAt: number;
  updatedAt: number;
  status: ClaimAllStatus;
  pageBounds?: { offset: number; limit: number };
  streamIds: string[];
  tokens: Record<string, string>;
  chunks: ClaimAllChunkState[];
  estimate: ClaimAllAssetEstimate[];
  nextOffset: number | null;
  haltReason?: "accountChanged" | "disconnected";
}

export interface ClaimAllSummary {
  transfers: { token: string; amount: bigint }[];
  settledStreamIds: string[];
  skipped: { streamId: string; code: number; retryable: boolean }[];
  settledCount: number;
  skippedCount: number;
  retryableSkipped: { streamId: string; code: number }[];
  firstUnconfirmedChunk: number | null;
}

/** Builds the chunk list for an ordered id list (20 streams per transaction). */
export function chunkStreamIds(ids: string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += MAX_WITHDRAW_BATCH) {
    chunks.push(ids.slice(i, i + MAX_WITHDRAW_BATCH));
  }
  return chunks;
}

/** Pure plan builder; `planClaimAll` feeds it from chain reads. */
export function createClaimAllPlan(input: {
  recipient: string;
  network?: string;
  streamIds: string[];
  tokens: Record<string, string>;
  estimate: ClaimAllAssetEstimate[];
  pageBounds?: { offset: number; limit: number };
  nextOffset: number | null;
  now?: number;
}): ClaimAllState {
  const now = input.now ?? Date.now();
  const chunks = chunkStreamIds(input.streamIds).map((streamIds, index) => ({
    index,
    streamIds,
    phase: "pending" as ClaimAllChunkPhase,
    retryable: true,
  }));
  return {
    version: CLAIM_ALL_STATE_VERSION,
    recipient: input.recipient,
    network: input.network ?? NETWORK_LABEL,
    createdAt: now,
    updatedAt: now,
    status: "preflight",
    pageBounds: input.pageBounds,
    streamIds: input.streamIds,
    tokens: input.tokens,
    chunks,
    estimate: input.estimate,
    nextOffset: input.nextOffset,
  };
}

async function mapLimit<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

/**
 * Reads the recipient's stream ids, their tokens and each stream's currently
 * available balance, so the pre-flight summary can show stream count,
 * transaction count and estimated claimable per asset before any signature.
 */
export async function planClaimAll(
  recipient: string,
  pageBounds?: { offset: number; limit: number }
): Promise<ClaimAllState> {
  const page = await fetchRecipientStreamIds(recipient, pageBounds);
  const tokens: Record<string, string> = {};
  const estimateByToken = new Map<string, bigint>();
  await mapLimit(page.ids, 8, async (id) => {
    try {
      const stream = await readStream(id);
      tokens[id] = stream.token;
      const available = await readAvailable(id).catch(() => 0n);
      if (available > 0n) {
        estimateByToken.set(
          stream.token,
          (estimateByToken.get(stream.token) ?? 0n) + available
        );
      }
    } catch {
      // A stream that cannot be read still belongs to the plan; settlement
      // reports its own per-entry error.
    }
  });
  const estimate: ClaimAllAssetEstimate[] = [...estimateByToken.entries()]
    .map(([token, amount]) => ({ token, amount: amount.toString() }))
    .sort((a, b) => a.token.localeCompare(b.token));
  return createClaimAllPlan({
    recipient,
    streamIds: page.ids,
    tokens,
    estimate,
    pageBounds,
    nextOffset: page.nextOffset,
  });
}

/** Applies one chunk progress event to the state, returning a new state. */
export function applyClaimProgress(
  state: ClaimAllState,
  event: ClaimAllChunkProgress,
  now: number = Date.now()
): ClaimAllState {
  const chunks = state.chunks.map((chunk) => {
    if (chunk.index !== event.chunkIndex) return chunk;
    switch (event.phase) {
      case "pending":
        return {
          ...chunk,
          phase: "pending" as ClaimAllChunkPhase,
          txHash: undefined,
          entries: undefined,
          error: undefined,
          retryable: true,
        };
      case "signing":
        return {
          ...chunk,
          phase: "signing" as ClaimAllChunkPhase,
          startedAt: now,
          entries: undefined,
          error: undefined,
          retryable: true,
        };
      case "submitted":
        return {
          ...chunk,
          phase: "submitted" as ClaimAllChunkPhase,
          txHash: event.txHash,
          entries: undefined,
          error: undefined,
        };
      case "confirmed":
        return {
          ...chunk,
          phase: "confirmed" as ClaimAllChunkPhase,
          txHash: event.txHash,
          entries: (event.entries ?? []).map((entry) => ({
            streamId: entry.streamId,
            amount: entry.amount.toString(),
            code: entry.code,
          })),
          error: undefined,
          finishedAt: now,
        };
      case "failed":
        return {
          ...chunk,
          phase: "failed" as ClaimAllChunkPhase,
          error: event.error ?? { kind: "unknown", message: "Claim failed" },
          retryable: true,
          finishedAt: now,
        };
      default:
        return chunk;
    }
  });
  return {
    ...state,
    chunks,
    updatedAt: now,
    status: event.phase === "failed" ? "paused" : state.status,
  };
}

/** Storage key for one recipient's persisted claim-all plan. */
export function claimAllStorageKey(
  recipient: string,
  network: string = NETWORK_LABEL
): string {
  return `streampay:${network}:${recipient}:claimAll`;
}

export function saveClaimAllState(
  state: ClaimAllState,
  storage?: Pick<Storage, "setItem">
): void {
  const target =
    storage ??
    (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!target) return;
  try {
    target.setItem(
      claimAllStorageKey(state.recipient, state.network),
      JSON.stringify(state)
    );
  } catch {
    // Private mode / quota: the in-memory flow still works, reload resume does not.
  }
}

/**
 * Loads and normalizes a persisted plan. A plan saved while `running` is
 * turned into a resumable `paused` plan: a chunk left in `signing` or
 * `submitted` is not known to be confirmed, so it is marked failed
 * (`interrupted`) and will be retried on resume. Confirmed chunks stay as-is.
 */
export function loadClaimAllState(
  recipient: string,
  network: string = NETWORK_LABEL,
  storage?: Pick<Storage, "getItem">
): ClaimAllState | null {
  const source =
    storage ??
    (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!source) return null;
  let raw: string | null = null;
  try {
    raw = source.getItem(claimAllStorageKey(recipient, network));
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: Partial<ClaimAllState>;
  try {
    parsed = JSON.parse(raw) as Partial<ClaimAllState>;
  } catch {
    return null;
  }
  if (
    !parsed ||
    parsed.version !== CLAIM_ALL_STATE_VERSION ||
    parsed.recipient !== recipient ||
    !Array.isArray(parsed.chunks) ||
    !Array.isArray(parsed.streamIds)
  ) {
    return null;
  }
  const chunks = parsed.chunks.map((chunk) => {
    if (
      chunk.phase === "signing" ||
      chunk.phase === "submitted"
    ) {
      return {
        ...chunk,
        phase: "failed" as ClaimAllChunkPhase,
        error: {
          kind: "interrupted" as ClaimAllErrorKind,
          message: "Claim was interrupted before this transaction was confirmed",
        },
        retryable: true,
      };
    }
    return chunk;
  });
  const allConfirmed =
    chunks.length > 0 && chunks.every((chunk) => chunk.phase === "confirmed");
  let status: ClaimAllStatus =
    parsed.status === "running" ? "paused" : (parsed.status ?? "paused");
  if (allConfirmed) status = "completed";
  if (parsed.status === "preflight") status = "paused";
  return {
    version: CLAIM_ALL_STATE_VERSION,
    recipient,
    network: parsed.network ?? network,
    createdAt: parsed.createdAt ?? Date.now(),
    updatedAt: parsed.updatedAt ?? Date.now(),
    status,
    pageBounds: parsed.pageBounds,
    streamIds: parsed.streamIds,
    tokens: parsed.tokens ?? {},
    chunks,
    estimate: parsed.estimate ?? [],
    nextOffset: parsed.nextOffset ?? null,
    haltReason: parsed.haltReason,
  };
}

export function clearClaimAllState(
  recipient: string,
  network: string = NETWORK_LABEL,
  storage?: Pick<Storage, "removeItem">
): void {
  const target =
    storage ??
    (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!target) return;
  try {
    target.removeItem(claimAllStorageKey(recipient, network));
  } catch {
    // ignore storage failures
  }
}

/**
 * Code for a per-stream skip that may clear on retry (short-lived payout/frozen
 * failures). Deterministic stream-state codes are permanent for that stream.
 */
const PERMANENT_SKIP_CODES = new Set([1, 4, 5, 10, 11, 12, 13, 47, 48]);

export function isRetryableClaimCode(code: number): boolean {
  return !PERMANENT_SKIP_CODES.has(code);
}

export type ClaimFailureReasonKey =
  | "claimAll.reason.streamNotFound"
  | "claimAll.reason.streamNotActive"
  | "claimAll.reason.notAuthorized"
  | "claimAll.reason.nothingToWithdraw"
  | "claimAll.reason.mathOverflow"
  | "claimAll.reason.payoutFailed"
  | "claimAll.reason.contractFrozen"
  | "claimAll.reason.batchTooLarge"
  | "claimAll.reason.unknown";

/** Maps an entry's StreamError code to the i18n key explaining the skip. */
export function claimFailureReasonKey(code: number): ClaimFailureReasonKey {
  switch (code) {
    case 1:
      return "claimAll.reason.streamNotFound";
    case 5:
      return "claimAll.reason.streamNotActive";
    case 12:
      return "claimAll.reason.notAuthorized";
    case 13:
      return "claimAll.reason.nothingToWithdraw";
    case 11:
      return "claimAll.reason.mathOverflow";
    case 28:
      return "claimAll.reason.payoutFailed";
    case 36:
      return "claimAll.reason.contractFrozen";
    case 48:
      return "claimAll.reason.batchTooLarge";
    default:
      return "claimAll.reason.unknown";
  }
}

/** Aggregates settled/skipped outcomes across every confirmed chunk. */
export function summarizeClaimAll(state: ClaimAllState): ClaimAllSummary {
  const transfers = new Map<string, bigint>();
  const settledStreamIds: string[] = [];
  const skipped: ClaimAllSummary["skipped"] = [];
  for (const chunk of state.chunks) {
    if (chunk.phase !== "confirmed" || !chunk.entries) continue;
    for (const entry of chunk.entries) {
      if (entry.code === 0) {
        settledStreamIds.push(entry.streamId);
        const token = state.tokens[entry.streamId];
        const amount = BigInt(entry.amount);
        if (token !== undefined && amount > 0n) {
          transfers.set(token, (transfers.get(token) ?? 0n) + amount);
        }
      } else {
        skipped.push({
          streamId: entry.streamId,
          code: entry.code,
          retryable: isRetryableClaimCode(entry.code),
        });
      }
    }
  }
  const firstUnconfirmed = state.chunks.find(
    (chunk) => chunk.phase !== "confirmed"
  );
  return {
    transfers: [...transfers.entries()].map(([token, amount]) => ({
      token,
      amount,
    })),
    settledStreamIds,
    skipped,
    settledCount: settledStreamIds.length,
    skippedCount: skipped.length,
    retryableSkipped: skipped
      .filter((entry) => entry.retryable)
      .map(({ streamId, code }) => ({ streamId, code })),
    firstUnconfirmedChunk:
      state.status === "completed" ? null : (firstUnconfirmed?.index ?? null),
  };
}

export interface RunClaimAllOptions {
  signer: TxSigner;
  onState?: (state: ClaimAllState) => void;
  accountGuard?: () => "ok" | "disconnected" | "accountChanged";
  /** Injection point for tests; defaults to the real claim-all flow. */
  withdraw?: typeof withdrawAllFromStreams;
}

/**
 * Runs (or resumes) a claim-all plan. Chunks already confirmed are never
 * resubmitted; the first unconfirmed chunk is where the run starts. The
 * returned state is always persisted by the caller through `onState`.
 */
export async function runClaimAll(
  initial: ClaimAllState,
  options: RunClaimAllOptions
): Promise<ClaimAllState> {
  const withdraw = options.withdraw ?? withdrawAllFromStreams;
  let current: ClaimAllState = {
    ...initial,
    status: "running",
    haltReason: undefined,
    updatedAt: Date.now(),
    chunks: initial.chunks.map((chunk) =>
      chunk.phase === "confirmed"
        ? chunk
        : {
            ...chunk,
            phase: "pending" as ClaimAllChunkPhase,
            txHash: undefined,
            entries: undefined,
            error: undefined,
            retryable: true,
            startedAt: undefined,
            finishedAt: undefined,
          }
    ),
  };
  const completedChunks = current.chunks
    .filter((chunk) => chunk.phase === "confirmed")
    .map((chunk) => chunk.index);
  options.onState?.(current);

  const runOptions: ClaimAllRunOptions = {
    streamIds: current.streamIds,
    completedChunks,
    accountGuard: options.accountGuard,
    onProgress: (event) => {
      current = applyClaimProgress(current, event);
      if (event.phase === "failed" && event.error) {
        current = {
          ...current,
          haltReason:
            event.error.kind === "disconnected"
              ? "disconnected"
              : event.error.kind === "accountChanged"
                ? "accountChanged"
                : undefined,
        };
      }
      options.onState?.(current);
    },
  };

  try {
    const result = await withdraw(
      current.recipient,
      options.signer,
      current.pageBounds,
      runOptions
    );
    current = {
      ...current,
      status: "completed",
      updatedAt: Date.now(),
      nextOffset: result.nextOffset ?? current.nextOffset,
    };
    options.onState?.(current);
    return current;
  } catch (err) {
    let recorded = err instanceof ClaimAllChunkError;
    const errorInfo = classifyForResume(err);
    if (!recorded) {
      // Failure before the first chunk transaction (e.g. token read / index
      // read): attach it to the first unconfirmed chunk so the UI can resume.
      const target = current.chunks.find((chunk) => chunk.phase !== "confirmed");
      if (target) {
        current = applyClaimProgress(current, {
          chunkIndex: target.index,
          totalChunks: current.chunks.length,
          streamIds: target.streamIds,
          phase: "failed",
          error: errorInfo,
        });
        recorded = true;
      }
    }
    if (!recorded) {
      current = {
        ...current,
        chunks: current.chunks.map((chunk) =>
          chunk.phase === "confirmed"
            ? chunk
            : {
                ...chunk,
                phase: "failed" as ClaimAllChunkPhase,
                error: errorInfo,
                retryable: true,
              }
        ),
      };
    }
    current = {
      ...current,
      status: "paused",
      updatedAt: Date.now(),
      haltReason:
        errorInfo.kind === "disconnected"
          ? "disconnected"
          : errorInfo.kind === "accountChanged"
            ? "accountChanged"
            : current.haltReason,
    };
    options.onState?.(current);
    return current;
  }
}

function classifyForResume(err: unknown): {
  kind: ClaimAllErrorKind;
  message: string;
} {
  if (err instanceof ClaimAllChunkError) {
    return {
      kind: err.kind,
      message: err.message,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { kind: "unknown", message };
}

export { MAX_PAGE_SIZE, MAX_WITHDRAW_BATCH };
