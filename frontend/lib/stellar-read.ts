import "server-only";

import { StrKey } from "@stellar/stellar-sdk";

import {
  Account,
  Address,
  nativeToScVal,
  Networks,
  rpc,
  scValToNative,
  TransactionBuilder,
  Contract,
  xdr,
} from "@stellar/stellar-sdk";
import type { StreamPolicyView, StreamView } from "@/lib/stream-types";
import {
  resolvePolicySource,
  type PolicyInput,
} from "@/lib/template-preflight";
import { isContractAddress, toMultisigView, type MultisigView } from "@/lib/multisig";
// The `StreamPolicy` shape comes from the generated event-schema registry
// (schemas/events/registry.json), shared with the indexer (issue #213).
import type { StreamPolicy } from "@/lib/generated/events";

const RPC_URL =
  process.env.NEXT_PUBLIC_SOROBAN_RPC_URL ||
  "https://soroban-testnet.stellar.org";
const NETWORK =
  process.env.NEXT_PUBLIC_NETWORK === "PUBLIC"
    ? Networks.PUBLIC
    : Networks.TESTNET;
const CONTRACT_ID = process.env.NEXT_PUBLIC_STREAMING_CONTRACT_ID || "";
const MAX_PAGE_SIZE = 50;

const DUMMY_SOURCE = new Account(
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  "0"
);

function contract(): Contract {
  if (!CONTRACT_ID) {
    throw new Error(
      "NEXT_PUBLIC_STREAMING_CONTRACT_ID is not set — deploy the contract and put its id in frontend/.env.local"
    );
  }
  return new Contract(CONTRACT_ID);
}

function scAddr(value: string) {
  return nativeToScVal(new Address(value), { type: "address" });
}

function u64(id: string | number | bigint) {
  return nativeToScVal(BigInt(id), { type: "u64" });
}

function u32(value: number) {
  return nativeToScVal(BigInt(value), { type: "u32" });
}

async function simulateRead(
  method: string,
  args: xdr.ScVal[]
): Promise<xdr.ScVal | null> {
  return simulateReadOn(contract(), method, args);
}

async function simulateReadOn(
  target: Contract,
  method: string,
  args: xdr.ScVal[]
): Promise<xdr.ScVal | null> {
  const server = new rpc.Server(RPC_URL);
  const transaction = new TransactionBuilder(DUMMY_SOURCE, {
    fee: "100",
    networkPassphrase: NETWORK,
  })
    .addOperation(target.call(method, ...args))
    .setTimeout(30)
    .build();
  const simulated = await server.simulateTransaction(transaction);
  if (rpc.Api.isSimulationError(simulated)) return null;
  return simulated.result?.retval ?? null;
}

function toStreamView(raw: Record<string, unknown>): StreamView {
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
  };
}

export async function readStream(streamId: string): Promise<StreamView> {
  const retval = await simulateRead("get_stream", [u64(streamId)]);
  if (!retval) {
    throw new Error(`Stream #${streamId} not found or RPC unavailable`);
  }
  return toStreamView(scValToNative(retval) as Record<string, unknown>);
}

/**
 * Absence-only read for route resolution: `null` means the contract returned
 * no value for this id, while a transport/RPC failure still throws. That keeps
 * an RPC outage from being rendered as a 404.
 */
export async function readStreamOptional(
  streamId: string
): Promise<StreamView | null> {
  const retval = await simulateRead("get_stream", [u64(streamId)]);
  if (!retval) return null;
  return toStreamView(scValToNative(retval) as Record<string, unknown>);
}

export async function readAvailable(streamId: string): Promise<bigint> {
  const retval = await simulateRead("available", [u64(streamId)]);
  if (!retval) {
    throw new Error(`Stream #${streamId} not found or RPC unavailable`);
  }
  return BigInt(scValToNative(retval) as bigint);
}

/** Serializable approved-template view (bigint fields as strings). */
export interface ApprovedTemplateView {
  id: number; version: number; token: string; durationSeconds: string;
  cancelable: boolean; useOracle: boolean; minDeposit: string; maxDeposit: string;
}

/**
 * Fresh onchain read of an approved template via `get_template(id, version)`
 * for submit-time locked-field verification (#789). `null` when the template
 * does not exist or the read fails — callers must fail closed, never fall
 * back to a draft's embedded copy. The contract has no deprecated flag:
 * a missing template is the deprecation/removal signal available onchain.
 */
export async function readApprovedTemplate(
  templateId: number, version: number
): Promise<ApprovedTemplateView | null> {
  try {
    const retval = await simulateReadStrict("get_template", [u32(templateId), u32(version)]);
    if (!retval) return null;
    const raw = scValToNative(retval) as Record<string, unknown> | null;
    if (!raw) return null;
    return {
      id: Number(raw.id), version: Number(raw.version), token: String(raw.token),
      durationSeconds: String(raw.duration), cancelable: Boolean(raw.cancelable),
      useOracle: Boolean(raw.use_oracle), minDeposit: String(raw.min_deposit),
      maxDeposit: String(raw.max_deposit),
    };
  } catch {
    return null;
  }
}

/** Serializable per-asset preflight facts; null = unverified, always blocks. */
export interface AssetPreflightView {
  assetAllowed: boolean | null;
  /** Sender balance in smallest units, as a string. */
  balance: string | null;
  /** Recipient trustline/authorization on the token contract. */
  trustline: boolean | null;
}

/**
 * Real preflight reads for one portfolio leg (#796): allowlist via
 * `policy_is_asset_allowed(token)`, sender balance via the token contract's
 * SEP-41 `balance(sender)`, recipient trustline via `authorized(recipient)`.
 * Each read fails closed to `null` independently. `token` must be a token
 * contract (C…) address; anything else is unverified across the board.
 */
export async function readAssetPreflight(
  token: string, sender: string, recipient: string
): Promise<AssetPreflightView> {
  const view: AssetPreflightView = { assetAllowed: null, balance: null, trustline: null };
  if (!StrKey.isValidContract(token.trim())) return view;
  try {
    const retval = await simulateReadStrict("policy_is_asset_allowed", [scAddr(token.trim())]);
    view.assetAllowed = retval ? Boolean(scValToNative(retval)) : null;
  } catch { /* stays null: unverified blocks */ }
  const tokenContract = new Contract(token.trim());
  try {
    const retval = await simulateReadOn(tokenContract, "balance", [scAddr(sender)]);
    view.balance = retval ? String(scValToNative(retval)) : null;
  } catch { /* stays null */ }
  try {
    const retval = await simulateReadOn(tokenContract, "authorized", [scAddr(recipient)]);
    view.trustline = retval ? Boolean(scValToNative(retval)) : null;
  } catch { /* stays null */ }
  return view;
}

/**
 * The storage layout version a stream record carries, or `null` when the
 * contract refused to read it: `stream_record_version` fails closed with
 * `SchemaVersionUnsupported` on a layout this build does not understand, and a
 * simulation error is exactly that signal. `scripts/migrate_audit.ts` walks the
 * same view over an address's indexes.
 */
export async function readStreamRecordVersion(streamId: string): Promise<number | null> {
  const retval = await simulateRead("stream_record_version", [u64(streamId)]);
  return retval ? Number(scValToNative(retval) as number) : null;
}

/**
 * The address that receives the unstreamed remainder on cancel (issue #204), or
 * `null` when the read failed. The contract returns the sender for an unrouted
 * stream, so callers compare against `stream.sender` instead of testing for an
 * absent key.
 */
export async function readRefundTarget(streamId: string): Promise<string | null> {
  const retval = await simulateRead("refund_target", [u64(streamId)]);
  return retval ? String(scValToNative(retval)) : null;
}

export async function fetchStreamIdsPage(
  address: string,
  role: "recipient" | "sender",
  offset: number
): Promise<{ ids: string[]; hasMore: boolean }> {
  const view = role === "recipient" ? "recipient_streams" : "sender_streams";
  const retval = await simulateRead(view, [
    scAddr(address),
    u32(offset),
    u32(MAX_PAGE_SIZE),
  ]);
  const ids = retval
    ? ((scValToNative(retval) as bigint[]) ?? []).map((id) => String(id))
    : [];
  return {
    ids,
    hasMore: ids.length === MAX_PAGE_SIZE,
  };
}

export async function readStreamPolicy(
  token?: string
): Promise<StreamPolicyView | null> {
  try {
    const arg = token
      ? nativeToScVal(new Address(token), { type: "address" })
      : nativeToScVal(null);
    const retval = await simulateRead("get_stream_policy", [arg]);
    if (!retval) return null;
    const raw = scValToNative(retval) as StreamPolicy | null;
    if (!raw) return null;
    return {
      minDeposit: String(raw.min_deposit),
      minDuration: Number(raw.min_duration),
      maxDuration: Number(raw.max_duration),
      minRate: String(raw.min_rate),
      maxRate: String(raw.max_rate),
    };
  } catch {
    return null;
  }
}
/**
 * Signer requirements of a multisig (`contracts/multisig`) at `address`, read
 * from its `config()` view. `null` for a non-contract address, a contract
 * that is not a multisig, or an RPC failure — the create form then shows its
 * generic contract-address note instead.
 */
export async function readMultisigConfig(
  address: string
): Promise<MultisigView | null> {
  if (!isContractAddress(address)) return null;
  try {
    const retval = await simulateReadOn(new Contract(address.trim()), "config", []);
    if (!retval) return null;
    return toMultisigView(scValToNative(retval), CONTRACT_ID);
  } catch {
    return null;
  }
}

function toPolicyView(raw: StreamPolicy | null): StreamPolicyView | null {
  if (!raw) return null;
  return {
    minDeposit: String(raw.min_deposit),
    minDuration: Number(raw.min_duration),
    maxDuration: Number(raw.max_duration),
    minRate: String(raw.min_rate),
    maxRate: String(raw.max_rate),
  };
}

/**
 * Policy inputs for template preflight (#793), fail-closed: unlike
 * `readStreamPolicy` (which returns null on any failure), an RPC or
 * simulation failure here yields `status: "unavailable"` so preflight
 * renders "cannot verify" instead of assuming permissive bounds. The
 * effective policy is resolved onchain by `get_stream_policy(token)`
 * (token-specific policy takes precedence over the global default). The
 * global default is read separately via `get_stream_policy(None)` so the
 * reported source is accurate: a policy that merely fell back to the
 * global default is labelled `"global"`, never `"token"`.
 */
export async function readTemplatePolicyInputs(
  token: string
): Promise<PolicyInput> {
  try {
    const policyRetval = await simulateReadStrict("get_stream_policy", [
      nativeToScVal(new Address(token), { type: "address" }),
    ]);
    const policy = toPolicyView(
      policyRetval
        ? (scValToNative(policyRetval) as StreamPolicy | null)
        : null
    );
    const globalRetval = await simulateReadStrict("get_stream_policy", [
      nativeToScVal(null),
    ]);
    const globalPolicy = toPolicyView(
      globalRetval
        ? (scValToNative(globalRetval) as StreamPolicy | null)
        : null
    );
    const allowedRetval = await simulateReadStrict("policy_is_asset_allowed", [
      scAddr(token),
    ]);
    return {
      status: "loaded",
      policy,
      assetAllowed: allowedRetval
        ? Boolean(scValToNative(allowedRetval))
        : null,
      source: resolvePolicySource(policy, globalPolicy),
      fetchedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      status: "unavailable",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Like `simulateRead`, but a simulation error throws instead of null. */
async function simulateReadStrict(
  method: string,
  args: xdr.ScVal[]
): Promise<xdr.ScVal | null> {
  const server = new rpc.Server(RPC_URL);
  const transaction = new TransactionBuilder(DUMMY_SOURCE, {
    fee: "100",
    networkPassphrase: NETWORK,
  })
    .addOperation(contract().call(method, ...args))
    .setTimeout(30)
    .build();
  const simulated = await server.simulateTransaction(transaction);
  if (rpc.Api.isSimulationError(simulated)) {
    throw new Error(`simulation of ${method} failed: ${simulated.error}`);
  }
  return simulated.result?.retval ?? null;
}


/** Read one bounded page of newest-first template history. */
export interface TemplateVersionHistoryEntry {
  id: number;
  version: number;
  token: string;
  durationSeconds: string;
  cancelable: boolean;
  useOracle: boolean;
  minDeposit: string;
  maxDeposit: string;
  createdAt: string;
}

export async function readTemplateVersionHistory(
  templateId: number,
  limit = 25,
  beforeVersion?: number
): Promise<{ latestVersion: number; entries: TemplateVersionHistoryEntry[]; gaps: number[] }> {
  if (!Number.isInteger(templateId) || templateId < 0) {
    throw new RangeError("Invalid template id");
  }
  if (beforeVersion !== undefined && (!Number.isSafeInteger(beforeVersion) || beforeVersion < 1)) {
    throw new RangeError("Invalid history cursor");
  }

  const bounded = Number.isFinite(limit)
    ? Math.max(1, Math.min(50, Math.floor(limit)))
    : 25;
  const latestRet = await simulateReadStrict("get_latest_template_version", [u32(templateId)]);
  if (!latestRet) return { latestVersion: 0, entries: [], gaps: [] };

  const latestRaw = scValToNative(latestRet);
  const latestVersion = Number(latestRaw);
  if (!Number.isSafeInteger(latestVersion) || latestVersion < 0) {
    throw new Error("Contract returned an invalid latest template version.");
  }

  const upper = beforeVersion === undefined
    ? latestVersion
    : Math.min(latestVersion, beforeVersion);
  const first = Math.max(1, upper - bounded + 1);
  const entries: TemplateVersionHistoryEntry[] = [];
  const gaps: number[] = [];

  for (let version = upper; version >= first; version--) {
    try {
      const retval = await simulateReadStrict("get_template", [u32(templateId), u32(version)]);
      if (!retval) {
        gaps.push(version);
        continue;
      }

      const raw = scValToNative(retval) as Record<string, unknown> | null;
      if (!raw || typeof raw !== "object") {
        gaps.push(version);
        continue;
      }

      const id = Number(raw.id);
      const returnedVersion = Number(raw.version);
      const duration = raw.duration;
      const createdAt = raw.created_at;
      const minDeposit = raw.min_deposit;
      const maxDeposit = raw.max_deposit;
      const integerLike = (value: unknown) =>
        typeof value === "bigint" ||
        (typeof value === "number" && Number.isSafeInteger(value)) ||
        (typeof value === "string" && /^\\d+$/.test(value));

      if (
        !Number.isSafeInteger(id) || id < 0 ||
        returnedVersion !== version ||
        typeof raw.token !== "string" || !raw.token ||
        !integerLike(duration) || !integerLike(createdAt) ||
        !integerLike(minDeposit) || !integerLike(maxDeposit) ||
        typeof raw.cancelable !== "boolean" ||
        typeof raw.use_oracle !== "boolean"
      ) {
        gaps.push(version);
        continue;
      }

      entries.push({
        id,
        version: returnedVersion,
        token: raw.token,
        durationSeconds: String(duration),
        cancelable: raw.cancelable,
        useOracle: raw.use_oracle,
        minDeposit: String(minDeposit),
        maxDeposit: String(maxDeposit),
        createdAt: String(createdAt),
      });
    } catch {
      gaps.push(version);
    }
  }

  return { latestVersion, entries, gaps };
}
