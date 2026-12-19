// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import OfframpRulesPanel, {
  type OfframpRulesPanelProps,
} from "./OfframpRulesPanel";
import {
  initialRuleState,
  type OfframpRule,
} from "@/lib/offramp-rules";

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
  dailyCap: 1000n,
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
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(props: Partial<OfframpRulesPanelProps> = {}) {
  const defaults: OfframpRulesPanelProps = {
    rules: [rule],
    states: { [rule.id]: initialRuleState(rule, T0) },
    killSwitch: false,
    auditLog: [],
    accountAddress: OWNER,
    onToggleKillSwitch: () => undefined,
    onToggleRule: () => undefined,
  };
  act(() => {
    root.render(<OfframpRulesPanel {...defaults} {...props} />);
  });
}

function checkbox(id: string): HTMLInputElement {
  const found = container.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`);
  if (!found) throw new Error(`No checkbox #${id}`);
  return found;
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label
  );
  if (!found) throw new Error(`No button labelled ${label}`);
  return found;
}

describe("OfframpRulesPanel", () => {
  it("renders honest copy: prepares and prompts, never completes alone", () => {
    render();
    const text = container.textContent ?? "";
    expect(text).toContain("Auto-off-ramp rules");
    expect(text).toContain("hosted KYC");
    expect(text).toContain("always need your action");
    expect(text).toContain("never holds your fiat");
    expect(text).toContain("stored only in this browser");
    expect(text).toContain("USDC off-ramp via anchor.example.com (stream 42)");
    expect(text).toContain("once per crossing");
    expect(text).toContain("Authority recorded (signed-claim-intent)");
    // Accessible labels are wired to their controls.
    expect(
      container.querySelector('label[for="offramp-kill-switch"]')?.textContent
    ).toContain("Global kill switch");
    expect(
      container.querySelector('label[for="offramp-rule-enabled-rule-1"]')
        ?.textContent
    ).toContain("Enable this rule");
  });

  it("kill switch and per-rule opt-in report user intent", () => {
    const onToggleKillSwitch = vi.fn();
    const onToggleRule = vi.fn();
    render({ onToggleKillSwitch, onToggleRule });
    act(() => checkbox("offramp-kill-switch").click());
    expect(onToggleKillSwitch).toHaveBeenCalledWith(true);
    act(() => checkbox("offramp-rule-enabled-rule-1").click());
    expect(onToggleRule).toHaveBeenCalledWith("rule-1", false);
  });

  it("shows kill-switch, disconnected, suspended and no-authority states", () => {
    const suspendedState = {
      ...initialRuleState(rule, T0),
      suspended: { reason: "wallet-disconnected" as const, at: T0 },
    };
    const onResumeRule = vi.fn();
    render({
      killSwitch: true,
      accountAddress: null,
      rules: [{ ...rule, authority: null }],
      states: { [rule.id]: suspendedState },
      onResumeRule,
    });
    const text = container.textContent ?? "";
    expect(text).toContain("Kill switch is on");
    expect(text).toContain("Wallet disconnected: all auto-off-ramp rules are suspended");
    expect(text).toContain("Suspended: wallet-disconnected");
    expect(text).toContain("No authority recorded");
    act(() => button("Resume rule").click());
    expect(onResumeRule).toHaveBeenCalledWith("rule-1");
  });

  it("renders preview executions and the audit log with reasons", () => {
    const onRunPreview = vi.fn();
    render({
      onRunPreview,
      previewRuleId: "rule-1",
      preview: {
        executions: [
          { at: T0, amount: 600n, idempotencyKey: "rule-1:threshold:0:0" },
          { at: T0 + 3600, amount: 400n, idempotencyKey: "rule-1:threshold:1200:1" },
        ],
        totalAmount: 1000n,
        evaluations: [],
        warnings: ["Preview assumes authority will be granted."],
      },
      auditLog: [
        {
          id: "rule-1:eval:1",
          ruleId: "rule-1",
          at: T0,
          outcome: "skip",
          reason: "fee-ceiling",
          available: "1200",
          amount: "600",
          idempotencyKey: null,
          detail: null,
        },
        {
          id: "rule-1:eval:2",
          ruleId: "rule-1",
          at: T0 + 3600,
          outcome: "prepare",
          reason: "trigger-met",
          available: "1200",
          amount: "600",
          idempotencyKey: "rule-1:threshold:0:0",
          detail: null,
        },
      ],
    });
    const text = container.textContent ?? "";
    expect(text).toContain("what this rule would have done");
    expect(text).toContain("Total 1,000 smallest units across 2 executions");
    expect(text).toContain("fee-ceiling");
    expect(text).toContain("trigger-met");
    act(() => button("Preview over recent accrual").click());
    expect(onRunPreview).toHaveBeenCalledWith("rule-1");
  });

  it("renders the empty state without inventing rules", () => {
    render({ rules: [], states: {} });
    expect(container.textContent).toContain("No auto-off-ramp rules yet");
    expect(container.textContent).toContain("No evaluations recorded yet");
  });
});
