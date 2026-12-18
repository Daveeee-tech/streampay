// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ClaimAllProgressPanel from "./ClaimAllProgressPanel";
import { LocaleProvider } from "@/lib/i18n/provider";
import {
  completeChunk,
  createClaimAllRun,
  failChunk,
  setChunkStatus,
  type ClaimAllRun,
} from "@/lib/claim-all";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const ADDRESS = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const TOKEN_USDC = "CAAP5FRQLPBOHD3CH7XMD4JY4WAX5PP3HNRWZP6Y3LZJZ4RQAB4D";
const TOKEN_XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function makeRun(count: number, now = 1_700_000_000): ClaimAllRun {
  const ids = Array.from({ length: count }, (_, i) => String(i + 1));
  const tokens: Record<string, string> = {};
  for (const id of ids) tokens[id] = TOKEN_USDC;
  return createClaimAllRun({
    address: ADDRESS,
    network: "testnet",
    streamIds: ids,
    nextOffset: null,
    tokens,
    assets: [
      { token: TOKEN_USDC, code: "USDC", decimals: 6 },
      { token: TOKEN_XLM, code: "XLM", decimals: 7 },
    ],
    estimates: [
      { token: TOKEN_USDC, amount: "1500000" },
      { token: TOKEN_XLM, amount: "12345678" },
    ],
    now,
  });
}

function settleChunk(run: ClaimAllRun, index: number, txHash: string): ClaimAllRun {
  const chunk = run.chunks[index];
  return completeChunk(
    run,
    index,
    txHash,
    chunk.streamIds.map((id, i) => ({
      streamId: id,
      amount: i === 0 ? 0n : 1_000_000n,
      code: i === 0 ? 13 : 0,
    }))
  );
}

function makeOneAssetRun(count: number): ClaimAllRun {
  const run = makeRun(count);
  const assets = run.assets;
  assets[0].code = "USDC";
  assets[0].decimals = 6;
  return run;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function renderPanel(
  run: ClaimAllRun,
  overrides: Partial<{
    walletMatches: boolean;
    onConfirm: () => void;
    onResume: () => void;
    onCancel: () => void;
    onDismiss: () => void;
  }> = {}
) {
  const props = {
    run,
    walletMatches: true,
    onConfirm: vi.fn(),
    onResume: vi.fn(),
    onCancel: vi.fn(),
    onDismiss: vi.fn(),
    ...overrides,
  };
  await act(async () => {
    root.render(
      <LocaleProvider locale="en">
        <ClaimAllProgressPanel {...props} />
      </LocaleProvider>
    );
  });
  return props;
}

function buttonByText(text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === text
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button as HTMLButtonElement;
}

describe("ClaimAllProgressPanel pre-flight", () => {
  it("shows stream count, transaction count and per-asset estimates, and requires confirmation", async () => {
    const run = makeRun(45);
    const props = await renderPanel(run);
    expect(container.textContent).toContain("Before you claim");
    expect(container.textContent).toContain(
      "This claim covers 45 streams in 3 transactions."
    );
    const estimates = container.querySelector('[data-testid="claim-all-estimate"]');
    expect(estimates?.textContent).toContain("1.5 USDC");
    expect(estimates?.textContent).toContain("1.2345678 XLM");
    // Amounts keep the asset's decimals instead of floating point output.
    expect(estimates?.textContent).not.toContain("1.234568");

    const confirm = buttonByText("Start claiming");
    expect(confirm.disabled).toBe(true);
    await act(async () => {
      container.querySelector<HTMLInputElement>(
        '[data-testid="claim-all-confirm-checkbox"]'
      )!.click();
    });
    expect(confirm.disabled).toBe(false);
    await act(async () => confirm.click());
    expect(props.onConfirm).toHaveBeenCalledTimes(1);

    await act(async () => buttonByText("Cancel").click());
    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  it("blocks confirmation when the connected wallet no longer matches", async () => {
    const run = makeRun(25);
    await renderPanel(run, { walletMatches: false });
    expect(
      container.querySelector('[data-testid="claim-all-wallet-mismatch"]')
        ?.textContent
    ).toContain("does not match the wallet");
    expect(buttonByText("Start claiming").disabled).toBe(true);
  });

  it("hides multi-transaction chrome for a single-chunk run", async () => {
    const run = makeRun(1);
    await renderPanel(run);
    expect(container.querySelector('[data-testid="claim-all-panel"]')).toBeNull();
    expect(container.textContent).toBe("");
  });
});

describe("ClaimAllProgressPanel progress, failure and resume", () => {
  it("shows live per-chunk statuses and settled/skipped counts", async () => {
    let run = makeOneAssetRun(45);
    run = settleChunk(run, 0, "tx-1");
    run = setChunkStatus(run, 1, "submitted", { txHash: "tx-2" });
    run = { ...run, status: "running" };
    await renderPanel(run);

    expect(container.querySelector('[data-testid="claim-all-chunk-1"]')?.getAttribute("data-status")).toBe("confirmed");
    expect(container.querySelector('[data-testid="claim-all-chunk-2"]')?.getAttribute("data-status")).toBe("submitted");
    expect(container.querySelector('[data-testid="claim-all-chunk-3"]')?.getAttribute("data-status")).toBe("pending");
    expect(container.querySelector('[data-testid="claim-all-chunk-1-status"]')?.textContent).toBe("Confirmed");
    expect(container.querySelector('[data-testid="claim-all-chunk-2-status"]')?.textContent).toBe("Submitted");
    expect(container.querySelector('[data-testid="claim-all-chunk-3-status"]')?.textContent).toBe("Pending");
    expect(container.querySelector('[data-testid="claim-all-chunk-1-outcome"]')?.textContent).toContain(
      "19 settled, 1 skipped"
    );
    expect(container.querySelector('[data-testid="claim-all-progress-summary"]')?.textContent).toContain(
      "Transaction 1 of 3 confirmed."
    );
    expect(container.querySelector('[data-testid="claim-all-progress-summary"]')?.textContent).toContain(
      "19 streams settled."
    );
    expect(container.querySelector('[data-testid="claim-all-progress-summary"]')?.textContent).toContain(
      "1 stream skipped."
    );

    const failure = container.querySelector('[data-testid="claim-all-failure-1"]');
    expect(failure?.textContent).toContain(
      "Stream #1: Nothing was claimable on this stream."
    );
    expect(failure?.textContent).toContain("Can retry later");
    expect(failure?.getAttribute("data-retryable")).toBe("true");
    expect(
      container.querySelector('[data-testid="claim-all-retryable-summary"]')
        ?.textContent
    ).toContain("1 skipped stream can be retried later");
  });

  it("lists non-retryable stream failures with mapped reasons", async () => {
    let run = makeOneAssetRun(21);
    run = completeChunk(run, 0, "tx-1", [
      { streamId: "1", amount: 0n, code: 5 },
      { streamId: "2", amount: 0n, code: 12 },
    ]);
    await renderPanel({ ...run, status: "paused" });
    const first = container.querySelector('[data-testid="claim-all-failure-1"]');
    expect(first?.textContent).toContain("Stream #1: Stream is no longer active.");
    expect(first?.textContent).toContain("Cannot retry");
    expect(first?.getAttribute("data-retryable")).toBe("false");
    const second = container.querySelector('[data-testid="claim-all-failure-2"]');
    expect(second?.textContent).toContain(
      "Stream #2: This wallet is not authorized for the stream."
    );
  });

  it("shows a paused chunk failure and resumes from the failed chunk", async () => {
    let run = makeOneAssetRun(45);
    run = settleChunk(run, 0, "tx-1");
    run = failChunk(run, 1, "signature-rejected", "User rejected");
    run = { ...run, status: "paused" };
    const props = await renderPanel(run);

    expect(container.querySelector('[data-testid="claim-all-paused-heading"]')?.textContent).toBe(
      "Claim paused"
    );
    expect(container.querySelector('[data-testid="claim-all-paused-body"]')?.textContent).toContain(
      "1 of 3 transactions confirmed."
    );
    expect(container.querySelector('[data-testid="claim-all-paused-body"]')?.textContent).toContain(
      "resume from transaction 2"
    );
    expect(container.querySelector('[data-testid="claim-all-chunk-2"]')?.getAttribute("data-status")).toBe("failed");
    expect(container.querySelector('[data-testid="claim-all-chunk-2-failure"]')?.textContent).toContain(
      "Signature was rejected in the wallet."
    );

    const resume = buttonByText("Resume claim");
    await act(async () => resume.click());
    expect(props.onResume).toHaveBeenCalledTimes(1);
  });

  it("shows interrupted reload state as resumable without dropping completed chunks", async () => {
    let run = makeOneAssetRun(25);
    run = settleChunk(run, 0, "tx-1");
    run = failChunk(run, 1, "interrupted", "reloaded");
    run = { ...run, status: "paused" };
    await renderPanel(run);
    expect(container.querySelector('[data-testid="claim-all-chunk-1"]')?.getAttribute("data-status")).toBe("confirmed");
    expect(container.querySelector('[data-testid="claim-all-chunk-2-failure"]')?.textContent).toContain(
      "Interrupted by page reload."
    );
    expect(buttonByText("Resume claim").disabled).toBe(false);
  });

  it("shows final totals per asset on completion and lets the user dismiss", async () => {
    let run = makeRun(21);
    for (const id of run.streamIds) run.tokens[id] = TOKEN_USDC;
    run.tokens["21"] = TOKEN_XLM;
    run = completeChunk(
      run,
      0,
      "tx-1",
      run.chunks[0].streamIds.map((id) => ({
        streamId: id,
        amount: 1_000_000n,
        code: 0,
      }))
    );
    run = completeChunk(run, 1, "tx-2", [
      { streamId: "21", amount: 500_000n, code: 0 },
    ]);
    run = { ...run, status: "completed" };
    const props = await renderPanel(run);

    expect(container.querySelector('[data-testid="claim-all-completed-heading"]')?.textContent).toBe(
      "Claim complete"
    );
    const totals = container.querySelector('[data-testid="claim-all-totals"]');
    expect(totals?.textContent).toContain("20 USDC");
    expect(totals?.textContent).toContain("0.05 XLM");

    await act(async () => buttonByText("Done").click());
    expect(props.onDismiss).toHaveBeenCalledTimes(1);
  });

  it("shows a single-chunk failure without the chunk breakdown", async () => {
    let run = makeOneAssetRun(5);
    run = failChunk(run, 0, "rpc", "RPC timeout");
    run = { ...run, status: "paused" };
    await renderPanel(run);
    expect(container.querySelector('[data-testid="claim-all-chunk-list"]')).toBeNull();
    expect(container.querySelector('[data-testid="claim-all-paused-heading"]')).not.toBeNull();
    expect(buttonByText("Resume claim")).toBeDefined();
  });
});
