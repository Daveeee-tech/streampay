// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

import FxSlippageGuardPanel from "./FxSlippageGuardPanel";
import OfframpRecoveryPanel from "./OfframpRecoveryPanel";
import TravelRulePanel from "./TravelRulePanel";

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

function inputValues(): string[] {
  return Array.from(container.querySelectorAll("input")).map(
    (input) => (input as HTMLInputElement).value
  );
}

describe("stream cash-out panels wired to real stream data", () => {
  it("FX guard takes send asset/amount from the stream, with no hard-coded quote", () => {
    act(() => {
      root.render(
        <FxSlippageGuardPanel
          streamId="42"
          sendAssetCode="USDC"
          sendAmount={123_456_789n}
        />
      );
    });
    expect(container.textContent).toContain("FX Slippage Guard");
    expect(container.textContent).toContain("42");
    const values = inputValues();
    expect(values).toContain("USDC");
    expect(values).toContain("123456789");
    // No fabricated preview/executable quote amounts.
    expect(values).not.toContain("920000000");
    expect(values).not.toContain("915400000");
    expect(container.textContent).toContain("No quote loaded yet");
  });

  it("off-ramp recovery panel is bound to the stream and explains failures", () => {
    act(() => {
      root.render(
        <OfframpRecoveryPanel
          streamId="42"
          assetCode="USDC"
          amount="12.5"
          streamWithdrawn={false}
        />
      );
    });
    expect(container.textContent).toContain("Anchor Off-Ramp Recovery");
    expect(container.textContent).toContain("42");
    expect(container.textContent).toContain("12.5 USDC");
    // No anchor configured in tests: labelled user-entered fallback only.
    expect(container.textContent).toContain("No anchor configured");
    expect(container.textContent).toContain("Source: user-entered");
  });

  it("travel-rule panel stays disabled by default with real stream defaults", () => {
    act(() => {
      root.render(
        <TravelRulePanel
          defaultStreamId="42"
          defaultAssetCode="USDC"
          defaultAmount="12.5"
        />
      );
    });
    expect(container.textContent).toContain(
      "Off-Chain Travel-Rule Metadata Exchange"
    );
    expect(container.textContent).toContain("Disabled by default");
    // Party fields are not collected while disabled.
    expect(container.textContent).not.toContain("Originator (Off-Chain Only)");
  });
});
