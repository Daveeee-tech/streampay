/**
 * Trustline status for stream assets (issue #865).
 *
 * Stream assets are Soroban token contracts. A classic Stellar asset reaches
 * Soroban through its Stellar Asset Contract (SAC), whose `name()` is
 * `CODE:ISSUER` (or `native` for XLM). Anything else is a Soroban-native token
 * that has no trustlines. Only classic assets can have a trustline problem.
 *
 * This module is pure: no network, no SDK. Reads and signing live in
 * `trustline-chain.ts`; the guided flow lives in `trustline-assistant.ts`.
 * The app never holds keys: the user signs a `changeTrust` in their own wallet.
 */

/** Stellar base reserve: 0.5 XLM, in stroops (1 XLM = 10^7 stroops). */
export const BASE_RESERVE_STROOPS = 5_000_000n;
/** Headroom for the transaction fee on top of the new subentry's reserve. */
export const FEE_MARGIN_STROOPS = 10_000n;

export type AssetIdentity =
  | { kind: "native" }
  | { kind: "classic"; code: string; issuer: string }
  /** A Soroban-native token: no trustlines apply. */
  | { kind: "contract-token" }
  /** The contract could not be read. */
  | { kind: "unknown" };

const CLASSIC_NAME = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/;

/** Interprets a token contract's `name()` (see module doc). */
export function parseAssetName(name: string | null | undefined): AssetIdentity {
  if (name === null || name === undefined || name.trim() === "") return { kind: "unknown" };
  const trimmed = name.trim();
  if (trimmed === "native") return { kind: "native" };
  const m = CLASSIC_NAME.exec(trimmed);
  if (m) return { kind: "classic", code: m[1], issuer: m[2] };
  return { kind: "contract-token" };
}

/** The subset of a Horizon account the classifier needs. */
export interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  limit?: string;
  is_authorized?: boolean;
  selling_liabilities?: string;
}

export interface HorizonAccount {
  id: string;
  sequence: string;
  subentry_count: number;
  num_sponsoring?: number;
  num_sponsored?: number;
  balances: HorizonBalance[];
  flags?: { auth_required?: boolean };
}

export type AccountLookup =
  | { kind: "ok"; account: HorizonAccount }
  /** 404: the account does not exist on this network (unfunded). */
  | { kind: "not-found" }
  | { kind: "error" };

/** Parses a Horizon decimal ("12.3456789") into stroops without float error. */
export function decimalToStroops(value: string | undefined | null): bigint {
  if (!value) return 0n;
  const [whole, frac = ""] = value.split(".");
  if (!/^\d+$/.test(whole) || (frac !== "" && !/^\d+$/.test(frac))) return 0n;
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0").slice(0, 7));
}

/** XLM available to spend after the account's minimum balance and liabilities. */
export function spendableStroops(account: HorizonAccount): bigint {
  const native = account.balances.find((b) => b.asset_type === "native");
  if (!native) return 0n;
  const entries =
    2n +
    BigInt(account.subentry_count) +
    BigInt(account.num_sponsoring ?? 0) -
    BigInt(account.num_sponsored ?? 0);
  return (
    decimalToStroops(native.balance) -
    entries * BASE_RESERVE_STROOPS -
    decimalToStroops(native.selling_liabilities)
  );
}

export type TrustlineStatus =
  /** Native XLM or a Soroban-native token: the assistant never triggers. */
  | { kind: "not-applicable"; reason: "native" | "contract-token" }
  /** Could not read enough to say; never blocks the user. */
  | { kind: "unverified" }
  | { kind: "account-unfunded"; code: string }
  | {
      kind: "missing";
      code: string;
      issuer: string;
      /** False when the account cannot cover the new trustline's reserve. */
      canAffordReserve: boolean;
      /** True/false when known; null if the issuer could not be read. */
      issuerAuthRequired: boolean | null;
    }
  | { kind: "unauthorized"; code: string; issuer: string }
  | {
      kind: "limit-too-low";
      code: string;
      issuer: string;
      /** Room left under the limit, in stroops. */
      headroom: bigint;
      needed: bigint;
    }
  | { kind: "ok"; code: string; issuer: string };

export interface ClassifyInput {
  identity: AssetIdentity;
  account: AccountLookup;
  /** Issuer's `auth_required` flag; only consulted when the trustline is missing. */
  issuerAuthRequired?: boolean | null;
  /** Amount the user expects to receive, in stroops; null skips the limit check. */
  expectedStroops?: bigint | null;
}

export function classifyTrustline(input: ClassifyInput): TrustlineStatus {
  const { identity, account } = input;
  if (identity.kind === "native") return { kind: "not-applicable", reason: "native" };
  if (identity.kind === "contract-token") {
    return { kind: "not-applicable", reason: "contract-token" };
  }
  if (identity.kind === "unknown") return { kind: "unverified" };

  const { code, issuer } = identity;
  if (account.kind === "error") return { kind: "unverified" };
  if (account.kind === "not-found") return { kind: "account-unfunded", code };

  // The issuer holds the asset without a trustline.
  if (account.account.id === issuer) return { kind: "ok", code, issuer };

  const line = account.account.balances.find(
    (b) => b.asset_code === code && b.asset_issuer === issuer
  );
  if (!line) {
    return {
      kind: "missing",
      code,
      issuer,
      canAffordReserve:
        spendableStroops(account.account) >= BASE_RESERVE_STROOPS + FEE_MARGIN_STROOPS,
      issuerAuthRequired: input.issuerAuthRequired ?? null,
    };
  }
  if (line.is_authorized === false) return { kind: "unauthorized", code, issuer };

  const expected = input.expectedStroops ?? null;
  if (expected !== null && expected > 0n) {
    const headroom = decimalToStroops(line.limit) - decimalToStroops(line.balance);
    if (headroom < expected) {
      return { kind: "limit-too-low", code, issuer, headroom, needed: expected };
    }
  }
  return { kind: "ok", code, issuer };
}

/** Statuses where the trustline entry exists on the account. */
export function trustlineExists(status: TrustlineStatus): boolean {
  return status.kind === "ok" || status.kind === "unauthorized" || status.kind === "limit-too-low";
}

/** Statuses the assistant has something to say about. */
export function needsAssistant(status: TrustlineStatus): boolean {
  return (
    status.kind === "missing" ||
    status.kind === "unauthorized" ||
    status.kind === "limit-too-low" ||
    status.kind === "account-unfunded"
  );
}
