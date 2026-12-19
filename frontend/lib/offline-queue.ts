/**
 * Offline Pending Transaction Queue (Issue #92).
 *
 * Implements a stale-safe queue for signed-but-unsent Stellar Soroban transactions.
 * Refuses submissions with sequence number drift or expired ledger/time bounds.
 */

export type PendingTxAction =
  | "withdraw"
  | "withdraw_max"
  | "withdraw_many"
  | "top_up"
  | "cancel"
  | "create";

export const CLAIM_ALL_MAX_CHUNK_SIZE = 20;

export type ClaimChunkStatus = "queued" | "signing" | "submitting" | "confirmed" | "rejected";

export interface ClaimStreamOutcome {
  streamId: string;
  status: "claimed" | "skipped" | "failed";
  asset?: string;
  amount?: string;
  reason?: string;
}

export interface ClaimAllChunkEntry {
  chunkIndex: number;
  streamIds: string[];
  status: ClaimChunkStatus;
  requiresSignature: boolean;
  sequenceNumber?: string;
  signedXdr?: string;
  minLedger?: number;
  maxLedger?: number;
  minTime?: number;
  maxTime?: number;
  txHash?: string;
  rejectionReason?: RejectionReason;
  errorMessage?: string;
  outcomes?: ClaimStreamOutcome[];
}

export interface ClaimAllJob {
  id: string;
  scope: string;
  network: string;
  recipient: string;
  action: "withdraw_many";
  status: "queued" | "partial" | "completed" | "needs_resign" | "failed";
  chunks: ClaimAllChunkEntry[];
  settledStreamIds: string[];
  assetTotals: Record<string, string>;
  skippedStreams: Array<{ streamId: string; reason: string }>;
  /** Policy when recipient receives a brand-new stream while a claim job is already queued. */
  newStreamPolicy: "exclude" | "include";
  createdAt: number;
  updatedAt: number;
}

export type PendingTxStatus = "queued" | "submitting" | "confirmed" | "rejected";

export type RejectionReason =
  | "sequence_drift"
  | "expired_bounds"
  | "precondition_failed"
  | "network_mismatch";

export interface PendingTransaction {
  id: string;
  scope: string;
  action: PendingTxAction;
  streamId?: string;
  sourceAccount: string;
  sequenceNumber: string;
  signedXdr: string;
  minLedger?: number;
  maxLedger?: number;
  minTime?: number;
  maxTime?: number;
  createdAt: number;
  status: PendingTxStatus;
  rejectionReason?: RejectionReason;
  errorMessage?: string;
}

export interface PrecheckResult {
  valid: boolean;
  reason?: RejectionReason;
  message?: string;
}

const STORAGE_PREFIX = "streampay:offline-pending-tx:v1:";

function getStorageKey(scope: string): string {
  return `${STORAGE_PREFIX}${scope}`;
}

export function loadPendingTransactions(scope: string): PendingTransaction[] {
  if (typeof window === "undefined" || !window.localStorage) {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(getStorageKey(scope));
    if (!raw) return [];
    const items = JSON.parse(raw);
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

export function savePendingTransactions(scope: string, items: PendingTransaction[]): void {
  if (typeof window === "undefined" || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(getStorageKey(scope), JSON.stringify(items));
  } catch {
    // Quota failures are non-fatal
  }
}

export function enqueuePendingTransaction(
  scope: string,
  tx: Omit<PendingTransaction, "id" | "createdAt" | "status">
): PendingTransaction {
  const queue = loadPendingTransactions(scope);
  const newTx: PendingTransaction = {
    ...tx,
    id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Math.floor(Date.now() / 1000),
    status: "queued",
  };
  queue.push(newTx);
  savePendingTransactions(scope, queue);
  return newTx;
}

export function removePendingTransaction(scope: string, id: string): void {
  const queue = loadPendingTransactions(scope);
  const filtered = queue.filter((item) => item.id !== id);
  savePendingTransactions(scope, filtered);
}

/**
 * Validates a pending transaction against current ledger and account state before submission.
 * Refuses sequence drift and expired bounds to prevent failed fees and out-of-order execution.
 */
export function validatePreconditions(
  tx: PendingTransaction,
  currentAccountSeq: string,
  currentLedger: number,
  currentTimeSeconds: number
): PrecheckResult {
  const currentSeqNum = BigInt(currentAccountSeq);
  const txSeqNum = BigInt(tx.sequenceNumber);

  // 1. Sequence number drift check
  if (currentSeqNum >= txSeqNum) {
    return {
      valid: false,
      reason: "sequence_drift",
      message: `Account sequence number (${currentAccountSeq}) has drifted past the signed transaction sequence (${tx.sequenceNumber}). Transaction must be re-signed.`,
    };
  }

  // 2. Exact sequence adjacency check (Soroban txs must follow current sequence + 1)
  if (currentSeqNum + 1n !== txSeqNum) {
    return {
      valid: false,
      reason: "precondition_failed",
      message: `Transaction sequence (${tx.sequenceNumber}) is not the immediate successor to current account sequence (${currentAccountSeq}).`,
    };
  }

  // 3. Ledger bounds check
  if (tx.maxLedger !== undefined && currentLedger > tx.maxLedger) {
    return {
      valid: false,
      reason: "expired_bounds",
      message: `Transaction max ledger bound (${tx.maxLedger}) expired at current ledger (${currentLedger}).`,
    };
  }

  if (tx.minLedger !== undefined && currentLedger < tx.minLedger) {
    return {
      valid: false,
      reason: "precondition_failed",
      message: `Transaction min ledger bound (${tx.minLedger}) has not yet been reached at current ledger (${currentLedger}).`,
    };
  }

  // 4. Time bounds check
  if (tx.maxTime !== undefined && currentTimeSeconds > tx.maxTime) {
    return {
      valid: false,
      reason: "expired_bounds",
      message: `Transaction timebound expired at ${tx.maxTime} (current: ${currentTimeSeconds}).`,
    };
  }

  if (tx.minTime !== undefined && currentTimeSeconds < tx.minTime) {
    return {
      valid: false,
      reason: "precondition_failed",
      message: `Transaction timebound not yet active (minTime: ${tx.minTime}, current: ${currentTimeSeconds}).`,
    };
  }

  return { valid: true };
}

/**
 * Processes queued pending transactions for a given scope when connectivity returns.
 */
export async function processQueue(
  scope: string,
  currentAccountSeq: string,
  currentLedger: number,
  currentTimeSeconds: number,
  submitFn: (signedXdr: string) => Promise<{ success: boolean; hash?: string; error?: string }>
): Promise<{
  submitted: number;
  rejected: number;
  remaining: number;
  results: Array<{ id: string; status: PendingTxStatus; error?: string }>;
}> {
  const queue = loadPendingTransactions(scope);
  const results: Array<{ id: string; status: PendingTxStatus; error?: string }> = [];
  let submitted = 0;
  let rejected = 0;

  const nextQueue: PendingTransaction[] = [];
  let currentSeq = BigInt(currentAccountSeq);

  for (const tx of queue) {
    if (tx.status === "confirmed") {
      continue;
    }

    const precheck = validatePreconditions(tx, currentSeq.toString(), currentLedger, currentTimeSeconds);

    if (!precheck.valid) {
      tx.status = "rejected";
      tx.rejectionReason = precheck.reason;
      tx.errorMessage = precheck.message;
      rejected++;
      results.push({ id: tx.id, status: "rejected", error: precheck.message });
      nextQueue.push(tx);
      continue;
    }

    try {
      const res = await submitFn(tx.signedXdr);
      if (res.success) {
        tx.status = "confirmed";
        submitted++;
        currentSeq = BigInt(tx.sequenceNumber);
        results.push({ id: tx.id, status: "confirmed" });
      } else {
        tx.status = "rejected";
        tx.errorMessage = res.error || "Submission failed";
        rejected++;
        results.push({ id: tx.id, status: "rejected", error: tx.errorMessage });
        nextQueue.push(tx);
      }
    } catch (err) {
      tx.status = "queued";
      tx.errorMessage = err instanceof Error ? err.message : String(err);
      results.push({ id: tx.id, status: "queued", error: tx.errorMessage });
      nextQueue.push(tx);
      break;
    }
  }

  savePendingTransactions(scope, nextQueue);

  return {
    submitted,
    rejected,
    remaining: nextQueue.filter((t) => t.status === "queued").length,
    results,
  };
}

const CLAIM_JOB_STORAGE_PREFIX = "streampay:offline-claim-jobs:v1:";

function getClaimJobStorageKey(scope: string): string {
  return `${CLAIM_JOB_STORAGE_PREFIX}${scope}`;
}

export function loadClaimAllJobs(scope: string): ClaimAllJob[] {
  if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) {
    return [];
  }
  try {
    const raw = globalThis.localStorage.getItem(getClaimJobStorageKey(scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveClaimAllJobs(scope: string, jobs: ClaimAllJob[]): void {
  if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) {
    return;
  }
  try {
    globalThis.localStorage.setItem(getClaimJobStorageKey(scope), JSON.stringify(jobs));
  } catch {
    // Quota failures are non-fatal
  }
}

export function chunkStreamIds(
  streamIds: readonly string[],
  chunkSize: number = CLAIM_ALL_MAX_CHUNK_SIZE,
): string[][] {
  const bounded = Math.max(1, Math.min(CLAIM_ALL_MAX_CHUNK_SIZE, chunkSize));
  const unique = Array.from(new Set(streamIds.filter((id) => id.trim().length > 0)));
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += bounded) {
    chunks.push(unique.slice(i, i + bounded));
  }
  return chunks;
}

export interface EnqueueClaimAllInput {
  network: string;
  recipient: string;
  streamIds: string[];
  chunkSize?: number;
  newStreamPolicy?: "exclude" | "include";
  preSignedChunks?: Array<{
    sequenceNumber: string;
    signedXdr: string;
    minLedger?: number;
    maxLedger?: number;
    minTime?: number;
    maxTime?: number;
  }>;
}

/**
 * Enqueues a chunked `withdraw_many` claim-all job (<=20 streams/chunk) scoped to account+network.
 * If an active claim job already exists for the same scope, merges any additional stream IDs
 * sequentially into that job so two claim jobs for the same recipient never race sequence numbers.
 */
export function enqueueClaimAllJob(scope: string, input: EnqueueClaimAllInput): ClaimAllJob {
  const jobs = loadClaimAllJobs(scope);
  const now = Math.floor(Date.now() / 1000);
  const active = jobs.find(
    (j) =>
      j.recipient === input.recipient &&
      j.network === input.network &&
      (j.status === "queued" || j.status === "partial" || j.status === "needs_resign"),
  );

  if (active) {
    const existingIds = new Set<string>([
      ...active.settledStreamIds,
      ...active.chunks.flatMap((c) => c.streamIds),
    ]);
    const additional = input.streamIds.filter((id) => !existingIds.has(id));
    if (additional.length > 0) {
      const nextChunks = chunkStreamIds(additional, input.chunkSize);
      const baseIndex = active.chunks.length;
      for (let i = 0; i < nextChunks.length; i++) {
        active.chunks.push({
          chunkIndex: baseIndex + i,
          streamIds: nextChunks[i],
          status: "queued",
          requiresSignature: true,
        });
      }
      active.updatedAt = now;
      saveClaimAllJobs(scope, jobs);
    }
    return active;
  }

  const grouped = chunkStreamIds(input.streamIds, input.chunkSize);
  const chunks: ClaimAllChunkEntry[] = grouped.map((streamIds, idx) => {
    const pre = input.preSignedChunks?.[idx];
    return {
      chunkIndex: idx,
      streamIds,
      status: "queued",
      requiresSignature: !pre?.signedXdr,
      ...(pre
        ? {
            sequenceNumber: pre.sequenceNumber,
            signedXdr: pre.signedXdr,
            minLedger: pre.minLedger,
            maxLedger: pre.maxLedger,
            minTime: pre.minTime,
            maxTime: pre.maxTime,
          }
        : {}),
    };
  });

  const job: ClaimAllJob = {
    id: `claim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    scope,
    network: input.network,
    recipient: input.recipient,
    action: "withdraw_many",
    status: chunks.every((c) => c.requiresSignature) && chunks.length > 0 ? "needs_resign" : "queued",
    chunks,
    settledStreamIds: [],
    assetTotals: {},
    skippedStreams: [],
    newStreamPolicy: input.newStreamPolicy ?? "exclude",
    createdAt: now,
    updatedAt: now,
  };

  jobs.push(job);
  saveClaimAllJobs(scope, jobs);
  return job;
}

export interface ResumeClaimAllContext {
  currentNetwork: string;
  currentAccountSeq: string;
  currentLedger: number;
  currentTimeSeconds: number;
  /** Re-pages recipient_streams on reconnect to identify which streams are still unsettled. */
  fetchUnsettledStreamIds: (recipient: string) => Promise<string[]>;
  /** Optional interactive signing callback when an unsigned or drifted chunk requires re-signing. */
  signChunk?: (
    chunk: ClaimAllChunkEntry,
    nextSequence: string,
  ) => Promise<{
    signedXdr: string;
    sequenceNumber: string;
    minLedger?: number;
    maxLedger?: number;
    minTime?: number;
    maxTime?: number;
  }>;
  /** Submits a validated signed chunk XDR on-chain and returns per-stream outcomes. */
  submitChunk: (chunk: ClaimAllChunkEntry) => Promise<{
    success: boolean;
    txHash?: string;
    outcomes?: ClaimStreamOutcome[];
    error?: string;
  }>;
}

function addDecimalStrings(a: string, b: string): string {
  try {
    return (BigInt(a) + BigInt(b)).toString();
  } catch {
    return String((Number(a) || 0) + (Number(b) || 0));
  }
}

/**
 * Idempotently resumes a queued `withdraw_many` claim-all job on reconnect:
 * - Verifies account/network scope (rejects `network_mismatch` without submitting)
 * - Re-pages `recipient_streams` to drop already-settled streams (no double-claim, no false failures)
 * - Runs stale-safety prechecks (`sequence_drift`, `expired_bounds`, `precondition_failed`) per chunk
 * - Submits chunks in order and reconciles per-asset totals & skipped stream reasons
 */
export async function resumeClaimAllJob(
  scope: string,
  jobId: string,
  ctx: ResumeClaimAllContext,
): Promise<ClaimAllJob> {
  const jobs = loadClaimAllJobs(scope);
  const job = jobs.find((j) => j.id === jobId);
  if (!job) {
    throw new Error(`Claim job '${jobId}' not found in scope '${scope}'.`);
  }

  // Scope/network guard
  if (job.network !== ctx.currentNetwork) {
    for (const chunk of job.chunks) {
      if (chunk.status !== "confirmed") {
        chunk.status = "rejected";
        chunk.rejectionReason = "network_mismatch";
        chunk.requiresSignature = true;
        chunk.errorMessage = `Network mismatch: queued on ${job.network}, active network is ${ctx.currentNetwork}.`;
      }
    }
    job.status = "needs_resign";
    job.updatedAt = Math.floor(Date.now() / 1000);
    saveClaimAllJobs(scope, jobs);
    return job;
  }

  // Re-page recipient_streams to exclude already-settled streams
  const liveUnsettled = new Set(await ctx.fetchUnsettledStreamIds(job.recipient));
  const settledSet = new Set(job.settledStreamIds);

  if (job.newStreamPolicy === "include") {
    const known = new Set([
      ...settledSet,
      ...job.chunks.flatMap((c) => c.streamIds),
    ]);
    const brandNew = Array.from(liveUnsettled).filter((id) => !known.has(id));
    if (brandNew.length > 0) {
      const extraChunks = chunkStreamIds(brandNew);
      const baseIndex = job.chunks.length;
      extraChunks.forEach((streamIds, idx) => {
        job.chunks.push({
          chunkIndex: baseIndex + idx,
          streamIds,
          status: "queued",
          requiresSignature: true,
        });
      });
    }
  }

  let currentSeq = BigInt(ctx.currentAccountSeq);
  let encounteredDisconnect = false;

  for (const chunk of job.chunks) {
    if (chunk.status === "confirmed") {
      continue;
    }

    // Filter out streams that are already settled on-chain so we never double-claim
    const remainingIds = chunk.streamIds.filter((id) => {
      if (!liveUnsettled.has(id)) {
        settledSet.add(id);
        return false;
      }
      return true;
    });

    if (remainingIds.length === 0) {
      chunk.status = "confirmed";
      chunk.requiresSignature = false;
      chunk.rejectionReason = undefined;
      chunk.errorMessage = undefined;
      continue;
    }

    if (remainingIds.length !== chunk.streamIds.length) {
      // Chunk membership shrank due to already-settled streams -> existing XDR is stale, must re-sign
      chunk.streamIds = remainingIds;
      chunk.signedXdr = undefined;
      chunk.requiresSignature = true;
    }

    // Honest signing requirement: if unsigned, invoke signChunk if supplied or pause for user signature
    if (!chunk.signedXdr || !chunk.sequenceNumber) {
      if (!ctx.signChunk) {
        chunk.status = "queued";
        chunk.requiresSignature = true;
        continue;
      }
      chunk.status = "signing";
      const nextSeqStr = (currentSeq + 1n).toString();
      const signed = await ctx.signChunk(chunk, nextSeqStr);
      chunk.signedXdr = signed.signedXdr;
      chunk.sequenceNumber = signed.sequenceNumber;
      chunk.minLedger = signed.minLedger;
      chunk.maxLedger = signed.maxLedger;
      chunk.minTime = signed.minTime;
      chunk.maxTime = signed.maxTime;
      chunk.requiresSignature = false;
      chunk.rejectionReason = undefined;
      chunk.errorMessage = undefined;
    }

    const precheck = validatePreconditions(
      {
        id: `${job.id}-chunk-${chunk.chunkIndex}`,
        scope: job.scope,
        action: "withdraw_many",
        sourceAccount: job.recipient,
        sequenceNumber: chunk.sequenceNumber,
        signedXdr: chunk.signedXdr,
        minLedger: chunk.minLedger,
        maxLedger: chunk.maxLedger,
        minTime: chunk.minTime,
        maxTime: chunk.maxTime,
        createdAt: job.createdAt,
        status: "queued",
      },
      currentSeq.toString(),
      ctx.currentLedger,
      ctx.currentTimeSeconds,
    );

    if (!precheck.valid) {
      chunk.status = "rejected";
      chunk.rejectionReason = precheck.reason;
      chunk.errorMessage = precheck.message;
      chunk.requiresSignature = true;
      continue;
    }

    chunk.status = "submitting";
    try {
      const res = await ctx.submitChunk(chunk);
      if (res.success) {
        chunk.status = "confirmed";
        chunk.txHash = res.txHash;
        chunk.outcomes = res.outcomes ?? remainingIds.map((streamId) => ({ streamId, status: "claimed" }));
        chunk.requiresSignature = false;
        chunk.rejectionReason = undefined;
        chunk.errorMessage = undefined;
        currentSeq = BigInt(chunk.sequenceNumber);

        for (const outcome of chunk.outcomes) {
          if (outcome.status === "claimed") {
            settledSet.add(outcome.streamId);
            if (outcome.asset && outcome.amount) {
              job.assetTotals[outcome.asset] = addDecimalStrings(
                job.assetTotals[outcome.asset] ?? "0",
                outcome.amount,
              );
            }
          } else if (outcome.status === "skipped") {
            settledSet.add(outcome.streamId);
            job.skippedStreams.push({
              streamId: outcome.streamId,
              reason: outcome.reason ?? "already_settled_or_zero",
            });
          }
        }
      } else {
        chunk.status = "rejected";
        chunk.errorMessage = res.error ?? "Chunk submission failed";
        chunk.requiresSignature = true;
      }
    } catch (err) {
      // Connectivity loss mid-queue: keep chunk queued for idempotent resume
      chunk.status = "queued";
      chunk.errorMessage = err instanceof Error ? err.message : String(err);
      encounteredDisconnect = true;
      break;
    }
  }

  job.settledStreamIds = Array.from(settledSet);
  job.updatedAt = Math.floor(Date.now() / 1000);

  const allConfirmed = job.chunks.every((c) => c.status === "confirmed");
  const anyConfirmed = job.chunks.some((c) => c.status === "confirmed");
  const anyRejectedOrNeedsSign = job.chunks.some(
    (c) => c.status === "rejected" || (c.status !== "confirmed" && c.requiresSignature),
  );

  if (allConfirmed) {
    job.status = "completed";
  } else if (encounteredDisconnect || anyConfirmed) {
    job.status = "partial";
  } else if (anyRejectedOrNeedsSign) {
    job.status = "needs_resign";
  } else {
    job.status = "queued";
  }

  saveClaimAllJobs(scope, jobs);
  return job;
}
