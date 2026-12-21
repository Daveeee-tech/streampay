import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  INITIAL_PHASE,
  checkTrustline,
  isRejection,
  pollForTrustline,
  reduce,
  runTrustlineSetup,
  type AssistantDeps,
  type Event,
  type Phase,
} from "./trustline-assistant";
import type { AccountLookup, TrustlineStatus } from "./trustline";

const ISSUER = Keypair.random().publicKey();
const USER = Keypair.random().publicKey();
const TOKEN = "CTOKEN";
const missing: Extract<TrustlineStatus, { kind: "missing" }> = {
  kind: "missing", code: "USDC", issuer: ISSUER, canAffordReserve: true, issuerAuthRequired: false,
};
const acct = (withLine: boolean, authorized = true, authRequired = false): AccountLookup => ({
  kind: "ok",
  account: {
    id: USER, sequence: "5", subentry_count: 0,
    flags: { auth_required: authRequired },
    balances: [
      { asset_type: "native", balance: "100.0000000" },
      ...(withLine
        ? [{ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER, balance: "0", limit: "9999", is_authorized: authorized }]
        : []),
    ],
  },
});

function deps(over: Partial<AssistantDeps> = {}): AssistantDeps {
  return {
    readAssetName: async () => `USDC:${ISSUER}`,
    contractIdFor: () => TOKEN,
    fetchAccount: async () => acct(false),
    buildChangeTrust: vi.fn(async () => "UNSIGNED"),
    submit: vi.fn(async () => ({ ok: true as const })),
    ...over,
  };
}

function run(d: AssistantDeps, sign: (x: string) => Promise<string>) {
  const events: Event[] = [];
  let phase: Phase = { kind: "status", status: missing };
  const done = runTrustlineSetup(d, {
    token: TOKEN, address: USER, status: missing, sign,
    dispatch: (e) => { events.push(e); phase = reduce(phase, e); },
    poll: { intervalMs: 1, timeoutMs: 5, sleep: async () => {} },
  });
  return { done, get phase() { return phase; }, events };
}

describe("checkTrustline", () => {
  it("detects a missing trustline and reads the issuer's auth flag", async () => {
    const d = deps({
      fetchAccount: async (a) => (a === ISSUER ? acct(false, true, true) : acct(false)),
    });
    expect(await checkTrustline(d, { token: TOKEN, address: USER })).toMatchObject({
      kind: "missing", issuerAuthRequired: true,
    });
  });
  it("never triggers for native / Soroban-native assets", async () => {
    for (const name of ["native", "Custom Token"]) {
      const s = await checkTrustline(deps({ readAssetName: async () => name }), { token: TOKEN, address: USER });
      expect(s.kind).toBe("not-applicable");
    }
  });
  it("does not trust a spoofed name: a contract that is not the real SAC is unverified", async () => {
    const d = deps({ contractIdFor: () => "CREALSAC" });
    expect(await checkTrustline(d, { token: "CSPOOF", address: USER })).toEqual({ kind: "unverified" });
  });
  it("is unverified when the SAC id cannot be derived", async () => {
    const d = deps({ contractIdFor: () => { throw new Error("bad"); } });
    expect(await checkTrustline(d, { token: TOKEN, address: USER })).toEqual({ kind: "unverified" });
  });
  it("is unverified (not blocking) when reads fail", async () => {
    const s = await checkTrustline(deps({ fetchAccount: async () => { throw new Error("x"); } }), { token: TOKEN, address: USER });
    expect(s.kind).toBe("unverified");
  });
});

describe("pollForTrustline", () => {
  it("returns once the trustline appears", async () => {
    const reads = [{ kind: "unverified" }, missing, { kind: "ok", code: "USDC", issuer: ISSUER }] as TrustlineStatus[];
    let i = 0;
    const r = await pollForTrustline(async () => reads[i++], { intervalMs: 1, timeoutMs: 1000, sleep: async () => {} });
    expect(r?.kind).toBe("ok");
    expect(i).toBe(3);
  });
  it("is bounded: gives up at the timeout", async () => {
    let t = 0;
    const read = vi.fn(async () => missing as TrustlineStatus);
    const r = await pollForTrustline(read, { intervalMs: 10, timeoutMs: 35, now: () => t, sleep: async (ms) => { t += ms; } });
    expect(r).toBeNull();
    expect(read.mock.calls.length).toBeLessThanOrEqual(5);
  });
});

describe("runTrustlineSetup", () => {
  it("signs, submits, confirms, and never resubmits anything", async () => {
    let created = false;
    const d = deps({
      fetchAccount: async (a) => (a === USER ? acct(created) : acct(false)),
      submit: vi.fn(async () => { created = true; return { ok: true as const }; }),
    });
    const sign = vi.fn(async () => "SIGNED");
    const r = run(d, sign);
    await r.done;
    expect(sign).toHaveBeenCalledWith("UNSIGNED");
    expect(d.submit).toHaveBeenCalledTimes(1);
    expect(r.phase).toMatchObject({ kind: "confirmed", status: { kind: "ok" } });
  });

  it("returns cleanly to the form when the wallet rejects", async () => {
    const d = deps();
    const r = run(d, async () => { throw new Error("User declined access"); });
    await r.done;
    expect(r.phase.kind).toBe("rejected");
    expect(d.submit).not.toHaveBeenCalled();
  });

  it("shows failure when submission is refused", async () => {
    const r = run(deps({ submit: async () => ({ ok: false, message: "tx_bad_seq" }) }), async () => "S");
    await r.done;
    expect(r.phase).toEqual({ kind: "failed", message: "tx_bad_seq" });
  });

  it("reports still-pending when the trustline never shows up in time", async () => {
    const r = run(deps(), async () => "S");
    await r.done;
    expect(r.phase.kind).toBe("still-pending");
  });

  it("surfaces issuer-authorization-required as unauthorized, without looping", async () => {
    let created = false;
    const d = deps({
      fetchAccount: async (a) => (a === USER ? acct(created, false) : acct(false, true, true)),
      submit: vi.fn(async () => { created = true; return { ok: true as const }; }),
    });
    const r = run(d, async () => "S");
    await r.done;
    expect(r.phase).toMatchObject({ kind: "confirmed", status: { kind: "unauthorized" } });
    expect(d.submit).toHaveBeenCalledTimes(1);
  });
});

describe("reduce", () => {
  it("blocks setup behind the wrong-network guard", () => {
    const p = reduce(INITIAL_PHASE, { type: "CHECK_DONE", status: missing, onWrongNetwork: true });
    expect(p.kind).toBe("wrong-network");
  });
  it("reflects a trustline created in another tab", () => {
    const p = reduce({ kind: "status", status: missing }, {
      type: "CHECK_DONE", status: { kind: "ok", code: "USDC", issuer: ISSUER }, onWrongNetwork: false,
    });
    expect(p.kind).toBe("confirmed");
  });
  it("a re-check never interrupts an in-flight signature", () => {
    const p: Phase = { kind: "awaiting-signature" };
    expect(reduce(p, { type: "CHECK_DONE", status: missing, onWrongNetwork: false })).toBe(p);
  });
  it("classifies wallet rejections", () => {
    expect(isRejection(new Error("User rejected the request"))).toBe(true);
    expect(isRejection(new Error("network down"))).toBe(false);
  });
});
