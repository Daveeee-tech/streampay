// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "@/lib/i18n/provider";
import TrustlineAssistant from "./TrustlineAssistant";
import type { AssistantDeps } from "@/lib/trustline-assistant";
import type { AccountLookup } from "@/lib/trustline";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ISSUER = Keypair.random().publicKey();
const USER = Keypair.random().publicKey();
const TESTNET = "Test SDF Network ; September 2015";
const PUBLIC = "Public Global Stellar Network ; September 2015";

const acct = (over: { line?: object | null; native?: string } = {}): AccountLookup => ({
  kind: "ok",
  account: {
    id: USER, sequence: "1", subentry_count: 0,
    balances: [
      { asset_type: "native", balance: over.native ?? "100.0000000" },
      ...(over.line === null || over.line === undefined && !("line" in over)
        ? []
        : [{ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ISSUER, balance: "0", limit: "1000", is_authorized: true, ...over.line }]),
    ],
  },
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: () => {} }) }));
const show = (node: React.ReactNode) => root.render(<LocaleProvider locale="en">{node}</LocaleProvider>);
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });
const text = () => container.textContent ?? "";
const click = (label: string) => act(() => {
  Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)!.click();
});

function mount(account: AccountLookup, over: Partial<AssistantDeps> = {}, network = TESTNET, sign = vi.fn(async () => "SIGNED")) {
  const deps: AssistantDeps = {
    readAssetName: async () => `USDC:${ISSUER}`,
    contractIdFor: () => "CTOKEN",
    fetchAccount: async () => account,
    buildChangeTrust: async () => "UNSIGNED",
    submit: vi.fn(async () => ({ ok: true as const })),
    ...over,
  };
  act(() =>
    show(
      <TrustlineAssistant token="CTOKEN" address={USER} walletNetwork={network} sign={sign} actionLabel="claim" deps={deps}
        poll={{ intervalMs: 1, timeoutMs: 5, sleep: async () => {} }} />
    )
  );
  return { deps, sign };
}

describe("TrustlineAssistant", () => {
  it("offers setup for a missing trustline with plain-language reserve copy", async () => {
    mount(acct({ line: null }));
    await flush();
    expect(text()).toContain("no trustline for USDC");
    expect(text()).toContain("0.5 XLM");
    expect(text()).toContain("Only the account owner");
    expect(text()).toContain("Create trustline in my wallet");
  });

  it("discloses the unlimited limit before the user confirms", async () => {
    mount(acct({ line: null }));
    await flush();
    expect(container.querySelector("[data-testid=trustline-unlimited]")?.textContent).toContain("no limit");
  });

  it("offers nothing for a spoofed token whose contract id is not the real SAC", async () => {
    mount(acct({ line: null }), { contractIdFor: () => "CREALSAC" });
    await flush();
    expect(text()).not.toContain("Create trustline");
  });

  it("renders nothing for native / Soroban-native assets", async () => {
    mount(acct({ line: null }), { readAssetName: async () => "native" });
    await flush();
    expect(container.textContent).toBe("");
  });

  it("explains an insufficient reserve before signing", async () => {
    mount(acct({ line: null, native: "1.0000000" }));
    await flush();
    expect(text()).toContain("enough spare XLM");
    expect((container.querySelector("button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("blocks on the wrong network and offers no setup", async () => {
    mount(acct({ line: null }), {}, PUBLIC);
    await flush();
    expect(text()).toContain("different network");
    expect(text()).not.toContain("Create trustline");
  });

  it("gives distinct unauthorized guidance with no setup button", async () => {
    mount(acct({ line: { is_authorized: false } }));
    await flush();
    expect(text()).toContain("issuer hasn't authorized");
    expect(text()).not.toContain("Create trustline");
  });

  it("gives distinct limit guidance", async () => {
    const d = { fetchAccount: async () => acct({ line: { limit: "5", balance: "0" } }) };
    act(() =>
      show(
        <TrustlineAssistant token="CTOKEN" address={USER} walletNetwork={TESTNET} sign={async () => "S"} actionLabel="claim"
          expectedStroops={100_000_000n}
          deps={{ readAssetName: async () => `USDC:${ISSUER}`, contractIdFor: () => "CTOKEN", buildChangeTrust: async () => "U", submit: async () => ({ ok: true }), ...d }} />
      )
    );
    await flush();
    expect(text()).toContain("limit is too low");
    expect(text()).toContain("5");
  });

  it("signs in the wallet, confirms, and does not auto-retry the action", async () => {
    let created = false;
    const { deps, sign } = mount(acct({ line: null }), {
      fetchAccount: async () => (created ? acct({ line: {} }) : acct({ line: null })),
      submit: vi.fn(async () => { created = true; return { ok: true as const }; }),
    });
    await flush();
    click("Create trustline in my wallet");
    await flush();
    expect(sign).toHaveBeenCalledWith("UNSIGNED");
    expect(deps.submit).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="trustline-ready"]')?.textContent).toContain("claim again");
  });

  it("returns cleanly when the wallet rejects", async () => {
    const { deps } = mount(acct({ line: null }), {}, TESTNET, vi.fn(async () => { throw new Error("User rejected"); }));
    await flush();
    click("Create trustline in my wallet");
    await flush();
    expect(text()).toContain("declined in your wallet");
    expect(deps.submit).not.toHaveBeenCalled();
  });

  it("shows still-pending when confirmation is not visible in time", async () => {
    mount(acct({ line: null }));
    await flush();
    click("Create trustline in my wallet");
    await flush();
    expect(text()).toContain("isn't visible yet");
  });
});
