// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import OfframpRulesSection from "./OfframpRulesSection";
import {
  EMPTY_OFFRAMP_STORE,
  initialRuleState,
  loadOfframpStore,
  saveOfframpStore,
  type OfframpRule,
} from "@/lib/offramp-rules";
import {
  createPromptClaimPreparer,
  type OfframpWiringDeps,
} from "@/lib/offramp-wiring";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OWNER = "GOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const T0 = 1_800_000_000;

const rule: OfframpRule = {
  id: "rule-1",
  ownerAddress: OWNER,
  scope: { kind: "stream", streamId: "42" },
  assetCode: "USDC",
  trigger: { kind: "threshold", threshold: 1000n },
  target: {
    anchorHomeDomain: "anchor.example.com",
    sellAsset: "stellar:USDC:GISSUER",
    buyAsset: "iso4217:NGN",
    countryCode: "NG",
  },
  minPerExecution: 100n,
  maxPerExecution: 600n,
  cooldownSeconds: 3600,
  expiresAt: null,
  enabled: true,
  dailyCap: null,
  weeklyCap: null,
  maxFeeShareBps: 500,
  authority: {
    id: "auth-1",
    kind: "signed-claim-intent",
    grantedAt: T0 - 86_400,
    expiresAt: null,
    streamId: "42",
    maxAmountPerExecution: null,
  },
  createdAt: T0 - 86_400,
  updatedAt: T0 - 86_400,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  saveOfframpStore("testnet", OWNER, {
    ...EMPTY_OFFRAMP_STORE,
    rules: [rule],
    states: { [rule.id]: initialRuleState(rule, T0) },
    auditLog: [],
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function buttonContaining(text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((candidate) =>
    candidate.textContent?.includes(text)
  );
  if (!found) throw new Error(`No button containing ${text}: ${container.textContent}`);
  return found;
}

describe("OfframpRulesSection", () => {
  it("mounts the panel, polls, prompts for a claim, and only then opens the anchor step", async () => {
    const initiate = vi.fn(async () => ({
      anchorTxId: "anchor-tx-1",
      interactiveUrl: "https://anchor.example.com/kyc/1",
      status: "interactive_customer_info_needed",
    }));
    const deps: Partial<OfframpWiringDeps> = {
      anchorClient: {
        checkHealth: vi.fn(async () => ({ healthy: true })),
        initiateWithdrawInteractive: initiate,
      },
      // No claimPreparer injected: the section's own prompt preparer must
      // stay prompt-required until the claim click below.
      observeAnchor: vi.fn(async () => ({ healthy: true, fixedFee: 10n })),
    };
    const onClaimAmount = vi.fn(async (amount: bigint) => {
      // The page's handler prompts the wallet; here it just records.
      expect(amount).toBe(600n);
    });
    const nowSeconds = () => T0 + 60;

    await act(async () => {
      root.render(
        <OfframpRulesSection
          streamId="42"
          address={OWNER}
          networkLabel="testnet"
          streamStatus="Active"
          available={5000n}
          withdrawn={0n}
          assetCode="USDC"
          assetDecimals={7}
          onClaimAmount={onClaimAmount}
          pollIntervalMs={60_000}
          deps={deps}
          nowSeconds={nowSeconds}
        />
      );
    });
    await flush();
    await flush();

    // Panel mounted with the persisted rule, polling produced a prompt.
    expect(container.textContent).toContain("Auto-off-ramp rules");
    expect(container.textContent).toContain("Action needed");
    expect(container.textContent).toContain("will not sign this for you");
    // Nothing signed or initiated before the user's click.
    expect(onClaimAmount).not.toHaveBeenCalled();
    expect(initiate).not.toHaveBeenCalled();

    const pending = loadOfframpStore("testnet", OWNER).states[rule.id].pending;
    expect(pending?.amount).toBe(600n);

    await act(async () => {
      buttonContaining("Claim 600 smallest units").click();
    });
    await flush();
    await flush();

    expect(onClaimAmount).toHaveBeenCalledTimes(1);
    expect(initiate).toHaveBeenCalledTimes(1);
    const link = container.querySelector<HTMLAnchorElement>(
      'a[href="https://anchor.example.com/kyc/1"]'
    );
    expect(link).not.toBeNull();
    expect(link?.target).toBe("_blank");
    expect(link?.rel).toContain("noopener");
    expect(container.textContent).toContain("hosted KYC/bank");
  });

  it("persists the kill switch toggle", async () => {
    const deps: OfframpWiringDeps = {
      anchorClient: {
        checkHealth: vi.fn(async () => ({ healthy: true })),
        initiateWithdrawInteractive: vi.fn(async () => ({
          anchorTxId: "x",
          status: "interactive_customer_info_needed",
        })),
      },
      claimPreparer: createPromptClaimPreparer({
        claimedIdempotencyKeys: () => new Set(),
      }),
      observeAnchor: vi.fn(async () => ({ healthy: true, fixedFee: 10n })),
    };
    const nowSeconds = () => T0 + 60;
    await act(async () => {
      root.render(
        <OfframpRulesSection
          streamId="42"
          address={OWNER}
          networkLabel="testnet"
          streamStatus="Active"
          available={10n}
          withdrawn={0n}
          assetCode="USDC"
          assetDecimals={7}
          onClaimAmount={async () => undefined}
          pollIntervalMs={60_000}
          deps={deps}
          nowSeconds={nowSeconds}
        />
      );
    });
    await flush();

    const killSwitch = container.querySelector<HTMLInputElement>(
      "#offramp-kill-switch"
    );
    expect(killSwitch).not.toBeNull();
    await act(async () => {
      killSwitch!.click();
    });
    expect(loadOfframpStore("testnet", OWNER).killSwitch).toBe(true);
  });
});
