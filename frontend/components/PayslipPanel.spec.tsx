// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/lib/i18n/provider";
import PayslipPanel from "./PayslipPanel";

const mocks = vi.hoisted(() => ({
  signMessage: vi.fn(),
  fetchPayslip: vi.fn(),
  download: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@stellar/freighter-api", () => ({ signMessage: mocks.signMessage }));
vi.mock("@/lib/payslip-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payslip-client")>();
  return { ...actual, fetchPayslip: mocks.fetchPayslip };
});
vi.mock("@/lib/payslip-download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/payslip-download")>();
  return { ...actual, downloadPayslipFile: mocks.download };
});

const EMPLOYEE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const EMPLOYER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mocks.signMessage.mockResolvedValue({ signedMessage: "c2lnbmF0dXJl" });
  mocks.fetchPayslip.mockResolvedValue({
    content: "<html>payslip</html>",
    filename: "payslip_emp-1_2026-11-01_2026-12-01_ab12cd34.html",
    payslipId: "payslip_x",
    contentHash: "ab12cd34",
  });
  mocks.download.mockResolvedValue({
    bytes: 20,
    streamed: false,
    filename: "payslip_emp-1_2026-11-01_2026-12-01_ab12cd34.html",
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function render() {
  await act(async () =>
    root.render(
      <LocaleProvider locale="en">
        <PayslipPanel address={EMPLOYEE} />
      </LocaleProvider>,
    ),
  );
}

async function setInput(selector: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(selector)!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function fillAndSubmit() {
  await setInput('input[maxlength="56"]', EMPLOYER);
  await setInput('input[maxlength="128"]', "emp-1");
  const button = container.querySelector<HTMLButtonElement>("button")!;
  await act(async () => button.click());
}

describe("PayslipPanel", () => {
  it("signs the exact request with the connected wallet and downloads the file", async () => {
    await render();
    expect(container.textContent).toContain("Period payslip");
    await fillAndSubmit();

    expect(mocks.signMessage).toHaveBeenCalledTimes(1);
    const [message, options] = mocks.signMessage.mock.calls[0] as [string, { address: string }];
    expect(options.address).toBe(EMPLOYEE);
    const signed = JSON.parse(message) as Record<string, unknown>;
    expect(signed.role).toBe("employee");
    expect(signed.employee_wallet).toBe(EMPLOYEE);
    expect(signed.employer_sender).toBe(EMPLOYER);
    expect(signed.roster_id).toBe("emp-1");

    expect(mocks.fetchPayslip).toHaveBeenCalledTimes(1);
    expect(mocks.download).toHaveBeenCalledWith(
      "<html>payslip</html>",
      "html",
      "payslip_emp-1_2026-11-01_2026-12-01_ab12cd34.html",
      expect.anything(),
    );
    expect(container.textContent).toContain("Payslip downloaded");
  });

  it("shows the indexer refusal and downloads nothing", async () => {
    mocks.fetchPayslip.mockRejectedValue(
      new Error("the period has not finished yet; a payslip for it would be partial"),
    );
    await render();
    await fillAndSubmit();
    expect(mocks.download).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "period has not finished",
    );
  });

  it("blocks an invalid counterparty before signing anything", async () => {
    await render();
    await setInput('input[maxlength="56"]', "not-an-address");
    await setInput('input[maxlength="128"]', "emp-1");
    const button = container.querySelector<HTMLButtonElement>("button")!;
    await act(async () => button.click());
    expect(mocks.signMessage).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "valid Stellar address",
    );
  });
});
