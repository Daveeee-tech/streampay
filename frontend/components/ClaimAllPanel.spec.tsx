// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  const { formatTokenAmount } = await import("@/lib/i18n/amounts");
  return {
    useLocale: () => ({
      t: makeFormatter("en"),
      locale: "en",
      formatToken: (raw: bigint, decimals: number) =>
        formatTokenAmount(raw, { locale: "en", decimals }),
    }),
  };
});

import ClaimAllPanel from "./ClaimAllPanel";
import {
  applyClaimProgress,
  createClaimAllPlan,
  type ClaimAllState,
} from "@/lib/claim-all";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

function plan(count: number): ClaimAllState {
  const streamIds = Array.from({ length: count }, (_, i) => String(i + 1));
  const tokens: Record<string, string> = {};
  for (const id of streamIds) tokens[id] = "XLM";
  return createClaimAllPlan({
    recipient: "GRECIPIENT",
    streamIds,
    tokens,
    estimate: [{ token: "XLM", amount: "10000000" }],
    nextOffset: null,
  });
}

const labels = { XLM: { code: "XLM", decimals: 7 } };

async function render(props: Parameters<typeof ClaimAllPanel>[0]) {
  await act(async () => {
    root.render(<ClaimAllPanel {...props} />);
  });
}

describe("ClaimAllPanel pre-flight", () => {
  it("shows stream count, chunk count, estimated claimable and the multi-transaction warning", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    await render({
      state: plan(55),
      assetLabels: labels,
      onConfirm,
      onCancel,
    });
    expect(
      container.querySelector('[data-testid="claim-all-preflight-summary"]')
        ?.textContent
    ).toBe("55 streams in 3 transactions.");
    expect(container.textContent).toContain("multiple transactions");
    expect(
      container.querySelector('[data-testid="claim-all-preflight-estimate"]')
        ?.textContent
    ).toBe("Estimated claimable: 1 XLM");

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="claim-all-confirm"]')!
        .click()
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="claim-all-cancel"]')!
        .click()
    );
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("hides multi-transaction chrome for a single-stream recipient", async () => {
    await render({ state: plan(1), assetLabels: labels });
    expect(
      container.querySelector('[data-testid="claim-all-preflight-summary"]')
        ?.textContent
    ).toBe("1 stream in 1 transaction.");
    expect(container.textContent).toContain("settles in one transaction");
    expect(container.textContent).not.toContain("multiple transactions");
  });
});

describe("ClaimAllPanel progress", () => {
  it("shows per-chunk phases and settled/skipped totals", async () => {
    let state: ClaimAllState = { ...plan(45), status: "running" };
    state = applyClaimProgress(state, {
      chunkIndex: 0,
      totalChunks: 3,
      streamIds: state.chunks[0].streamIds,
      phase: "confirmed",
      txHash: "tx-0",
      entries: [
        { streamId: "1", amount: 10_000_000n, code: 0 },
        { streamId: "2", amount: 0n, code: 13 },
      ],
    });
    state = applyClaimProgress(state, {
      chunkIndex: 1,
      totalChunks: 3,
      streamIds: state.chunks[1].streamIds,
      phase: "signing",
    });
    await render({ state, assetLabels: labels, running: true });

    expect(
      container.querySelector('[data-testid="claim-all-chunk-0"]')?.getAttribute("data-phase")
    ).toBe("confirmed");
    expect(
      container.querySelector('[data-testid="claim-all-chunk-1"]')?.getAttribute("data-phase")
    ).toBe("signing");
    expect(
      container.querySelector('[data-testid="claim-all-chunk-2"]')?.getAttribute("data-phase")
    ).toBe("pending");
    expect(
      container.querySelector('[data-testid="claim-all-totals"]')?.textContent
    ).toBe("1 settled, 1 skipped");
    expect(container.querySelector('[data-testid="claim-all-chunk-tx-0"]')?.textContent).toContain("tx-0");
  });

  it("lists per-stream skip reasons with retryable subset and offers resume", async () => {
    const onResume = vi.fn();
    let state: ClaimAllState = { ...plan(25), status: "running" };
    state = applyClaimProgress(state, {
      chunkIndex: 0,
      totalChunks: 2,
      streamIds: state.chunks[0].streamIds,
      phase: "confirmed",
      txHash: "tx-0",
      entries: [
        { streamId: "1", amount: 5_000_000n, code: 0 },
        { streamId: "2", amount: 0n, code: 28 },
        { streamId: "3", amount: 0n, code: 13 },
      ],
    });
    state = applyClaimProgress(state, {
      chunkIndex: 1,
      totalChunks: 2,
      streamIds: state.chunks[1].streamIds,
      phase: "failed",
      error: { kind: "rejected", message: "User declined" },
    });
    await render({ state, assetLabels: labels, onResume });

    expect(
      container.querySelector('[data-testid="claim-all-failure"]')?.textContent
    ).toContain("signature was rejected");
    expect(
      container.querySelector('[data-testid="claim-all-skip-2"]')?.textContent
    ).toContain("Token payout failed");
    expect(
      container.querySelector('[data-testid="claim-all-skip-2"]')?.getAttribute("data-retryable")
    ).toBe("true");
    expect(
      container.querySelector('[data-testid="claim-all-skip-3"]')?.textContent
    ).toContain("Nothing to withdraw");
    expect(
      container.querySelector('[data-testid="claim-all-skip-3"]')?.getAttribute("data-retryable")
    ).toBe("false");
    expect(
      container.querySelector('[data-testid="claim-all-retryable"]')?.textContent
    ).toContain("#2");

    const resume = container.querySelector<HTMLButtonElement>(
      '[data-testid="claim-all-resume"]'
    )!;
    expect(resume.textContent).toContain("Resume from transaction 2");
    await act(async () => resume.click());
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("shows no chunk list for a single-stream recipient", async () => {
    let state: ClaimAllState = { ...plan(1), status: "running" };
    state = applyClaimProgress(state, {
      chunkIndex: 0,
      totalChunks: 1,
      streamIds: state.chunks[0].streamIds,
      phase: "confirmed",
      txHash: "tx-0",
      entries: [{ streamId: "1", amount: 10_000_000n, code: 0 }],
    });
    await render({ state, assetLabels: labels });
    expect(container.querySelector('[data-testid="claim-all-chunks"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="claim-all-single-phase"]')?.getAttribute("data-phase")
    ).toBe("confirmed");
  });

  it("shows the halted reason when the account changes or wallet disconnects", async () => {
    let state: ClaimAllState = { ...plan(25), status: "running" };
    state = applyClaimProgress(state, {
      chunkIndex: 0,
      totalChunks: 2,
      streamIds: state.chunks[0].streamIds,
      phase: "failed",
      error: { kind: "accountChanged", message: "changed" },
    });
    state = { ...state, haltReason: "accountChanged" };
    await render({ state, assetLabels: labels, onResume: vi.fn(), canResume: false });
    expect(
      container.querySelector('[data-testid="claim-all-halted"]')?.textContent
    ).toContain("Switch back to GRECIPIENT");
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="claim-all-resume"]')?.disabled
    ).toBe(true);
  });

  it("renders the completed summary and dismiss action", async () => {
    const onDismiss = vi.fn();
    let state: ClaimAllState = { ...plan(20), status: "running" };
    state = applyClaimProgress(state, {
      chunkIndex: 0,
      totalChunks: 1,
      streamIds: state.chunks[0].streamIds,
      phase: "confirmed",
      txHash: "tx-0",
      entries: [{ streamId: "1", amount: 10_000_000n, code: 0 }],
    });
    state = { ...state, status: "completed" };
    await render({ state, assetLabels: labels, onDismiss });
    expect(
      container.querySelector('[data-testid="claim-all-complete"]')?.textContent
    ).toContain("Claimed 1 XLM across 1 stream.");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="claim-all-dismiss"]')!
        .click()
    );
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
