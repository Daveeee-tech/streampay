import {
  Account,
  Contract,
  Networks,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { STREAM_ADMIN_CONTRACT_ID } from "./stellar";

const RPC_URL =
  process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
const NETWORK =
  process.env.NEXT_PUBLIC_NETWORK === "PUBLIC" ? Networks.PUBLIC : Networks.TESTNET;
const DUMMY_SOURCE = new Account(
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  "0"
);

export type TemplateStatus = "Active" | "Deprecated" | "Superseded";

export interface TemplateRegistryEntry {
  templateId: number;
  version: number;
  status: TemplateStatus;
  supersededBy: number | null;
  deprecatedAt: bigint | null;
  reasonHash: string | null;
}

export interface TemplatePage {
  entries: TemplateRegistryEntry[];
  nextCursor: number | null;
}

function decodeEntry(raw: Record<string, unknown>): TemplateRegistryEntry {
  const rawStatus = raw.status;
  let status: TemplateStatus = "Active";
  if (typeof rawStatus === "string") {
    if (rawStatus === "Deprecated" || rawStatus === "Superseded" || rawStatus === "Active") {
      status = rawStatus;
    }
  } else if (Array.isArray(rawStatus) && typeof rawStatus[0] === "string") {
    const tag = rawStatus[0];
    if (tag === "Deprecated" || tag === "Superseded" || tag === "Active") {
      status = tag;
    }
  } else if (typeof rawStatus === "number") {
    status = rawStatus === 1 ? "Deprecated" : rawStatus === 2 ? "Superseded" : "Active";
  }

  return {
    templateId: Number(raw.template_id),
    version: Number(raw.version),
    status,
    supersededBy: raw.superseded_by != null ? Number(raw.superseded_by) : null,
    deprecatedAt: raw.deprecated_at != null ? BigInt(String(raw.deprecated_at)) : null,
    reasonHash:
      raw.reason_hash instanceof Uint8Array
        ? Buffer.from(raw.reason_hash).toString("hex")
        : raw.reason_hash != null
          ? String(raw.reason_hash)
          : null,
  };
}

async function readAdmin(method: string, args: xdr.ScVal[]): Promise<xdr.ScVal | null> {
  if (!STREAM_ADMIN_CONTRACT_ID) {
    throw new Error("NEXT_PUBLIC_STREAM_ADMIN_CONTRACT_ID is not set");
  }
  const server = new rpc.Server(RPC_URL);
  const contract = new Contract(STREAM_ADMIN_CONTRACT_ID);
  const tx = new TransactionBuilder(DUMMY_SOURCE, {
    fee: "100",
    networkPassphrase: NETWORK,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Template registry read failed (${method}): ${sim.error}`);
  }
  return sim.result?.retval ?? null;
}

/** Read-only consumption of template status from the on-chain admin registry. */
export async function getTemplateStatus(
  templateId: number,
  version: number
): Promise<TemplateRegistryEntry | null> {
  const retval = await readAdmin("get_template_status", [
    nativeToScVal(templateId, { type: "u32" }),
    nativeToScVal(version, { type: "u32" }),
  ]);
  if (!retval) return null;
  const decoded = scValToNative(retval) as Record<string, unknown> | null;
  return decoded ? decodeEntry(decoded) : null;
}

/** Paginated read-only enumeration of registered templates from the admin contract. */
export async function listTemplates(
  cursor = 0,
  limit = 20
): Promise<TemplatePage> {
  const retval = await readAdmin("list_templates", [
    nativeToScVal(cursor, { type: "u32" }),
    nativeToScVal(Math.min(50, Math.max(1, limit)), { type: "u32" }),
  ]);
  if (!retval) return { entries: [], nextCursor: null };
  const decoded = scValToNative(retval) as {
    entries?: Array<Record<string, unknown>>;
    next_cursor?: number | null;
  };
  return {
    entries: (decoded.entries ?? []).map(decodeEntry),
    nextCursor: decoded.next_cursor ?? null,
  };
}
