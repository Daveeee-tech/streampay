/**
 * Default chain I/O for the trustline assistant: Horizon account reads, the
 * Soroban `name()` read, `changeTrust` construction, and submission. Read-only
 * except `submit`, which only forwards a transaction the user signed in their
 * own wallet. Every function is injectable via `AssistantDeps` so tests never
 * touch the network.
 */
import {
  Account,
  Asset,
  Contract,
  Networks,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { AssistantDeps } from "./trustline-assistant";
import type { AccountLookup, HorizonAccount } from "./trustline";

const PUBLIC = process.env.NEXT_PUBLIC_NETWORK === "PUBLIC";
const PASSPHRASE = PUBLIC ? Networks.PUBLIC : Networks.TESTNET;
const RPC_URL =
  process.env.NEXT_PUBLIC_SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
export const HORIZON_URL =
  process.env.NEXT_PUBLIC_HORIZON_URL ||
  (PUBLIC ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org");

const DUMMY_SOURCE = new Account("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0");

export async function readAssetName(token: string): Promise<string | null> {
  try {
    const tx = new TransactionBuilder(DUMMY_SOURCE, { fee: "100", networkPassphrase: PASSPHRASE })
      .addOperation(new Contract(token).call("name"))
      .setTimeout(30)
      .build();
    const sim = await new rpc.Server(RPC_URL).simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim) || !sim.result) return null;
    const name = scValToNative(sim.result.retval);
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

/**
 * The Stellar Asset Contract id that really belongs to `CODE:ISSUER` on this
 * network. A token's self-reported `name()` can be spoofed by any contract, so
 * the contract id itself must match this derived id.
 */
export function contractIdFor(code: string, issuer: string): string {
  return new Asset(code, issuer).contractId(PASSPHRASE);
}

export async function fetchAccount(address: string): Promise<AccountLookup> {
  try {
    const res = await fetch(`${HORIZON_URL}/accounts/${encodeURIComponent(address)}`, {
      headers: { Accept: "application/json" },
    });
    if (res.status === 404) return { kind: "not-found" };
    if (!res.ok) return { kind: "error" };
    return { kind: "ok", account: (await res.json()) as HorizonAccount };
  } catch {
    return { kind: "error" };
  }
}

/** Unsigned changeTrust at the maximum limit, so the limit never blocks later. */
export async function buildChangeTrust(
  address: string,
  code: string,
  issuer: string
): Promise<string> {
  const lookup = await fetchAccount(address);
  if (lookup.kind !== "ok") throw new Error("Could not read your account to build the trustline.");
  const source = new Account(address, lookup.account.sequence);
  return new TransactionBuilder(source, { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) }))
    .setTimeout(180)
    .build()
    .toXDR();
}

export async function submit(
  signedXdr: string
): Promise<{ ok: true } | { ok: false; message: string }> {
  const tx = TransactionBuilder.fromXDR(signedXdr, PASSPHRASE);
  const sent = await new rpc.Server(RPC_URL).sendTransaction(tx);
  if (sent.status === "PENDING" || sent.status === "DUPLICATE") return { ok: true };
  return { ok: false, message: `The network did not accept the transaction (${sent.status}).` };
}

export const defaultDeps: AssistantDeps = { readAssetName, contractIdFor, fetchAccount, buildChangeTrust, submit };
