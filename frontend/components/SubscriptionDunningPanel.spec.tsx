// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SubscriptionDunningPanel, { formatCountdown } from "./SubscriptionDunningPanel";
import {
  deriveSubscriptionState,
  type SubscriptionInstance,
  type SubscriptionTemplatePreset,
} from "@/lib/subscription-templates";

// Period 30d, grace 7d, anchor 1_000_000, 1_000 units/period.
const DAY = 86_400n;
const preset: SubscriptionTemplatePreset = {
  id: 2, version: 1, label: "Monthly subscription",
  periodSeconds: 30n * DAY, minAmount: 500n, maxAmount: 2_000n,
  graceSeconds: 7n * DAY, renewalMode: "manual", cancelable: true, useOracle: false,
};
const ANCHOR = 1_000_000n;
const DUE = ANCHOR + 30n * DAY;

function instance(overrides: {
  deposit?: bigint; status?: "Active" | "Cancelled" | "Depleted";
} = {}): SubscriptionInstance {
  return {
    periodAmount: 1_000n,
    stream: {
      streamId: "42", sender: "GSENDER", recipient: "GRECIPIENT", token: "CTOKEN",
      deposit: overrides.deposit ?? 1_000n, withdrawn: 0n,
      startTime: ANCHOR, endTime: DUE,
      status: overrides.status ?? "Active", toppedUpTotal: 0n,
    },
  };
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function render(
  ledgerTime: bigint,
  inst: SubscriptionInstance = instance(),
  props: { audience?: "sender" | "recipient"; onRenew?: () => void } = {}
) {
  const derivation = deriveSubscriptionState(preset, inst, ledgerTime);
  act(() => {
    root.render(
      <SubscriptionDunningPanel
        derivation={derivation}
        presetLabel="Monthly subscription"
        {...props}
      />
    );
  });
  return derivation;
}

describe("SubscriptionDunningPanel", () => {
  it("active: shows next renewal due, amount, and signature copy", () => {
    render(ANCHOR + DAY, instance(), { onRenew: () => {} });
    expect(container.querySelector('[data-testid="subscription-state"]')?.textContent)
      .toContain("Active");
    expect(container.querySelector('[data-testid="next-renewal"]')?.textContent)
      .toContain("1000 base units for period 1");
    expect(container.querySelector('[data-testid="recipient-visible-status"]')?.textContent)
      .toContain("Recipient-visible status: Active");
    expect(container.textContent).toContain("Renewal requires sender signature");
    expect(container.textContent).toContain("never debited automatically");
    expect(container.querySelector('[data-testid="renew-button"]')?.textContent)
      .toContain("sender signature required");
  });

  it("grace: shows countdown, amount due, and lapse consequence", () => {
    render(DUE + 2n * DAY, instance(), { onRenew: () => {} });
    const panel = container.querySelector('[data-testid="subscription-dunning-panel"]');
    expect(panel?.getAttribute("data-state")).toBe("grace");
    const countdown = container.querySelector('[data-testid="grace-countdown"]')?.textContent;
    expect(countdown).toContain("Grace period ends in 5d 0h");
    expect(countdown).toContain("1000 base units still due for period 1");
    expect(container.textContent).toContain("subscription lapses");
    expect(container.textContent).toContain("Partial payments do not extend the deadline");
  });

  it("grace with partial payment: remaining amount and unchanged deadline", () => {
    render(DUE + DAY, instance({ deposit: 1_400n }), { onRenew: () => {} });
    const countdown = container.querySelector('[data-testid="grace-countdown"]')?.textContent;
    expect(countdown).toContain("600 base units still due");
    expect(countdown).toContain("400 base units already paid");
    expect(countdown).toContain("Grace period ends in 6d 0h");
  });

  it("lapsed: shows lapse detail and reactivation requires sender signature", () => {
    const onRenew = vi.fn();
    render(DUE + 9n * DAY, instance(), { onRenew });
    expect(container.querySelector('[data-testid="subscription-state"]')?.textContent)
      .toContain("Lapsed");
    expect(container.querySelector('[data-testid="lapsed-detail"]')?.textContent)
      .toContain("Lapsed 2d 0h ago");
    expect(container.textContent).toContain("new explicit sender authorization");
    const button = container.querySelector<HTMLButtonElement>('[data-testid="renew-button"]');
    expect(button?.textContent).toContain("Reactivate — sender signature required");
    act(() => button?.click());
    expect(onRenew).toHaveBeenCalledTimes(1);
  });

  it("cancelled: terminal, no renew action", () => {
    render(DUE + DAY, instance({ status: "Cancelled" }), { onRenew: () => {} });
    expect(container.querySelector('[data-testid="subscription-state"]')?.textContent)
      .toContain("Cancelled");
    expect(container.textContent).toContain("terminal");
    expect(container.querySelector('[data-testid="renew-button"]')).toBeNull();
  });

  it("recipient audience sees the same status without a renew action", () => {
    render(DUE + DAY, instance(), { audience: "recipient", onRenew: () => {} });
    expect(container.querySelector('[data-testid="recipient-visible-status"]')?.textContent)
      .toContain("Grace period");
    expect(container.querySelector('[data-testid="renew-button"]')).toBeNull();
  });

  it("formatCountdown renders d/h/m/s tiers", () => {
    expect(formatCountdown(0n)).toBe("0s");
    expect(formatCountdown(45n)).toBe("45s");
    expect(formatCountdown(125n)).toBe("2m 5s");
    expect(formatCountdown(7_500n)).toBe("2h 5m");
    expect(formatCountdown(90_000n)).toBe("1d 1h");
  });
});
