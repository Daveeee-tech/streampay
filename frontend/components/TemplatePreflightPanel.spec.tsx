// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const mocks = vi.hoisted(() => ({
  readTemplatePolicy: vi.fn(),
}));

vi.mock("@/app/actions", () => ({
  readTemplatePolicyAction: mocks.readTemplatePolicy,
}));
vi.mock("@/lib/stellar", () => ({
  NATIVE_XLM: "native",
  tokenContractId: () => TOKEN,
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});

import TemplatePreflightPanel from "./TemplatePreflightPanel";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  mocks.readTemplatePolicy.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("TemplatePreflightPanel", () => {
  it("mounts inputs and reads the live policy for the default token", async () => {
    mocks.readTemplatePolicy.mockResolvedValue({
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

    act(() => {
      root.render(<TemplatePreflightPanel />);
    });

    // Inputs are present and, before the live read resolves, the verdict
    // is cannot-verify rather than a pass.
    expect(container.textContent).toContain("Token contract address");
    expect(container.textContent).toContain("Minimum deposit");
    expect(
      container.querySelector('[data-testid="preflight-unverified"]')
    ).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(mocks.readTemplatePolicy).toHaveBeenCalledWith(TOKEN);
    expect(
      container.querySelector('[data-testid="preflight-verdict"]')
        ?.textContent
    ).toContain("Pass");
    expect(
      container.querySelector('[data-testid="preflight-policy-source"]')
        ?.textContent
    ).toContain("Policy source: global");
  });

  it("a failed live read stays cannot-verify, never a pass", async () => {
    mocks.readTemplatePolicy.mockResolvedValue({
      status: "unavailable",
      reason: "RPC timeout",
    });

    act(() => {
      root.render(<TemplatePreflightPanel />);
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });

    expect(mocks.readTemplatePolicy).toHaveBeenCalledWith(TOKEN);
    expect(
      container.querySelector('[data-testid="preflight-unverified"]')
        ?.textContent
    ).toContain("Cannot verify");
    expect(
      container.querySelector('[data-testid="preflight-verdict"]')
    ).toBeNull();
  });
});
