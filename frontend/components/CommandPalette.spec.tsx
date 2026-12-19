// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPalette } from "./CommandPalette";
import { LocaleProvider } from "@/lib/i18n/provider";
import type { PaletteAction } from "@/lib/command-palette";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

let root: Root;
let container: HTMLDivElement;
let opener: HTMLButtonElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  container = document.createElement("div");
  document.body.append(container);
  opener = document.createElement("button");
  opener.textContent = "open";
  document.body.append(opener);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  opener.remove();
  vi.clearAllMocks();
});

async function renderPalette(open: boolean, actions: PaletteAction[], onClose = vi.fn()) {
  await act(async () =>
    root.render(
      <LocaleProvider locale="en">
        <CommandPalette open={open} actions={actions} onClose={onClose} />
      </LocaleProvider>
    )
  );
  return onClose;
}

function keydown(target: EventTarget, init: KeyboardEventInit) {
  return act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
  });
}

describe("CommandPalette", () => {
  it("opens, filters, navigates with arrows, and runs with Enter", async () => {
    const create = vi.fn();
    const lookup = vi.fn();
    const actions: PaletteAction[] = [
      { id: "create", label: "Create a stream", run: create },
      { id: "lookup", label: "Look up a stream by ID", run: lookup },
    ];
    opener.focus();
    const onClose = await renderPalette(true, actions);

    const input = container.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(input);
    expect(container.querySelector("[role='listbox']")).not.toBeNull();
    expect(container.querySelectorAll("[role='option']")).toHaveLength(2);

    // Filter narrows to lookup.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )!.set!;
      setter.call(input, "look");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelectorAll("[role='option']")).toHaveLength(1);

    await keydown(input, { key: "Enter" });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("arrow keys move the active option and aria-activedescendant", async () => {
    const actions: PaletteAction[] = [
      { id: "a", label: "Alpha", run: vi.fn() },
      { id: "b", label: "Beta", run: vi.fn() },
    ];
    await renderPalette(true, actions);
    const input = container.querySelector<HTMLInputElement>("input")!;
    const first = input.getAttribute("aria-activedescendant");
    await keydown(input, { key: "ArrowDown" });
    const second = input.getAttribute("aria-activedescendant");
    expect(second).not.toBe(first);
    const options = container.querySelectorAll("[role='option']");
    expect(options[1].getAttribute("aria-selected")).toBe("true");
    await keydown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe(first);
  });

  it("Escape closes and restores focus to the invoking element", async () => {
    const actions: PaletteAction[] = [{ id: "a", label: "Alpha", run: vi.fn() }];
    opener.focus();
    const onClose = await renderPalette(true, actions);
    const input = container.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(input);

    await keydown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();

    await renderPalette(false, actions, onClose);
    expect(document.activeElement).toBe(opener);
  });

  it("disabled actions show their reason and cannot run", async () => {
    const run = vi.fn();
    const actions: PaletteAction[] = [
      {
        id: "claim",
        label: "Claim all accrued funds",
        disabledReason: "Claim already in progress",
        run,
      },
    ];
    const onClose = await renderPalette(true, actions);
    const option = container.querySelector("[role='option']")!;
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(option.textContent).toContain("Claim already in progress");

    const input = container.querySelector<HTMLInputElement>("input")!;
    await keydown(input, { key: "Enter" });
    expect(run).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
