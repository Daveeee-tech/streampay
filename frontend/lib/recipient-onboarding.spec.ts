import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dismissOnboarding,
  evaluateRecipientOnboarding,
  loadOnboardingState,
  reopenOnboarding,
} from "./recipient-onboarding";
import type { StreamView } from "./stellar";

const ADDR_A = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";
const ADDR_B = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
const SENDER = "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG";

function makeStream(overrides: Partial<StreamView> = {}): StreamView {
  return {
    id: "1",
    sender: SENDER,
    recipient: ADDR_A,
    token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    deposit: "1000",
    withdrawn: "0",
    startTime: 100,
    endTime: 200,
    cancelable: true,
    status: "Active",
    ...overrides,
  } as StreamView;
}

describe("recipient onboarding checklist (#841)", () => {
  const storage = new Map<string, string>();

  afterEach(() => {
    storage.clear();
    vi.unstubAllGlobals();
  });

  function stubStorage() {
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
  }

  it("detects real readiness state and hides for returning recipients who already claimed", () => {
    const unclaimed = evaluateRecipientOnboarding({
      address: ADDR_A,
      networkMismatch: null,
      probe: { accountFunded: true, balances: [{ asset_type: "native" }] },
      streams: [makeStream({ withdrawn: "0" })],
      nowSeconds: 125, // 250 of 1000 accrued by t=125
      persisted: { dismissed: false },
      networkLabel: "testnet",
    });
    expect(unclaimed.visible).toBe(true);
    expect(unclaimed.isReturningRecipient).toBe(false);
    expect(unclaimed.completedCount).toBe(5);
    expect(unclaimed.steps.find((s) => s.id === "first_claim")?.status).toBe("ready");

    const returning = evaluateRecipientOnboarding({
      address: ADDR_A,
      networkMismatch: null,
      probe: { accountFunded: true, balances: [{ asset_type: "native" }] },
      streams: [makeStream({ withdrawn: "250" })],
      nowSeconds: 150,
      persisted: { dismissed: false },
      networkLabel: "testnet",
    });
    expect(returning.isReturningRecipient).toBe(true);
    expect(returning.visible).toBe(false);
  });

  it("provides testnet faucet remedy when account is unfunded", () => {
    const evalUnfunded = evaluateRecipientOnboarding({
      address: ADDR_A,
      networkMismatch: null,
      probe: { accountFunded: false, balances: [] },
      streams: [],
      persisted: { dismissed: false },
      networkLabel: "testnet",
    });
    const fundedStep = evalUnfunded.steps.find((s) => s.id === "account_funded");
    expect(fundedStep?.status).toBe("blocked");
    expect(fundedStep?.remedyHref).toContain("friendbot.stellar.org");
  });

  it("persists dismiss and reopen per account independently", () => {
    stubStorage();
    dismissOnboarding(ADDR_A, "testnet");
    expect(loadOnboardingState(ADDR_A, "testnet").dismissed).toBe(true);
    expect(loadOnboardingState(ADDR_B, "testnet").dismissed).toBe(false);

    const reopened = reopenOnboarding(ADDR_A, "testnet");
    expect(reopened.dismissed).toBe(false);
    expect(reopened.reopened).toBe(true);
  });
});
