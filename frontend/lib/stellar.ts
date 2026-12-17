/**
 * Minimal Soroban integration for StreamPay.
 *
 * Flow for every mutating call: build the contract operation → simulate
 * (validity + resource estimate) → wallet adapter signs → send → poll until
 * inclusion, then decode the contract's return value. Read-only calls
 * simulate and decode the return value without signing.
 *
 * Signing is injected via a `signer` callback — callers obtain this from
 * `useWallet().signTransaction` so the signing path is wallet-agnostic.
 */
import {
  Account,
  nativeToScVal,
  Networks,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  Contract,
  xdr,
} from "@stellar/stellar-sdk";
/** Injected signing callback type — matches WalletAdapter.signTransaction. */
export type TxSigner = (txXdr: string, network: string) => Promise<string>;
import type { BatchStreamEntry } from "./batch";
import { validateBatchSelection } from "./withdrawal";
import {
  globalFrontendTracer,
  registerTraceCorrelation,
} from "./telemetry.ts";
import { sanitizeAddress } from "./privacy.ts";
import {
  buildCancelStreamOperation,
  buildCreateStreamOperationForDays,
  buildWithdrawManyOperation,
  buildWithdrawOperation,
  buildWithdrawMaxOperation,
  i128,
  scAddr,
  u32,
  u64,
} from "./stellar-ops.ts";
import {
  buildCancelPayoutOperation,
  buildConfirmPayoutOperation,
  buildProposePayoutOperation,
  parseBindingView,
  type BindingView,
} from "./payout-binding.ts";

export const RPC_URL =
  process.env.NEXT_PUBLIC_SOROBAN_RPC_URL ||
  "https://soroban-testnet.stellar.org";
const NETWORK =
  process.env.NEXT_PUBLIC_NETWORK === "PUBLIC"
    ? Networks.PUBLIC
    : Networks.TESTNET;
const CONTRACT_ID = process.env.NEXT_PUBLIC_STREAMING_CONTRACT_ID || "";
const ADMIN_CONTRACT_ID =
  process.env.NEXT_PUBLIC_STREAM_ADMIN_CONTRACT_ID || "";

/** Deployed contract id — sponsors' signed intents are bound to it. */
export const STREAMING_CONTRACT_ID = CONTRACT_ID;

/** Deployed stream-admin contract id (#441): batch claims live there. */
export const STREAM_ADMIN_CONTRACT_ID = ADMIN_CONTRACT_ID;

function contract(): Contract {
  return new Contract(configuredContractId());
}

function configuredContractId(): string {
  if (!CONTRACT_ID) {
    throw new Error(
      "NEXT_PUBLIC_STREAMING_CONTRACT_ID is not set — deploy the contract and put its id in frontend/.env.local"
    );
  }
  return CONTRACT_ID;
}

function configuredAdminContractId(): string {
  if (!ADMIN_CONTRACT_ID) {
    throw new Error(
      "NEXT_PUBLIC_STREAM_ADMIN_CONTRACT_ID is not set — deploy the admin contract and put its id in frontend/.env.local"
    );
  }
  return ADMIN_CONTRACT_ID;
}

export interface StreamArgs {
  /**
   * Token contract id (`C…`), or the `native` sentinel for native XLM —
   * resolved through [`tokenContractId`] before any contract call.
   */
  token: string;
  recipient: string;
  /** Deposit in smallest token units (stroops for classic assets), as a string. */
  deposit: string;
  /** Stream length in days (start = now). */
  days: string;
  cancelable: boolean;
}

import type { StreamView } from "./pagination.ts";
import type { RateSegmentSnapshot } from "./accrual.ts";
export type { StreamView };

export interface AssetMeta {
  code: string;
  decimals: number;
}

/**
 * Network label for localStorage keys — stream ids are per-network facts and
 * must never leak between testnet and publicnet caches.
 */
export const NETWORK_LABEL = NETWORK === Networks.PUBLIC ? "public" : "testnet";

/**
 * Sentinel the create form submits for its "Native XLM" asset choice.
 * [`tokenContractId`] resolves it to the active network's Stellar Asset
 * Contract: on Soroban, native XLM moves through its SAC exactly like any
 * other SEP-41 token (CAP-46-6), so XLM streams need no wrapped asset.
 */
export const NATIVE_XLM = "native";

/**
 * Well-known SAC contract ids for native XLM, per network — the output of
 * `stellar contract id asset --network <net> --asset native`. The address is
 * derived from the network passphrase + asset, so it is stable per network.
 */
const NATIVE_XLM_SAC: Record<string, string> = {
  testnet: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  public: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA",
};

/**
 * Resolves the create form's asset choice to a token contract id:
 *
 * - `"native"` → the active network's native XLM Stellar Asset Contract
 *   (overridable with `NEXT_PUBLIC_NATIVE_XLM_CONTRACT_ID` for other
 *   networks),
 * - anything else → validated as a `C…` contract id and returned unchanged.
 *
 * Throws for a malformed contract id so a typo fails before a transaction is
 * built instead of surfacing as an opaque simulation error.
 */
export function tokenContractId(asset: string): string {
  if (asset !== NATIVE_XLM) {
    if (!StrKey.isValidContract(asset)) {
      throw new Error(
        `"${asset}" is not a token contract id (expected a C… address).`
      );
    }
    return asset;
  }
  const override = process.env.NEXT_PUBLIC_NATIVE_XLM_CONTRACT_ID;
  if (override) return override;
  const sac = NATIVE_XLM_SAC[NETWORK_LABEL];
  if (!sac) {
    throw new Error(`Native XLM contract id unknown on "${NETWORK_LABEL}".`);
  }
  return sac;
}

/**
 * True when an on-chain stream's `token` field is native XLM on the active
 * network (used to label streams in the UI).
 */
export function isNativeXlm(token: string): boolean {
  const override = process.env.NEXT_PUBLIC_NATIVE_XLM_CONTRACT_ID;
  return (
    token === NATIVE_XLM_SAC[NETWORK_LABEL] ||
    (Boolean(override) && token === override)
  );
}

/** Map a StreamError code (contract errors surface as `Error(Contract, #N)`). */
const STREAM_ERRORS: Record<number, string> = {
  1: "StreamNotFound",
  2: "NotStreamSender",
  3: "NotStreamRecipient",
  4: "StreamNotCancellable",
  5: "StreamNotActive",
  6: "StartTimeInPast",
  7: "InvalidTimeRange",
  8: "DurationTooLong",
  9: "ZeroAmount",
  10: "AmountExceedsAvailable",
  11: "MathOverflow",
  12: "NotAuthorized",
  13: "NothingToWithdraw",
  14: "FeeRateTooHigh",
  15: "NotGovernor",
  16: "NoPendingGovernor",
  17: "InsufficientTreasuryBalance",
  18: "IntentNotFound",
  19: "IntentNotPending",
  20: "IntentNotYetExecutable",
  21: "IntentExpired",
  22: "IntentNotCancellable",
  23: "InvalidScheduleParameters",
  24: "IntentParamsMismatch",
  25: "IntentNotExpired",
  26: "DepositTransferFailed",
  27: "TopUpTransferFailed",
  28: "RecipientPayoutFailed",
  29: "SenderRefundFailed",
  30: "TreasuryPayoutFailed",
  31: "PolicyAssetNotAllowed",
  32: "PolicyTimelockNotElapsed",
  33: "PolicyNoQueuedChange",
  34: "PolicyNotInitialized",
  35: "PolicyNoPendingHandoff",
  36: "ContractFrozen",
  37: "ContractNotFrozen",
  38: "NoPendingUpgrade",
  39: "TimelockNotExpired",
  40: "UpgradeDelayTooShort",
  41: "AlreadyMigrated",
  42: "PolicyRateBelowFloor",
  43: "PolicyRateAboveCeiling",
  44: "PolicyDurationBelowFloor",
  45: "PolicyDurationAboveCeiling",
  46: "PolicyDepositBelowFloor",
  47: "BatchEmpty",
  48: "BatchTooLarge",
  49: "SponsorNotFound",
  50: "SponsorInactive",
  51: "BeneficiaryNotEnrolled",
  52: "ClaimExpired",
  53: "ClaimNonceReplay",
  54: "SponsorBudgetExceeded",
  55: "BeneficiaryBudgetExceeded",
};

/** Rewrites raw simulation/tx error text into a readable StreamError name. */
export function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const m = message.match(/Error\(Contract, #(\d+)\)/);
  if (m) {
    const name = STREAM_ERRORS[Number(m[1])];
    return name
      ? `Contract rejected the call: ${name} (#${m[1]})`
      : `Contract error #${m[1]}`;
  }
  return message;
}

/** The ed25519 all-zero key: a syntactically valid source for simulations. */
const DUMMY_SOURCE = new Account(
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  "0"
);

/**
 * Builds, simulates, adapter-signs, sends and polls a mutating contract
 * operation. Resolves with the contract method's decoded return value.
 *
 * @param signer Injected signing callback from the active WalletAdapter.
 */
async function send<T>(
  source: string,
  operation: xdr.Operation,
  decode: (v: xdr.ScVal) => T,
  signer: TxSigner
): Promise<T> {
  const { result } = await sendWithTx(source, operation, decode, signer);
  return result;
}

interface SendPhaseHooks {
  /** Called immediately before the wallet adapter is asked to sign. */
  onSign?: () => void;
  /** Called once the signed transaction was accepted for submission. */
  onSubmitted?: (txHash: string) => void;
}

async function sendWithTx<T>(
  source: string,
  operation: xdr.Operation,
  decode: (v: xdr.ScVal) => T,
  signer: TxSigner,
  hooks?: SendPhaseHooks
): Promise<{ result: T; txHash: string }> {
  const server = new rpc.Server(RPC_URL);
  const account = await server.getAccount(source);
  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: NETWORK,
  })
    .addOperation(operation)
    .setTimeout(60)
    .build();

  // 1. Simulate: catches contract errors early and assembles Soroban tx data.
  const simulated = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulated)) {
    throw new Error(`Simulation failed: ${simulated.error}`);
  }
  const ready = rpc.assembleTransaction(tx, simulated).build();

  // 2. Sign via the injected adapter (Freighter, Albedo, …).
  hooks?.onSign?.();
  const signedTxXdr = await signer(ready.toXDR(), NETWORK);
  const signed = TransactionBuilder.fromXDR(signedTxXdr, NETWORK);

  // 3. Send and poll for inclusion.
  const sent = await server.sendTransaction(signed);
  if (sent.status === "ERROR") {
    throw new Error(`Submit failed: ${JSON.stringify(sent.errorResult)}`);
  }
  hooks?.onSubmitted?.(sent.hash);

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const res = await server.getTransaction(sent.hash);
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction failed: ${JSON.stringify(res.resultXdr)}`);
    }
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      const successful = res as { returnValue: xdr.ScVal };
      return { result: decode(successful.returnValue), txHash: sent.hash };
    }
    // PENDING / DUPLICATE / TRY_AGAIN_LATER — keep polling.
  }
  throw new Error("Timed out waiting for transaction inclusion");
}

/** Reads `allowance(from → spender)` from a SEP-41 token (read-only). */
async function readAllowance(
  token: string,
  from: string,
  spender: string
): Promise<bigint | null> {
  const retval = await simulateRead(token, "allowance", [
    scAddr(from),
    scAddr(spender),
  ]);
  if (!retval) return null;
  try {
    return BigInt(scValToNative(retval) as bigint);
  } catch {
    return null;
  }
}

/**
 * Makes sure the streaming contract may pull `amount` of `token` from
 * `sender` before a create/top-up is simulated. SAC allowances are exact and
 * decrease with every pull, so this signs a `token.approve` transaction via
 * the active wallet adapter **only when the current allowance is short**.
 *
 * A token that does not answer `allowance` (not SEP-41 shaped) or an RPC
 * hiccup returns without approving: the contract call that follows then
 * surfaces its own typed error (`DepositTransferFailed` / …).
 */
async function ensureAllowance(
  sender: string,
  token: string,
  amount: string,
  signer: TxSigner
): Promise<void> {
  const current = await readAllowance(token, sender, CONTRACT_ID);
  if (current === null || current >= BigInt(amount)) return;

  const server = new rpc.Server(RPC_URL);
  const { sequence } = await server.getLatestLedger();
  // ~10 days of headroom at ~5 s/ledger; the pull happens in the very next
  // transaction.
  const liveUntilLedger = sequence + 172_800;
  await send(
    sender,
    new Contract(token).call(
      "approve",
      scAddr(sender),
      scAddr(CONTRACT_ID),
      i128(amount),
      u32(liveUntilLedger)
    ),
    () => undefined,
    signer
  );
}

export async function createStream(
  sender: string,
  args: StreamArgs,
  signer: TxSigner
): Promise<bigint> {
  const token = tokenContractId(args.token); // "native" → the network's XLM SAC
  const start = BigInt(Math.floor(Date.now() / 1000) + 1);
  // The contract pulls the deposit through a token allowance — make sure it
  // is in place before simulation (one extra wallet signature on the first
  // stream with a given asset).
  await ensureAllowance(sender, token, args.deposit, signer);
  const op = buildCreateStreamOperationForDays(
    CONTRACT_ID,
    sender,
    args.recipient,
    token,
    args.deposit,
    start,
    args.days,
    args.cancelable
  );
  // create_stream returns the new stream id (u64).
  return send(sender, op, (v) => BigInt(scValToNative(v) as bigint), signer);
}

/** Creates a payroll batch with a single contract invocation. */
export async function createStreams(
  sender: string,
  token: string,
  entries: BatchStreamEntry[],
  cancelable: boolean,
  signer: TxSigner
): Promise<bigint[]> {
  if (entries.length === 0) {
    throw new Error("Add at least one stream to the batch.");
  }

  const start = BigInt(Math.floor(Date.now() / 1000) + 1);
  const inputs = entries.map((entry) => {
    const duration = BigInt(entry.duration);
    const end = start + duration;
    if (end > (1n << 64n) - 1n) {
      throw new Error("A batch stream end time exceeds the u64 time limit.");
    }

    const fields = [
      ["cancelable", nativeToScVal(cancelable)],
      ["deposit_amount", i128(entry.deposit)],
      ["end_time", u64(end)],
      ["recipient", scAddr(entry.recipient)],
      ["start_time", u64(start)],
      ["token", scAddr(token)],
    ] as const;
    return xdr.ScVal.scvMap(
      fields.map(
        ([name, value]) =>
          new xdr.ScMapEntry({
            key: xdr.ScVal.scvSymbol(name),
            val: value,
          })
      )
    );
  });
  const op = contract().call(
    "create_streams",
    scAddr(sender),
    xdr.ScVal.scvVec(inputs)
  );
  return send(
    sender,
    op,
    (v) => {
      const decoded = scValToNative(v);
      if (!Array.isArray(decoded)) {
        throw new Error("Contract returned an invalid stream id list.");
      }
      return decoded.map((id) => BigInt(id));
    },
    signer
  );
}

export async function withdrawFromStream(
  recipient: string,
  streamId: string,
  amount: string,
  signer: TxSigner
): Promise<void> {
  return globalFrontendTracer.withSpan(
    "browser.claim_click",
    async (span) => {
      span.setAttributes({
        "user.action": "withdraw",
        "stream.id": streamId,
        "recipient.address": sanitizeAddress(recipient),
      });

      const { result, txHash } = await sendWithTx(
        recipient,
        buildWithdrawOperation(CONTRACT_ID, streamId, amount),
        () => undefined,
        signer
      );

      if (txHash) {
        span.setAttribute("soroban.tx_hash", txHash);
        registerTraceCorrelation(txHash, span.context, streamId);
      }

      return result;
    },
    { kind: "CLIENT" }
  );
}

/**
 * Claims the full accrued balance in one atomic call (`withdraw_max`),
 * returning the amount paid (smallest token units).
 */
export async function withdrawMaxFromStream(
  recipient: string,
  streamId: string,
  signer: TxSigner
): Promise<bigint> {
  return globalFrontendTracer.withSpan(
    "browser.claim_click",
    async (span) => {
      span.setAttributes({
        "user.action": "claim_max",
        "stream.id": streamId,
        "recipient.address": sanitizeAddress(recipient),
      });

      const { result, txHash } = await sendWithTx(
        recipient,
        contract().call("withdraw_max", u64(streamId)),
        (v) => BigInt(scValToNative(v) as bigint),
        signer
      );

      if (txHash) {
        span.setAttribute("soroban.tx_hash", txHash);
        registerTraceCorrelation(txHash, span.context, streamId);
      }

      return result;
    },
    { kind: "CLIENT" }
  );
}

export interface AssetTransfer {
  token: string;
  amount: bigint;
}

export interface ClaimFailure {
  streamId: string;
  errorCode: number;
}

export interface WithdrawAllResult {
  transfers: AssetTransfer[];
  successfulStreamIds: string[];
  failedStreams: ClaimFailure[];
  nextOffset: number | null;
}

/** One entry of an admin `withdraw_many` result, in request order. */
export interface WithdrawManyEntry {
  streamId: string;
  amount: bigint;
  /** `0` once the entry settled, otherwise the `StreamError` code that skipped it. */
  code: number;
}

export function decodeWithdrawManyEntries(v: xdr.ScVal): WithdrawManyEntry[] {
  const native = scValToNative(v) as Array<{
    stream_id?: unknown;
    amount?: unknown;
    code?: unknown;
  }>;
  if (!Array.isArray(native)) return [];
  return native.map((e) => ({
    streamId: String(e.stream_id),
    amount: BigInt(e.amount as bigint | number | string),
    code: Number(e.code),
  }));
}

/** The admin contract settles at most this many streams per `withdraw_many` call. */
export const MAX_WITHDRAW_BATCH = 20;

/** The core index returns at most this many ids per page. */
export { MAX_PAGE_SIZE };

/** Phase of one claim-all chunk transaction. */
export type ClaimAllChunkPhase =
  | "pending"
  | "signing"
  | "submitted"
  | "confirmed"
  | "failed";

/** Why a claim-all chunk could not be confirmed. */
export type ClaimAllErrorKind =
  | "rejected"
  | "rpc"
  | "contract"
  | "accountChanged"
  | "disconnected"
  | "interrupted"
  | "unknown";

export interface ClaimAllChunkErrorInfo {
  kind: ClaimAllErrorKind;
  message: string;
}

/** Progress event emitted for every phase of every `withdraw_many` chunk. */
export interface ClaimAllChunkProgress {
  chunkIndex: number;
  totalChunks: number;
  streamIds: string[];
  phase: ClaimAllChunkPhase;
  entries?: WithdrawManyEntry[];
  txHash?: string;
  error?: ClaimAllChunkErrorInfo;
}

/** Result of paging the recipient's stream ids through the core index. */
export interface ClaimAllPage {
  ids: string[];
  nextOffset: number | null;
}

/**
 * Pages the recipient's stream ids through the core `recipient_streams` view.
 * The index is append-only, so walking offset forward picks up streams created
 * while the previous page was being read without shifting existing slots.
 */
export async function fetchRecipientStreamIds(
  recipient: string,
  pageBounds?: { offset: number; limit: number }
): Promise<ClaimAllPage> {
  const startOffset = pageBounds?.offset ?? 0;
  const limit = pageBounds?.limit;
  const ids: string[] = [];
  const seen = new Set<string>();
  let offset = startOffset;
  let consumed = 0;
  for (;;) {
    const remaining = limit === undefined ? MAX_PAGE_SIZE : limit - consumed;
    if (remaining <= 0) break;
    const page = await readStreamIdsPage(
      "recipient_streams",
      recipient,
      offset
    );
    const take = page.slice(0, remaining);
    for (const id of take) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    consumed += take.length;
    offset += take.length;
    if (page.length < MAX_PAGE_SIZE || take.length === 0) break;
  }
  const exhausted = limit === undefined || consumed < limit;
  return {
    ids,
    nextOffset: exhausted ? null : startOffset + consumed,
  };
}

/** Classifies a claim-all failure so the UI can show the right recovery path. */
export function classifyClaimError(err: unknown): ClaimAllChunkErrorInfo {
  const message = err instanceof Error ? err.message : String(err);
  if (/reject|denied|declin|cancel|user abort/i.test(message)) {
    return { kind: "rejected", message };
  }
  if (/timed out|timeout|network|fetch|rpc|submit failed|503|502|429|connection/i.test(message)) {
    return { kind: "rpc", message };
  }
  if (/simulation failed|contract rejected|Error\(Contract/i.test(message)) {
    return { kind: "contract", message };
  }
  return { kind: "unknown", message };
}

/** Thrown when a claim-all chunk fails; the chunks before it still stand. */
export class ClaimAllChunkError extends Error {
  readonly chunkIndex: number;
  readonly kind: ClaimAllErrorKind;
  readonly retryable = true;

  constructor(
    chunkIndex: number,
    kind: ClaimAllErrorKind,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "ClaimAllChunkError";
    this.chunkIndex = chunkIndex;
    this.kind = kind;
  }
}

export interface ClaimAllRunOptions {
  /** Called for every chunk phase transition. */
  onProgress?: (event: ClaimAllChunkProgress) => void;
  /** Chunk indexes already confirmed in an earlier attempt (never resubmitted). */
  completedChunks?: number[];
  /** Explicit id list from a persisted plan; skips re-reading the index. */
  streamIds?: string[];
  /** Checked before each chunk and before signing; halts on a changed wallet. */
  accountGuard?: () => "ok" | "disconnected" | "accountChanged";
}

/** Settles one `withdraw_many` chunk against stream-admin, with phase hooks. */
export async function settleWithdrawManyChunk(
  recipient: string,
  chunk: string[],
  signer: TxSigner,
  hooks?: SendPhaseHooks
): Promise<{ entries: WithdrawManyEntry[]; txHash: string }> {
  const { result, txHash } = await sendWithTx(
    recipient,
    buildWithdrawManyOperation(
      configuredAdminContractId(),
      recipient,
      chunk,
      false
    ),
    decodeWithdrawManyEntries,
    signer,
    hooks
  );
  return { entries: result, txHash };
}

/**
 * Claims all accrued funds across all streams for a recipient.
 *
 * The core `withdraw_all` entrypoint was cut in #441 (it is what pushed the
 * core wasm over budget); the same outcome is replicated here: page the
 * recipient's stream ids through the core `recipient_streams` view, then
 * settle them in `withdraw_many` chunks of at most `MAX_WITHDRAW_BATCH`
 * against the stream-admin contract, non-strict so a stream that cannot
 * settle is reported per entry instead of reverting the chunk. Transfers
 * are aggregated per asset from each stream's token, so the result keeps
 * the shape `withdraw_all` used to return. One transaction per chunk — a
 * large portfolio therefore submits several transactions, where the old
 * single call settled everything atomically.
 *
 * `pageBounds` scopes the claim to one window of the recipient index:
 * `offset` is where paging starts, `limit` how many ids at most. Without
 * it the whole index is claimed. `nextOffset` is the offset to pass for
 * the following window, or `null` when the index is exhausted.
 */
export async function withdrawAllFromStreams(
  recipient: string,
  signer: TxSigner,
  pageBounds?: { offset: number; limit: number },
  options?: ClaimAllRunOptions
): Promise<WithdrawAllResult> {
  let nextOffset: number | null = null;
  let ids: string[];
  if (options?.streamIds) {
    ids = options.streamIds;
  } else {
    const page = await fetchRecipientStreamIds(recipient, pageBounds);
    ids = page.ids;
    nextOffset = page.nextOffset;
  }

  // Each stream's token, for per-asset aggregation of the settled amounts.
  // A stream that fails to read (archived, RPC hiccup) still settles — its
  // amount just cannot be attributed to an asset, so it is left out of
  // `transfers` while its id still counts as successful.
  const tokens = new Map<string, string>();
  await Promise.all(
    ids.map((id) =>
      readStream(id)
        .then((s) => tokens.set(id, s.token))
        .catch(() => undefined)
    )
  );

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += MAX_WITHDRAW_BATCH) {
    chunks.push(ids.slice(i, i + MAX_WITHDRAW_BATCH));
  }
  const completed = new Set(options?.completedChunks ?? []);
  const totalChunks = chunks.length;
  chunks.forEach((streamIds, chunkIndex) => {
    if (!completed.has(chunkIndex)) {
      options?.onProgress?.({
        chunkIndex,
        totalChunks,
        streamIds,
        phase: "pending",
      });
    }
  });

  const transfersByToken = new Map<string, bigint>();
  const successfulStreamIds: string[] = [];
  const failedStreams: ClaimFailure[] = [];
  for (let i = 0; i < chunks.length; i++) {
    if (completed.has(i)) continue;
    const chunk = chunks[i];
    const guard = options?.accountGuard?.() ?? "ok";
    if (guard !== "ok") {
      const message =
        guard === "disconnected"
          ? "Wallet disconnected before signing"
          : "Wallet account changed before signing";
      options?.onProgress?.({
        chunkIndex: i,
        totalChunks,
        streamIds: chunk,
        phase: "failed",
        error: { kind: guard, message },
      });
      throw new ClaimAllChunkError(i, guard, message);
    }
    options?.onProgress?.({
      chunkIndex: i,
      totalChunks,
      streamIds: chunk,
      phase: "signing",
    });
    let entries: WithdrawManyEntry[];
    let txHash: string;
    try {
      const settled = await settleWithdrawManyChunk(recipient, chunk, signer, {
        onSubmitted: (hash) => {
          options?.onProgress?.({
            chunkIndex: i,
            totalChunks,
            streamIds: chunk,
            phase: "submitted",
            txHash: hash,
          });
        },
      });
      entries = settled.entries;
      txHash = settled.txHash;
    } catch (err) {
      const info = classifyClaimError(err);
      options?.onProgress?.({
        chunkIndex: i,
        totalChunks,
        streamIds: chunk,
        phase: "failed",
        error: info,
      });
      throw new ClaimAllChunkError(i, info.kind, info.message, { cause: err });
    }
    options?.onProgress?.({
      chunkIndex: i,
      totalChunks,
      streamIds: chunk,
      phase: "confirmed",
      entries,
      txHash,
    });
    for (const entry of entries) {
      if (entry.code === 0) {
        successfulStreamIds.push(entry.streamId);
        const token = tokens.get(entry.streamId);
        if (token !== undefined && entry.amount > 0n) {
          transfersByToken.set(
            token,
            (transfersByToken.get(token) ?? 0n) + entry.amount
          );
        }
      } else {
        failedStreams.push({
          streamId: entry.streamId,
          errorCode: entry.code,
        });
      }
    }
  }

  return {
    transfers: [...transfersByToken.entries()].map(([token, amount]) => ({
      token,
      amount,
    })),
    successfulStreamIds,
    failedStreams,
    nextOffset,
  };
}

/**
 * A simulated, unsigned transaction ready to be signed and held. The claim
 * scheduler builds one of these, has Freighter sign it, and stores the
 * resulting envelope until it is worth submitting.
 */
export interface PreparedIntent {
  /** Base64 envelope XDR (unsigned). */
  xdr: string;
  /** Unix seconds after which the envelope is invalid (tx `maxTime`). */
  validUntil: number;
}

/**
 * Builds and simulates a `withdraw_max` claim and returns the assembled
 * transaction *without* signing it, so it can be stored and submitted later.
 * `validitySeconds` becomes the transaction's `maxTime` window — the hard
 * limit on how long a held signature stays usable.
 */
export async function prepareWithdrawMax(
  recipient: string,
  streamId: string,
  validitySeconds: number
): Promise<PreparedIntent> {
  const server = new rpc.Server(RPC_URL);
  const account = await server.getAccount(recipient);
  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: NETWORK,
  })
    .addOperation(buildWithdrawMaxOperation(configuredContractId(), streamId))
    .setTimeout(validitySeconds)
    .build();
  const simulated = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulated)) {
    throw new Error(`Simulation failed: ${simulated.error}`);
  }
  const ready = rpc.assembleTransaction(tx, simulated).build();
  const maxTime = ready.timeBounds?.maxTime;
  return {
    xdr: ready.toXDR(),
    validUntil: maxTime
      ? Number(maxTime)
      : Math.floor(Date.now() / 1000) + validitySeconds,
  };
}

/** Freighter-signs a prepared envelope, returning the signed XDR. */
export async function signPreparedIntent(xdr: string): Promise<string> {
  const { signTransaction } = await import("@stellar/freighter-api");
  const { signedTxXdr } = await signTransaction(xdr, {
    networkPassphrase: NETWORK,
  });
  return signedTxXdr;
}

/**
 * Submits a previously signed envelope and waits for inclusion. Resolves with
 * the transaction hash; throws on rejection or timeout.
 */
export async function submitSignedIntent(
  signedXdr: string
): Promise<{ hash: string }> {
  const server = new rpc.Server(RPC_URL);
  const signed = TransactionBuilder.fromXDR(signedXdr, NETWORK);
  const sent = await server.sendTransaction(signed);
  if (sent.status === "ERROR") {
    throw new Error(`Submit failed: ${JSON.stringify(sent.errorResult)}`);
  }
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const res = await server.getTransaction(sent.hash);
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction failed: ${JSON.stringify(res.resultXdr)}`);
    }
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { hash: sent.hash };
    }
  }
  throw new Error("Timed out waiting for transaction inclusion");
}

export interface ClaimReceipt {
  txHash: string;
  amount: bigint;
  streamId: string;
}

/**
 * Claims full accrued balance via `withdraw_max` and returns both transaction hash and amount paid.
 */
export async function claimStreamWithReceipt(
  recipient: string,
  streamId: string,
  signer: TxSigner
): Promise<ClaimReceipt> {
  const { result, txHash } = await sendWithTx(
    recipient,
    contract().call("withdraw_max", u64(streamId)),
    (v) => BigInt(scValToNative(v) as bigint),
    signer
  );
  return {
    txHash,
    amount: result,
    streamId,
  };
}

/**
 * One entry of a `withdraw_many` result, in the order it was requested.
 * The contract answers every id it was given, so `rows.length` equals the
 * request length and a skipped stream is still identifiable.
 */
export interface BatchClaimRow {
  streamId: string;
  /** Tokens delivered — `0n` for an entry that was skipped. */
  amount: bigint;
  /** False when the entry was skipped; `code` then says why. */
  settled: boolean;
  /** `0` when settled, otherwise the stable `StreamError` code that skipped it. */
  code: number;
}

export interface BatchClaimReceipt {
  txHash: string;
  rows: BatchClaimRow[];
  /** Sum of the settled amounts: what the recipient actually received. */
  total: bigint;
}

/**
 * Claims up to `MAX_WITHDRAW_BATCH` streams in a single transaction
 * (`withdraw_many`). Each entry settles through the same per-stream path as
 * [`claimStreamWithReceipt`](claimStreamWithReceipt), and a stream that cannot
 * pay is reported in the rows instead of failing the call — one exhausted or
 * cancelled stream no longer blocks the other nineteen.
 *
 * `signer` is the active wallet adapter's signing callback, exactly as on the
 * single-stream claims.
 *
 * `strict` mirrors the contract's all-or-nothing flag: with it set, the first
 * entry that cannot pay aborts the whole batch.
 */
export async function claimStreamsWithReceipt(
  recipient: string,
  streamIds: string[],
  signer: TxSigner,
  strict = false
): Promise<BatchClaimReceipt> {
  const selection = validateBatchSelection(streamIds);
  if (!selection.valid) {
    throw new Error(selection.error);
  }

  return globalFrontendTracer.withSpan(
    "browser.claim_click",
    async (span) => {
      span.setAttributes({
        "user.action": "claim_batch",
        "batch.size": streamIds.length,
        "recipient.address": sanitizeAddress(recipient),
      });

      const { result, txHash } = await sendWithTx(
        recipient,
        contract().call(
          "withdraw_many",
          scAddr(recipient),
          xdr.ScVal.scvVec(streamIds.map((id) => u64(id))),
          nativeToScVal(strict)
        ),
        (v) => {
          const decoded: unknown = scValToNative(v);
          if (!Array.isArray(decoded) || decoded.length !== streamIds.length) {
            throw new Error("Contract returned an invalid batch claim result.");
          }
          // Every entry decodes to the same map: the contract answers a skipped
          // stream with its numeric error code rather than an error *value*,
          // because `scValToNative` has no conversion for an ScVal carrying an
          // ScError — one skipped entry would otherwise fail the whole batch.
          return decoded.map((value) => {
            const row = value as { stream_id: bigint; amount: bigint; code: number };
            const code = Number(row.code);
            return {
              streamId: String(row.stream_id),
              amount: BigInt(row.amount),
              settled: code === 0,
              code,
            };
          });
        },
        signer
      );

      if (txHash) {
        span.setAttribute("soroban.tx_hash", txHash);
        // Correlated by transaction, not by stream: every event this call
        // publishes — the per-stream `Withdrawn` rows and the batch summary —
        // carries the same tx hash.
        registerTraceCorrelation(txHash, span.context);
      }

      return {
        txHash,
        rows: result,
        total: result.reduce((sum, row) => sum + row.amount, 0n),
      };
    },
    { kind: "CLIENT" }
  );
}

export async function topUpStream(
  sender: string,
  streamId: string,
  amount: string,
  signer: TxSigner
): Promise<void> {
  // Top-ups pull through the same token allowance as the deposit. If the
  // stream cannot be read, skip the pre-check and let `top_up` simulation
  // surface the contract's own error (e.g. StreamNotFound).
  const stream = await readStream(streamId).catch(() => null);
  if (stream) await ensureAllowance(sender, stream.token, amount, signer);
  await send(
    sender,
    contract().call("top_up", u64(streamId), i128(amount)),
    () => undefined,
    signer
  );
}

export async function cancelStream(
  caller: string,
  streamId: string,
  signer: TxSigner
): Promise<void> {
  await send(
    caller,
    buildCancelStreamOperation(CONTRACT_ID, caller, streamId),
    () => undefined,
    signer
  );
}

/** Read-only contract call on any contract: simulated, never signed. */
async function simulateRead(
  contractId: string,
  method: string,
  args: xdr.ScVal[]
): Promise<xdr.ScVal | null> {
  // Reads run on whichever contract the caller names (the streaming contract
  // or, for the allowance pre-check, a token).
  if (!contractId) return null;
  try {
    const server = new rpc.Server(RPC_URL);
    const tx = new TransactionBuilder(DUMMY_SOURCE, {
      fee: "100",
      networkPassphrase: NETWORK,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return null;
    return sim.result?.retval ?? null;
  } catch {
    return null;
  }
}

// In-memory per-session cache for token metadata (code & decimals)
const assetMetaCache = new Map<string, AssetMeta>();
const pendingMetaRequests = new Map<string, Promise<AssetMeta>>();

function getSessionStorageKey(token: string): string {
  return `streampay_asset_meta_${NETWORK_LABEL}_${token}`;
}

/**
 * Returns cached token metadata if already loaded in this session, or XLM defaults
 * for native streams. Returns null if not yet resolved.
 */
export function getCachedAssetMeta(token: string): AssetMeta | null {
  if (
    !token ||
    token === NATIVE_XLM ||
    token.toLowerCase() === "native" ||
    isNativeXlm(token)
  ) {
    return { code: "XLM", decimals: 7 };
  }
  if (assetMetaCache.has(token)) {
    return assetMetaCache.get(token)!;
  }
  if (typeof window !== "undefined" && window.sessionStorage) {
    try {
      const stored = window.sessionStorage.getItem(getSessionStorageKey(token));
      if (stored) {
        const parsed = JSON.parse(stored) as AssetMeta;
        if (
          parsed &&
          typeof parsed.code === "string" &&
          typeof parsed.decimals === "number"
        ) {
          assetMetaCache.set(token, parsed);
          return parsed;
        }
      }
    } catch {}
  }
  return null;
}

/**
 * Fetches asset metadata (code/decimals) for a token contract via Soroban RPC simulation.
 * Results are cached in-memory and in sessionStorage for the duration of the session.
 */
export async function fetchAssetMeta(token: string): Promise<AssetMeta> {
  if (
    !token ||
    token === NATIVE_XLM ||
    token.toLowerCase() === "native" ||
    isNativeXlm(token)
  ) {
    return { code: "XLM", decimals: 7 };
  }

  const cached = getCachedAssetMeta(token);
  if (cached) return cached;

  if (pendingMetaRequests.has(token)) {
    return pendingMetaRequests.get(token)!;
  }

  if (!StrKey.isValidContract(token)) {
    const fallback: AssetMeta = {
      code:
        token.length > 8
          ? `${token.slice(0, 4)}…${token.slice(-4)}`
          : token || "TOKEN",
      decimals: 7,
    };
    return fallback;
  }

  const req = (async (): Promise<AssetMeta> => {
    try {
      const [decimalsVal, symbolVal] = await Promise.all([
        simulateRead(token, "decimals", []).catch(() => null),
        simulateRead(token, "symbol", []).catch(() => null),
      ]);

      let decimals = 7;
      if (decimalsVal !== null) {
        try {
          const dec = scValToNative(decimalsVal);
          const num = typeof dec === "number" ? dec : Number(dec);
          if (Number.isFinite(num) && num >= 0 && num <= 36) {
            decimals = num;
          }
        } catch {
          decimals = 7;
        }
      }

      let code = "";
      if (symbolVal !== null) {
        try {
          const sym = scValToNative(symbolVal);
          if (typeof sym === "string" && sym.trim()) {
            code = sym.trim();
          } else if (
            sym !== null &&
            typeof sym === "object" &&
            "toString" in sym
          ) {
            const str = String(sym).trim();
            if (str) code = str;
          }
        } catch {}
      }

      if (!code) {
        const nameVal = await simulateRead(token, "name", []).catch(() => null);
        if (nameVal !== null) {
          try {
            const name = scValToNative(nameVal);
            if (typeof name === "string" && name.trim()) {
              code = name.trim();
            }
          } catch {}
        }
      }

      if (!code) {
        code =
          token.length > 8
            ? `${token.slice(0, 4)}…${token.slice(-4)}`
            : token || "TOKEN";
      }

      const meta: AssetMeta = { code, decimals };
      assetMetaCache.set(token, meta);

      if (typeof window !== "undefined" && window.sessionStorage) {
        try {
          window.sessionStorage.setItem(
            getSessionStorageKey(token),
            JSON.stringify(meta)
          );
        } catch {}
      }

      return meta;
    } catch {
      const fallback: AssetMeta = {
        code:
          token.length > 8
            ? `${token.slice(0, 4)}…${token.slice(-4)}`
            : token || "TOKEN",
        decimals: 7,
      };
      return fallback;
    } finally {
      pendingMetaRequests.delete(token);
    }
  })();

  pendingMetaRequests.set(token, req);
  return req;
}

export function clearAssetMetaCache(): void {
  assetMetaCache.clear();
  pendingMetaRequests.clear();
}

/** Read-only view of one stream. */
export async function readStream(streamId: string): Promise<StreamView> {
  const retval = await simulateRead(CONTRACT_ID, "get_stream", [u64(streamId)]);
  if (!retval) {
    throw new Error(`Stream #${streamId} not found or RPC unavailable`);
  }
  const raw = scValToNative(retval) as Record<string, unknown>;
  return {
    id: String(raw.id),
    sender: String(raw.sender),
    recipient: String(raw.recipient),
    token: String(raw.token),
    deposit: String(raw.deposit),
    withdrawn: String(raw.withdrawn),
    startTime: Number(raw.start_time),
    endTime: Number(raw.end_time),
    cancelable: Boolean(raw.cancelable),
    status: String(raw.status),
    useOracle: Boolean(raw.use_oracle),
  };
}

/** Accrued-but-unwithdrawn balance of a stream at the current ledger time. */
export async function readAvailable(streamId: string): Promise<bigint> {
  const retval = await simulateRead(CONTRACT_ID, "available", [u64(streamId)]);
  if (!retval) {
    throw new Error(`Stream #${streamId} not found or RPC unavailable`);
  }
  return BigInt(scValToNative(retval) as bigint);
}

/**
 * A stream's piecewise rate schedule (the `rate_segments` view). Empty for a
 * stream that was never renegotiated. `null` means the read failed (or the
 * deployed contract predates the view), so the caller must not assume the
 * single-window formula is the whole story — the live counter then falls back
 * to whatever reproduces the confirmed `available` read.
 */
export async function readRateSegments(
  streamId: string
): Promise<RateSegmentSnapshot[] | null> {
  const retval = await simulateRead(CONTRACT_ID, "rate_segments", [u64(streamId)]);
  if (!retval) return null;
  const raw = scValToNative(retval) as Array<Record<string, unknown>>;
  if (!Array.isArray(raw)) return null;
  return raw.map((segment) => ({
    startTime: Number(segment.start_time),
    endTime: Number(segment.end_time),
    allocation: BigInt(segment.allocation as bigint),
    basisSeconds: Number(segment.basis_seconds),
  }));
}

/**
 * The address that would receive the unstreamed remainder on cancel (issue
 * #204). Equal to the sender unless the claim was routed somewhere else, which
 * is why the UI compares the two rather than checking for a missing key.
 * `null` means the read failed, so a caller must not claim anything about it.
 */
export async function readRefundTarget(streamId: string): Promise<string | null> {
  const retval = await simulateRead(CONTRACT_ID, "refund_target", [u64(streamId)]);
  return retval ? String(scValToNative(retval)) : null;
}

const MAX_PAGE_SIZE = 50; // mirrors the contract's MAX_PAGE_SIZE

/**
 * Optional sponsorship configuration (issue #57).
 *
 * `SPONSOR_ADDRESS` names the sponsor whose budget the UI offers to the
 * recipient; `RELAY_URL` is the sponsor's operator endpoint that submits
 * sponsored claims. With no relay configured the UI keeps the self-paid path.
 */
export const SPONSOR_ADDRESS = process.env.NEXT_PUBLIC_SPONSOR_ADDRESS || "";
export const RELAY_URL = process.env.NEXT_PUBLIC_SPONSOR_RELAY_URL || "";

/** A sponsor's on-chain budget policy plus current window spend. */
export interface SponsorView {
  token: string;
  perPeriodLimit: string;
  perBeneficiaryLimit: string;
  windowSeconds: number;
  active: boolean;
  /** Spend window this counter covers. */
  spend: string;
  /** Units this sponsor can still absorb in the current window. */
  remaining: string;
}

function bytesScVal(hex: string) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return nativeToScVal(bytes, { type: "bytes" });
}

function toHex(v: unknown): string {
  if (typeof v === "string") return v;
  const arr = v as ArrayLike<number>;
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Reads a sponsor's budget, or null when the address is not a sponsor. */
export async function readSponsor(sponsor: string): Promise<SponsorView | null> {
  const cfgVal = await simulateRead(CONTRACT_ID, "get_sponsor", [scAddr(sponsor)]);
  if (!cfgVal) return null;
  const cfg = scValToNative(cfgVal) as Record<string, unknown> | null;
  if (!cfg) return null; // Option::None

  const spendVal = await simulateRead(CONTRACT_ID, "sponsor_period_spend", [
    scAddr(sponsor),
  ]);
  const spend = spendVal
    ? String((scValToNative(spendVal) as { spend: bigint }).spend)
    : "0";
  const perPeriod = BigInt(String(cfg.per_period_limit));
  const spent = BigInt(spend);
  return {
    token: String(cfg.token),
    perPeriodLimit: String(perPeriod),
    perBeneficiaryLimit: String(cfg.per_beneficiary_limit),
    windowSeconds: Number(cfg.window_seconds),
    active: Boolean(cfg.active),
    spend,
    remaining: (perPeriod - spent > 0n ? perPeriod - spent : 0n).toString(),
  };
}

/** The consent key a beneficiary has enrolled, as 32-byte hex, or null. */
export async function readBeneficiaryKey(
  beneficiary: string
): Promise<string | null> {
  const retval = await simulateRead(CONTRACT_ID, "get_beneficiary_public_key", [
    scAddr(beneficiary),
  ]);
  if (!retval) return null;
  const raw = scValToNative(retval) as unknown;
  if (raw === null || raw === undefined) return null;
  return toHex(raw);
}

/**
 * Enrolls `publicKeyHex` (32 raw bytes) as `beneficiary`'s consent key so a
 * sponsor can relay their claims. Requires the recipient's own signature, and
 * the recipient pays the fee for this one-time setup call.
 */
export async function enrollBeneficiary(
  beneficiary: string,
  publicKeyHex: string,
  signer: TxSigner
): Promise<void> {
  await send(
    beneficiary,
    contract().call("enroll_beneficiary", scAddr(beneficiary), bytesScVal(publicKeyHex)),
    () => undefined,
    signer
  );
}

/** One page of stream ids from an address index view (read-only). */
async function readStreamIdsPage(
  view: "recipient_streams" | "sender_streams",
  address: string,
  offset: number
): Promise<string[]> {
  const retval = await simulateRead(CONTRACT_ID, view, [
    scAddr(address),
    u32(offset),
    u32(MAX_PAGE_SIZE),
  ]);
  if (!retval) return [];
  const raw = scValToNative(retval) as bigint[];
  return (raw ?? []).map((id) => String(id));
}

/**
 * Discovers all streams for an address through the on-chain indexes,
 * following pagination until exhausted. `role` selects the index:
 * streams where the address receives funds ("recipient") or funds them
 * ("sender"). Streams that fail to read (archived, RPC hiccups) are skipped.
 */
export async function fetchStreamsFor(
  address: string,
  role: "recipient" | "sender"
): Promise<StreamView[]> {
  const view = role === "recipient" ? "recipient_streams" : "sender_streams";
  const ids: string[] = [];
  for (let offset = 0; ; offset += MAX_PAGE_SIZE) {
    const page = await readStreamIdsPage(view, address, offset);
    ids.push(...page);
    if (page.length < MAX_PAGE_SIZE) break;
  }
  const streams = await Promise.all(
    ids.map((id) => readStream(id).catch(() => null))
  );
  return streams.filter((s): s is StreamView => s !== null);
}

/** Fresh recipient streams, one id/read at a time so exports do not retain the portfolio. */
export async function* iterateRecipientStreams(
  address: string,
  signal?: AbortSignal
): AsyncGenerator<StreamView> {
  for (let offset = 0; ; offset += MAX_PAGE_SIZE) {
    signal?.throwIfAborted();
    const ids = await readStreamIdsPage("recipient_streams", address, offset);
    for (const id of ids) {
      signal?.throwIfAborted();
      yield await readStream(id);
    }
    if (ids.length < MAX_PAGE_SIZE) break;
  }
}

/** Empty means the immutable single-window schedule used by exact tax-lot replay. */
export async function readRateSegmentCount(streamId: string): Promise<number> {
  const retval = await simulateRead(CONTRACT_ID, "rate_segments", [u64(streamId)]);
  if (!retval) throw new Error(`Stream #${streamId} rate schedule is unavailable`);
  const raw = scValToNative(retval) as unknown[];
  return raw?.length ?? 0;
}

import {
  paginateStreamsByCursor,
  type CursorPaginationOptions,
  type PaginatedStreamsResponse,
} from "./pagination.ts";

export {
  paginateStreamsByCursor,
  type StreamRoleFilter,
  type StreamStatusFilter,
  type PaginationDirection,
  type CursorPaginationOptions,
  type PaginatedStreamsResponse,
} from "./pagination.ts";

/**
 * Discovers and paginates streams for any Stellar address across incoming
 * and outgoing indexes with stable cursor semantics.
 */
export async function fetchAddressStreamsPage(
  address: string,
  options: CursorPaginationOptions = {}
): Promise<PaginatedStreamsResponse> {
  const asOfTimestamp = Math.floor(Date.now() / 1000);
  const role = options.role || "all";

  let streams: StreamView[] = [];
  try {
    if (role === "incoming") {
      streams = await fetchStreamsFor(address, "recipient");
    } else if (role === "outgoing") {
      streams = await fetchStreamsFor(address, "sender");
    } else {
      const [asRecipient, asSender] = await Promise.all([
        fetchStreamsFor(address, "recipient").catch(() => []),
        fetchStreamsFor(address, "sender").catch(() => []),
      ]);
      const byId = new Map<string, StreamView>();
      for (const s of [...asRecipient, ...asSender]) {
        byId.set(s.id, s);
      }
      streams = [...byId.values()];
    }
  } catch {
    streams = [];
  }

  return paginateStreamsByCursor(streams, options, asOfTimestamp);
}

/**
 * Payout router contract (issue #80). Empty when the network has no router, in
 * which case the UI shows a "not configured" note and never calls it.
 */
export const PAYOUT_ROUTER_ID = process.env.NEXT_PUBLIC_PAYOUT_ROUTER_ID || "";

function configuredRouterId(): string {
  if (!PAYOUT_ROUTER_ID) {
    throw new Error("Payout routing is not configured on this network");
  }
  return PAYOUT_ROUTER_ID;
}

/**
 * The router's binding for a stream, or `null` when the router is not
 * configured or the read failed (callers must not claim anything then).
 */
export async function readPayoutBinding(
  streamId: string
): Promise<BindingView | null> {
  const retval = await simulateRead(PAYOUT_ROUTER_ID, "binding", [
    u64(streamId),
  ]);
  return retval ? parseBindingView(scValToNative(retval)) : null;
}

/** Proposes a payout address; resolves with `activates_at` (unix seconds). */
export async function proposePayoutBinding(
  recipient: string,
  streamId: string,
  payout: string,
  signer: TxSigner
): Promise<number> {
  return send(
    recipient,
    buildProposePayoutOperation(configuredRouterId(), streamId, payout),
    (v) => Number(scValToNative(v) as bigint),
    signer
  );
}

/** Confirms the pending payout address once the delay has passed. */
export async function confirmPayoutBinding(
  recipient: string,
  streamId: string,
  signer: TxSigner
): Promise<void> {
  await send(
    recipient,
    buildConfirmPayoutOperation(configuredRouterId(), streamId),
    () => undefined,
    signer
  );
}

/** Clears the pending and the active binding; claims land at the recipient. */
export async function cancelPayoutBinding(
  recipient: string,
  streamId: string,
  signer: TxSigner
): Promise<void> {
  await send(
    recipient,
    buildCancelPayoutOperation(configuredRouterId(), streamId),
    () => undefined,
    signer
  );
}
