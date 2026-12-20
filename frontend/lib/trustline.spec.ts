import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  classifyTrustline,
  decimalToStroops,
  needsAssistant,
  parseAssetName,
  spendableStroops,
  type AccountLookup,
  type HorizonAccount,
} from "./trustline";

const ISSUER = Keypair.random().publicKey();
const USER = Keypair.random().publicKey();
const classic = parseAssetName(`USDC:${ISSUER}`);

const account = (over: Partial<HorizonAccount> = {}, extra: HorizonAccount["balances"] = []): AccountLookup => ({
  kind: "ok",
  account: {
    id: USER,
    sequence: "1",
    subentry_count: extra.length,
    balances: [...extra, { asset_type: "native", balance: "100.0000000", selling_liabilities: "0.0000000" }],
    ...over,
  },
});
const line = (over = {}) => ({
  asset_type: "credit_alphanum4",
  asset_code: "USDC",
  asset_issuer: ISSUER,
  balance: "10.0000000",
  limit: "1000.0000000",
  is_authorized: true,
  ...over,
});

describe("parseAssetName", () => {
  it("recognizes native, classic and Soroban-native assets", () => {
    expect(parseAssetName("native")).toEqual({ kind: "native" });
    expect(classic).toEqual({ kind: "classic", code: "USDC", issuer: ISSUER });
    expect(parseAssetName("My Soroban Token")).toEqual({ kind: "contract-token" });
    expect(parseAssetName(null)).toEqual({ kind: "unknown" });
  });
});

describe("classifyTrustline", () => {
  it("never triggers for native XLM or Soroban-native tokens", () => {
    for (const id of [parseAssetName("native"), parseAssetName("Some Token")]) {
      const s = classifyTrustline({ identity: id, account: { kind: "not-found" } });
      expect(s.kind).toBe("not-applicable");
      expect(needsAssistant(s)).toBe(false);
    }
  });

  it("detects a missing trustline and whether the reserve is affordable", () => {
    const s = classifyTrustline({ identity: classic, account: account(), issuerAuthRequired: true });
    expect(s).toMatchObject({ kind: "missing", code: "USDC", canAffordReserve: true, issuerAuthRequired: true });
    const poor = classifyTrustline({
      identity: classic,
      account: account({ balances: [{ asset_type: "native", balance: "1.0000000" }] }),
    });
    expect(poor).toMatchObject({ kind: "missing", canAffordReserve: false });
  });

  it("distinguishes unauthorized from missing", () => {
    const s = classifyTrustline({ identity: classic, account: account({}, [line({ is_authorized: false })]) });
    expect(s.kind).toBe("unauthorized");
  });

  it("flags a limit below the expected amount, with headroom", () => {
    const acct = account({}, [line({ limit: "12.0000000" })]);
    expect(classifyTrustline({ identity: classic, account: acct, expectedStroops: 50_000_000n })).toMatchObject({
      kind: "limit-too-low",
      headroom: 20_000_000n,
      needed: 50_000_000n,
    });
    expect(classifyTrustline({ identity: classic, account: acct, expectedStroops: 10_000_000n }).kind).toBe("ok");
    expect(classifyTrustline({ identity: classic, account: acct }).kind).toBe("ok");
  });

  it("reports ok, unfunded and unreadable accounts distinctly", () => {
    expect(classifyTrustline({ identity: classic, account: account({}, [line()]) }).kind).toBe("ok");
    expect(classifyTrustline({ identity: classic, account: { kind: "not-found" } }).kind).toBe("account-unfunded");
    expect(classifyTrustline({ identity: classic, account: { kind: "error" } }).kind).toBe("unverified");
    expect(classifyTrustline({ identity: { kind: "unknown" }, account: account() }).kind).toBe("unverified");
  });

  it("treats the issuer itself as always trusted", () => {
    const issuerAcct: AccountLookup = { kind: "ok", account: { id: ISSUER, sequence: "1", subentry_count: 0, balances: [] } };
    expect(classifyTrustline({ identity: classic, account: issuerAcct }).kind).toBe("ok");
  });
});

describe("stroop math", () => {
  it("parses decimals exactly", () => {
    expect(decimalToStroops("1.5")).toBe(15_000_000n);
    expect(decimalToStroops("0.0000001")).toBe(1n);
    expect(decimalToStroops(undefined)).toBe(0n);
  });
  it("applies reserves, sponsorship and liabilities", () => {
    const a = (account({ subentry_count: 2, num_sponsoring: 1, num_sponsored: 0 }) as { account: HorizonAccount }).account;
    // (2 + 2 + 1) * 0.5 = 2.5 XLM reserved of 100
    expect(spendableStroops(a)).toBe(975_000_000n);
  });
});
