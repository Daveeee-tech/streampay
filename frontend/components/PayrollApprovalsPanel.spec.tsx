// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import PayrollApprovalsPanel from "./PayrollApprovalsPanel";
import type {
  PayrollApprovalPolicy,
  PayrollRun,
  RecordDecisionInput,
} from "@/lib/payroll-approvals";

const MAKER = Keypair.random().publicKey();
const CHECKER = Keypair.random().publicKey();
const OTHER_CHECKER = Keypair.random().publicKey();
const EMPLOYEE = Keypair.random().publicKey();
const NOW = 1_800_000_000;

const policy: PayrollApprovalPolicy = {
  approvers: [CHECKER, OTHER_CHECKER],
  requiredApprovals: 2,
  thresholdAmount: 500_000_000n,
  approvalTtlSeconds: 7 * 24 * 3600,
};

const run: PayrollRun = {
  id: "run-2026-12",
  maker: MAKER,
  asset: "native",
  lineItems: [
    { recipient: EMPLOYEE, amount: 900_000_000n, durationSeconds: 2_592_000n },
  ],
  createdAt: NOW - 3600,
  revision: 1,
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

function render(props: Partial<Parameters<typeof PayrollApprovalsPanel>[0]> = {}) {
  act(() => {
    root.render(
      <PayrollApprovalsPanel
        policy={policy}
        runs={[{ run, approvals: [], auditLog: [] }]}
        currentAddress={CHECKER}
        now={NOW}
        network="Test SDF Network ; September 2015"
        onDecision={() => null}
        {...props}
      />,
    );
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  if (!found) throw new Error(`No button labelled ${label}`);
  return found;
}

describe("PayrollApprovalsPanel", () => {
  it("shows the run in the checker's inbox with the blocked message", () => {
    render();
    expect(container.textContent).toContain("Awaiting your decision (1)");
    expect(container.textContent).toContain("Waiting on 2 more approvals");
    expect(container.textContent).toContain("not on-chain enforcement");
    expect(button("Approve")).toBeTruthy();
    expect(button("Reject")).toBeTruthy();
  });

  it("does not offer decisions to the maker", () => {
    render({ currentAddress: MAKER });
    expect(container.textContent).not.toContain("Awaiting your decision");
    expect(
      [...container.querySelectorAll("button")].some(
        (candidate) => candidate.textContent === "Approve",
      ),
    ).toBe(false);
  });

  it("signs the attestation payload and forwards the decision", async () => {
    const signAttestation = vi.fn(
      async (_payload: string, _approver: string) => "c2lnbmF0dXJl",
    );
    const onDecision = vi.fn(
      (_runId: string, _input: RecordDecisionInput) => null,
    );
    render({ signAttestation, onDecision });

    await act(async () => {
      button("Approve").click();
    });

    expect(signAttestation).toHaveBeenCalledOnce();
    const [payload, approver] = signAttestation.mock.calls[0];
    expect(approver).toBe(CHECKER);
    expect(payload).toContain("PAYROLL_RUN_DECISION");
    expect(payload).toContain("run-2026-12");
    expect(onDecision).toHaveBeenCalledWith(
      "run-2026-12",
      expect.objectContaining({
        approver: CHECKER,
        decision: "approve",
        attestation: "c2lnbmF0dXJl",
        decidedAt: NOW,
      }),
    );
  });

  it("surfaces the parent's rejection error", async () => {
    render({
      onDecision: () => "A rejection must carry a comment so the maker knows what to fix.",
    });
    await act(async () => {
      button("Reject").click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "must carry a comment",
    );
  });

  it("exports the run report through the callback", () => {
    const onExportReport = vi.fn((_runId: string, _reportJson: string) => {});
    render({ onExportReport });
    act(() => {
      button("Export run report (JSON)").click();
    });
    expect(onExportReport).toHaveBeenCalledOnce();
    const [runId, reportJson] = onExportReport.mock.calls[0];
    expect(runId).toBe("run-2026-12");
    expect(JSON.parse(reportJson).run.totalAmount).toBe("900000000");
  });
});
