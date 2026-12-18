/**
 * Claim-all pre-flight (issue #839).
 *
 * Reads the recipient index, snapshots the stream ids into <=20-stream chunks
 * and estimates the claimable amount per asset before the first signature.
 * Settlement stays in `stellar.ts::claimWithdrawManyChunk`; the state machine
 * and persistence live in `claim-all.ts`.
 */

import {
  claimWithdrawManyChunk,
  fetchAssetMeta,
  listRecipientStreamIds,
  readAvailable,
  readStream,
  type WithdrawManyEntry,
} from "./stellar";
import {
  createClaimAllRun,
  dedupeStreamIds,
  type ClaimAllAsset,
  type ClaimAllRun,
} from "./claim-all";

const READ_CONCURRENCY = 6;

async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const runners = Array.from(
    { length: Math.min(Math.max(1, limit), Math.max(1, items.length)) },
    async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        await worker(items[index]);
      }
    }
  );
  await Promise.all(runners);
}

/**
 * Builds a claim-all run for `recipient`: all recipient stream ids (paged
 * <=50 at a time), chunked <=20 per transaction, plus per-asset estimates.
 * New streams appended to the index while the run is active are not added to
 * this snapshot; offsets stay stable because the index is append-only.
 */
export async function buildClaimAllRun(
  recipient: string,
  network: string
): Promise<ClaimAllRun> {
  const { ids, nextOffset } = await listRecipientStreamIds(recipient);
  const streamIds = dedupeStreamIds(ids);

  if (streamIds.length === 0) {
    return createClaimAllRun({
      address: recipient,
      network,
      streamIds: [],
      nextOffset,
      tokens: {},
      assets: [],
      estimates: [],
      incompleteEstimate: false,
    });
  }

  const tokens: Record<string, string> = {};
  const estimateByToken = new Map<string, bigint>();
  const uniqueTokens = new Set<string>();
  let incompleteEstimate = false;

  await mapWithConcurrency(streamIds, READ_CONCURRENCY, async (id) => {
    let token = "";
    try {
      const stream = await readStream(id);
      token = stream.token;
      if (token) {
        tokens[id] = token;
        uniqueTokens.add(token);
      }
    } catch {
      incompleteEstimate = true;
      return;
    }
    try {
      const available = await readAvailable(id);
      if (available > 0n) {
        estimateByToken.set(
          token,
          (estimateByToken.get(token) ?? 0n) + available
        );
      }
    } catch {
      incompleteEstimate = true;
    }
  });

  const assets: ClaimAllAsset[] = [];
  for (const token of uniqueTokens) {
    try {
      const meta = await fetchAssetMeta(token);
      assets.push({ token, code: meta.code, decimals: meta.decimals });
    } catch {
      assets.push({
        token,
        code:
          token.length > 8 ? `${token.slice(0, 4)}…${token.slice(-4)}` : token,
        decimals: 7,
      });
    }
  }

  const estimates = [...estimateByToken.entries()]
    .filter(([, amount]) => amount > 0n)
    .map(([token, amount]) => ({ token, amount: amount.toString() }));

  return createClaimAllRun({
    address: recipient,
    network,
    streamIds,
    nextOffset,
    tokens,
    assets,
    estimates,
    incompleteEstimate,
  });
}

/** Adapter matching `executeClaimAllRun`'s `settleChunk` callback. */
export async function settleClaimAllChunk(args: {
  recipient: string;
  streamIds: string[];
  signer: (xdr: string, network: string) => Promise<string>;
  onStage?: (stage: "signing" | "submitted", txHash?: string) => void;
}): Promise<{ txHash: string; entries: WithdrawManyEntry[] }> {
  return claimWithdrawManyChunk(
    args.recipient,
    args.streamIds,
    args.signer,
    { onStage: args.onStage }
  );
}
