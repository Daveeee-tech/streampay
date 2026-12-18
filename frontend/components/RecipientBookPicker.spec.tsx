// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/lib/i18n/provider";
import { makeFormatter } from "@/lib/i18n/format.ts";
import {
  addSavedRecipient,
  emptyAddressBook,
  loadAddressBook,
  recordRecentRecipient,
  saveAddressBook,
} from "@/lib/address-book";
import RecipientBookPicker from "./RecipientBookPicker";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const t = makeFormatter("en");
const ADDR_A = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const ADDR_B = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const SENDER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 100)).publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
  window.localStorage.clear();
});

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function renderPicker(currentAddress = "", onSelect = vi.fn()) {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en">
        <RecipientBookPicker sender={SENDER} currentAddress={currentAddress} onSelect={onSelect} />
      </LocaleProvider>
    );
  });
  return onSelect;
}

function buttonByText(text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === text
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

function buttonByAriaLabel(label: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!button) throw new Error(`button not found by aria-label: ${label}`);
  return button;
}

function formButton(text: string): HTMLButtonElement {
  const button = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[role="group"] button')
  ).find((candidate) => candidate.textContent?.trim() === text);
  if (!button) throw new Error(`form button not found: ${text}`);
  return button;
}

function searchInput(): HTMLInputElement {
  return container.querySelector<HTMLInputElement>('input[type="search"]')!;
}

describe("RecipientBookPicker", () => {
  it("shows an empty state that explains the feature and keeps the search available", async () => {
    await renderPicker();
    expect(container.textContent).toContain("No saved recipients yet");
    expect(container.textContent).toContain("type any Stellar address directly");
    expect(container.textContent).toContain("Saved only in this browser");
    expect(searchInput()).not.toBeNull();
    expect(container.querySelector('[aria-expanded="true"]')).not.toBeNull();
  });

  it("lists saved entries, filters by search and selects an entry", async () => {
    let book = emptyAddressBook();
    const first = addSavedRecipient(book, { address: ADDR_A, label: "Payroll", note: "salaries" }, t);
    if (!first.ok) throw new Error(first.error);
    book = first.book;
    const second = addSavedRecipient(book, { address: ADDR_B, label: "Bob", note: "design" }, t);
    if (!second.ok) throw new Error(second.error);
    book = second.book;
    saveAddressBook(SENDER, book, "testnet");

    const onSelect = await renderPicker();
    expect(container.textContent).toContain("Payroll");
    expect(container.textContent).toContain("Bob");

    await act(async () => typeInto(searchInput(), "bob"));
    expect(container.textContent).toContain("Bob");
    expect(container.textContent).not.toContain("Payroll");

    const bobButton = Array.from(container.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes("Bob")
    );
    expect(bobButton).toBeDefined();
    await act(async () => bobButton!.click());
    expect(onSelect).toHaveBeenCalledWith(ADDR_B);

    await act(async () => typeInto(searchInput(), "no-such-person"));
    expect(container.textContent).toContain("No recipient matches your search.");
  });

  it("renders markup and long labels as text with the full value in the title", async () => {
    const markupLabel = `<img src=x onerror="alert(1)"> 🚀 Long`;
    const longLabel = `${markupLabel} ${"x".repeat(300)}`;
    const added = addSavedRecipient(emptyAddressBook(), { address: ADDR_A, label: longLabel }, t);
    if (!added.ok) throw new Error(added.error);
    saveAddressBook(SENDER, added.book, "testnet");

    await renderPicker();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(markupLabel);
    const button = Array.from(container.querySelectorAll("button")).find((candidate) =>
      candidate.textContent?.includes(markupLabel)
    );
    expect(button?.getAttribute("title")).toContain(longLabel);
    const labelSpan = button?.querySelector("span");
    expect(labelSpan?.style.textOverflow).toBe("ellipsis");
  });

  it("adds, edits and deletes a saved recipient and rejects an invalid address", async () => {
    const onSelect = await renderPicker(ADDR_A);
    await act(async () => buttonByText("Save current recipient").click());

    let textInputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    expect(textInputs.length).toBe(2);
    await act(async () => {
      typeInto(textInputs[0]!, "Treasury");
      typeInto(textInputs[1]!, "Ops");
    });
    await act(async () => buttonByText("Save").click());

    expect(container.textContent).toContain("Treasury");
    expect(loadAddressBook(SENDER, "testnet").entries[0]).toMatchObject({
      label: "Treasury",
      note: "Ops",
      address: ADDR_A,
    });

    await act(async () => buttonByAriaLabel("Edit Treasury").click());
    textInputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    await act(async () => typeInto(textInputs[0]!, "Treasury 2"));
    await act(async () => buttonByText("Update").click());
    expect(container.textContent).toContain("Treasury 2");
    expect(loadAddressBook(SENDER, "testnet").entries[0]?.label).toBe("Treasury 2");

    await act(async () => buttonByAriaLabel("Delete Treasury 2").click());
    expect(container.textContent).not.toContain("Treasury 2");
    expect(container.textContent).toContain("No saved recipients yet");
    expect(loadAddressBook(SENDER, "testnet").entries).toEqual([]);
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    root = createRoot(container);
    await renderPicker("GINVALID");
    await act(async () => buttonByText("Save current recipient").click());
    textInputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    await act(async () => typeInto(textInputs[0]!, "Broken"));
    await act(async () => formButton("Save").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "valid Stellar address"
    );
    expect(loadAddressBook(SENDER, "testnet").entries).toEqual([]);
  });

  it("lets a recent recipient be saved with a label and removes it from recents", async () => {
    const book = recordRecentRecipient(emptyAddressBook(), ADDR_B, t, 50);
    saveAddressBook(SENDER, book, "testnet");

    await renderPicker();
    expect(container.textContent).toContain("Recent recipients");
    expect(container.textContent).not.toContain("Saved recipients");

    await act(async () => buttonByAriaLabel(`Save ${ADDR_B} with a label`).click());
    const textInputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    await act(async () => typeInto(textInputs[0]!, "Bob"));
    await act(async () => formButton("Save").click());

    expect(loadAddressBook(SENDER, "testnet").entries[0]).toMatchObject({
      address: ADDR_B,
      label: "Bob",
    });
    expect(loadAddressBook(SENDER, "testnet").recents).toEqual([]);
    expect(container.textContent).toContain("Saved recipients");
    expect(container.textContent).not.toContain("Recent recipients");
  });

  it("saves a contract address like any other recipient", async () => {
    const book = recordRecentRecipient(emptyAddressBook(), CONTRACT, t, 50);
    saveAddressBook(SENDER, book, "testnet");
    await renderPicker();
    await act(async () => buttonByAriaLabel(`Save ${CONTRACT} with a label`).click());
    const textInputs = container.querySelectorAll<HTMLInputElement>('input[type="text"]');
    await act(async () => typeInto(textInputs[0]!, "Multisig treasury"));
    await act(async () => formButton("Save").click());
    expect(loadAddressBook(SENDER, "testnet").entries[0]).toMatchObject({
      address: CONTRACT,
      label: "Multisig treasury",
    });
  });
});
