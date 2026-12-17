// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import TemplatePreflight from "./TemplatePreflight";
import type { PolicyInput, TemplateProposal } from "@/lib/template-preflight";

const proposal: TemplateProposal = {
  token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  durationSeconds: 3600n,
  cancelable: true,
  minDeposit: 360000n,
  maxDeposit: 720000n,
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

function render(
  policyInput: PolicyInput,
  proposalOverride: TemplateProposal = proposal
) {
  act(() => {
    root.render(
      <TemplatePreflight
        proposal={proposalOverride}
        policyInput={policyInput}
        startTime={1000n}
        timestamps={[1000n, 2800n, 4600n]}
      />
    );
  });
}

describe("TemplatePreflight", () => {
  it("renders pass verdict, rules, and simulation", () => {
    render({
      status: "loaded",
      policy: {
        minDeposit: "1000",
        minDuration: 60,
        maxDuration: 86400,
        minRate: "10",
        maxRate: "1000",
      },
      assetAllowed: true,
      source: "token",
      fetchedAt: "2026-01-01T00:00:00Z",
    });
    expect(container.querySelector('[data-testid="preflight-verdict"]')?.textContent)
      .toContain("Pass");
    expect(container.querySelector('[data-rule="policy_min_rate"]')?.getAttribute("data-status"))
      .toBe("pass");
    expect(container.textContent).toContain("180000"); // accrued at midpoint
    expect(container.textContent).toContain("Export preflight report");
  });

  it("shows the global policy source when the policy is the global default", () => {
    render({
      status: "loaded",
      policy: {
        minDeposit: "1000",
        minDuration: 60,
        maxDuration: 86400,
        minRate: "10",
        maxRate: "1000",
      },
      assetAllowed: true,
      source: "global",
      fetchedAt: "2026-01-01T00:00:00Z",
    });
    expect(
      container.querySelector('[data-testid="preflight-policy-source"]')
        ?.textContent
    ).toContain("Policy source: global");
  });

  it("math overflow renders unverified, not the full deposit accrued", () => {
    const deposit = 1n << 127n;
    render(
      { status: "unavailable", reason: "RPC timeout" },
      { ...proposal, minDeposit: deposit, maxDeposit: deposit }
    );
    const alert = container.querySelector(
      '[data-testid="preflight-simulation-unverified"]'
    );
    expect(alert?.textContent).toContain("Simulation unverified");
    const unverifiedRows = container.querySelectorAll(
      'tr[data-status="unverified"]'
    );
    expect(unverifiedRows.length).toBeGreaterThan(0);
    for (const row of unverifiedRows) {
      expect(row.textContent).toContain("Unverified");
      expect(row.textContent).toContain("MathOverflow");
      // The full deposit must not appear as an accrued/withdrawable amount.
      expect(row.textContent).not.toContain(String(deposit));
    }
  });

  it("fail-closed: unreachable RPC renders cannot-verify, not a pass", () => {
    render({ status: "unavailable", reason: "RPC timeout" });
    const alert = container.querySelector('[data-testid="preflight-unverified"]');
    expect(alert?.textContent).toContain("Cannot verify");
    expect(alert?.textContent).toContain("NOT passed");
    expect(container.querySelector('[data-testid="preflight-verdict"]')).toBeNull();
  });
});
