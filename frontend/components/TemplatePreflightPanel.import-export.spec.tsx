// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import TemplatePreflightPanel from "./TemplatePreflightPanel";

const mocks = vi.hoisted(() => ({
  copyClipboard: vi.fn(),
}));

vi.mock("@/app/actions", () => ({
  readTemplatePolicyAction: vi.fn().mockResolvedValue({
    status: "loaded",
    policy: null,
    assetAllowed: true,
    source: "none",
    fetchedAt: new Date().toISOString(),
  }),
}));
vi.mock("@/lib/stellar", () => ({
  NATIVE_XLM: "native",
  tokenContractId: () => "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L",
}));
vi.mock("@/lib/multisig", () => ({
  isContractAddress: (addr: string) => /^C/.test(addr ?? ""),
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  return { useT: () => makeFormatter("en") };
});
vi.mock("@/lib/templates/template-json", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/templates/template-json")>();
  return {
    ...actual,
    copyTemplateJsonToClipboard: mocks.copyClipboard,
  };
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mocks.copyClipboard.mockResolvedValue(120);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function render() {
  await act(async () => root.render(<TemplatePreflightPanel />));
}

function buttonByText(text: string): HTMLButtonElement | null {
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
  return buttons.find((b) => b.textContent?.includes(text)) ?? null;
}

async function clickText(text: string) {
  const button = buttonByText(text);
  expect(button, `button "${text}"`).not.toBeNull();
  await act(async () => button!.click());
}

function pasteTextArea(): HTMLTextAreaElement | null {
  return container.querySelector<HTMLTextAreaElement>("textarea");
}

const TOKEN = "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L";

function importJson(
  network: "testnet" | "public" | "unknown" | null = "testnet",
  overrides: Partial<{
    id: number;
    version: number;
    token: string;
    durationSeconds: string;
    minDeposit: string;
    maxDeposit: string;
  }> = {}
): string {
  const envelope: Record<string, unknown> = {
    kind: "stream-template",
    schemaVersion: 1,
    template: {
      id: 7,
      version: 3,
      token: TOKEN,
      durationSeconds: "7200",
      cancelable: false,
      useOracle: true,
      minDeposit: "720000",
      maxDeposit: "1440000",
      ...overrides,
    },
  };
  if (network !== null) {
    envelope.network = network;
  }
  return JSON.stringify(envelope);
}

function inputByLabel(labelText: string): HTMLInputElement {
  const label = Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
    (l) => l.textContent?.includes(labelText)
  );
  expect(label, `label "${labelText}"`).not.toBeNull();
  const id = label!.getAttribute("for");
  const input = id ? container.querySelector<HTMLInputElement>(`#${id}`) : null;
  expect(input, `input for "${labelText}"`).not.toBeNull();
  return input!;
}

describe("TemplatePreflightPanel import/export", () => {
  it("copies template JSON to clipboard", async () => {
    await render();
    await clickText("Copy to clipboard");
    expect(mocks.copyClipboard).toHaveBeenCalledTimes(1);
    expect(typeof mocks.copyClipboard.mock.calls[0][0]).toBe("string");
  });

  it("pastes JSON, previews a diff, and applies it to the form", async () => {
    await render();
    const paste = pasteTextArea()!;
    await act(() => {
      fireEvent.change(paste, { target: { value: importJson("testnet") } });
    });
    await clickText("Preview import");

    expect(container.textContent).toContain(TOKEN);
    expect(container.textContent).toContain("7200");
    expect(container.textContent).toContain("720000");

    await clickText("Apply import to form");
    expect(container.textContent).toContain("Imported into the form");
  });

  it("shows network mismatch warning and blocks apply until confirmed", async () => {
    await render();
    const paste = pasteTextArea()!;
    await act(() => {
      fireEvent.change(paste, { target: { value: importJson("public") } });
    });
    await clickText("Preview import");

    expect(container.textContent).toContain("different network");

    const apply = buttonByText("Apply import to form");
    expect(apply?.disabled).toBe(true);

    const confirmLabel = Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
      (l) => l.textContent?.includes("I understand this template was exported from a different network")
    );
    expect(confirmLabel).not.toBeNull();
    const checkbox = confirmLabel!.querySelector("input")!;
    await act(() => {
      fireEvent.click(checkbox);
    });
    const applyAfterConfirm = buttonByText("Apply import to form");
    expect(applyAfterConfirm?.disabled).toBe(false);
    await clickText("Apply import to form");
    expect(container.textContent).toContain("Imported into the form");
  });

  it("resets network mismatch confirmation when a new mismatched preview is loaded", async () => {
    await render();
    const paste = pasteTextArea()!;

    // Preview and confirm the first cross-network import.
    await act(() => {
      fireEvent.change(paste, { target: { value: importJson("public", { durationSeconds: "7200" }) } });
    });
    await clickText("Preview import");
    const confirmCheckbox = Array.from(container.querySelectorAll<HTMLLabelElement>("label"))
      .find((l) => l.textContent?.includes("I understand this template was exported from a different network"))!
      .querySelector("input")!;
    await act(() => {
      fireEvent.click(confirmCheckbox);
    });
    expect(buttonByText("Apply import to form")?.disabled).toBe(false);

    // Preview a second, different cross-network import — Apply must be disabled again.
    await act(() => {
      fireEvent.change(paste, { target: { value: importJson("public", { durationSeconds: "10800" }) } });
    });
    await clickText("Preview import");
    expect(container.textContent).toContain("10800");
    expect(buttonByText("Apply import to form")?.disabled).toBe(true);
    const secondCheckbox = Array.from(container.querySelectorAll<HTMLLabelElement>("label"))
      .find((l) => l.textContent?.includes("I understand this template was exported from a different network"))!
      .querySelector("input")!;
    expect(secondCheckbox.checked).toBe(false);
  });

  it("requires confirmation when the imported network is missing or unknown", async () => {
    await render();
    const paste = pasteTextArea()!;
    await act(() => {
      fireEvent.change(paste, { target: { value: importJson(null) } });
    });
    await clickText("Preview import");

    expect(container.textContent).toContain("unknown or unspecified network");
    expect(buttonByText("Apply import to form")?.disabled).toBe(true);
    expect(container.textContent).toContain("id: 7");
    expect(container.textContent).toContain("version: 3");
    expect(container.textContent).toContain("not carried over");
  });

  it("blocks export when form values would fail re-import validation", async () => {
    await render();

    // Empty / invalid token.
    await act(() => {
      fireEvent.change(inputByLabel("Token contract address"), { target: { value: "" } });
    });
    await clickText("Copy to clipboard");
    expect(mocks.copyClipboard).not.toHaveBeenCalled();
    expect(container.textContent).toContain("valid token contract address");

    // Restore valid token, set zero duration.
    await act(() => {
      fireEvent.change(inputByLabel("Token contract address"), { target: { value: TOKEN } });
      fireEvent.change(inputByLabel("Duration (seconds)"), { target: { value: "0" } });
    });
    await clickText("Copy to clipboard");
    expect(mocks.copyClipboard).not.toHaveBeenCalled();
    expect(container.textContent).toContain("durationSeconds");

    // Restore valid duration, set min > max.
    await act(() => {
      fireEvent.change(inputByLabel("Duration (seconds)"), { target: { value: "3600" } });
      fireEvent.change(inputByLabel("Minimum deposit"), { target: { value: "900000" } });
      fireEvent.change(inputByLabel("Maximum deposit"), { target: { value: "500000" } });
    });
    await clickText("Copy to clipboard");
    expect(mocks.copyClipboard).not.toHaveBeenCalled();
    expect(container.textContent).toContain("maxDeposit");
  });

  it("rejects oversized paste before parsing", async () => {
    await render();
    const padding = "x".repeat(100_000);
    const paste = pasteTextArea()!;
    await act(() => {
      fireEvent.change(paste, {
        target: {
          value: JSON.stringify({
            kind: "stream-template",
            schemaVersion: 1,
            network: "testnet",
            padding,
            template: {
              id: 7, version: 3, token: TOKEN,
              durationSeconds: "3600", cancelable: true, useOracle: false,
              minDeposit: "360000", maxDeposit: "720000",
            },
          }),
        },
      });
    });
    await clickText("Preview import");
    expect(container.textContent).toContain("over the");
  });
});
