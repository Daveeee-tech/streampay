// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/lib/i18n/provider";
import { makeFormatter } from "@/lib/i18n/format.ts";
import { addSavedRecipient, emptyAddressBook, saveAddressBook } from "@/lib/address-book";
import type { StreamArgs } from "@/lib/stellar";
import StreamForm from "./StreamForm";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/stellar", () => ({
  NATIVE_XLM: "native",
  tokenContractId: () => "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  fetchAssetMeta: vi.fn(async () => ({ code: "XLM", decimals: 7 })),
}));
vi.mock("@/app/actions", () => ({
  readMultisigConfigAction: vi.fn(async () => null),
  readStreamPolicyAction: vi.fn(async () => null),
}));
vi.mock("@/lib/multisig", () => ({
  isContractAddress: (address: string) => address.startsWith("C"),
}));

const t = makeFormatter("en");
const ADDR_A = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const ADDR_B = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const SENDER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 100)).publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));

let root: Root;
let container: HTMLDivElement;
let onCreate: (args: StreamArgs) => Promise<void>;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onCreate = vi.fn(async () => {});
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

function buttonWithText(text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((candidate) =>
    candidate.textContent?.includes(text)
  );
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

async function renderForm() {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en">
        <StreamForm sender={SENDER} onCreate={onCreate} />
      </LocaleProvider>
    );
  });
  await act(async () => {});
}

function seedBook() {
  let book = emptyAddressBook();
  const first = addSavedRecipient(book, { address: ADDR_A, label: "Payroll" }, t);
  if (!first.ok) throw new Error(first.error);
  book = first.book;
  const second = addSavedRecipient(book, { address: CONTRACT, label: "Treasury multisig" }, t);
  if (!second.ok) throw new Error(second.error);
  book = second.book;
  saveAddressBook(SENDER, book, "testnet");
}

describe("StreamForm address book integration", () => {
  it("fills the recipient field from a saved entry and keeps validation and submit intact", async () => {
    seedBook();
    await renderForm();
    const recipient = container.querySelector<HTMLInputElement>('input[placeholder="G… / C…"]')!;

    await act(async () => buttonWithText("Payroll").click());
    expect(recipient.value).toBe(ADDR_A);
    expect(onCreate).not.toHaveBeenCalled();

    const days = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    await act(async () => typeInto(days, "0"));
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submit.click());
    expect(onCreate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Enter a duration in days greater than zero");

    await act(async () => typeInto(days, "30"));
    await act(async () => submit.click());
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ recipient: ADDR_A, days: "30" })
    );
  });

  it("keeps the contract recipient hint working after selecting a saved contract address", async () => {
    seedBook();
    await renderForm();
    await act(async () => buttonWithText("Treasury multisig").click());
    await act(async () => {});

    const recipient = container.querySelector<HTMLInputElement>('input[placeholder="G… / C…"]')!;
    expect(recipient.value).toBe(CONTRACT);
    expect(container.querySelector('[data-testid="multisig-recipient"]')?.textContent).toContain(
      "The recipient is a contract"
    );
  });

  it("shows the empty state without blocking manual recipient entry", async () => {
    await renderForm();
    expect(container.textContent).toContain("No saved recipients yet");

    const recipient = container.querySelector<HTMLInputElement>('input[placeholder="G… / C…"]')!;
    expect(recipient.disabled).toBe(false);
    expect(recipient.readOnly).toBe(false);
    await act(async () => typeInto(recipient, ADDR_B));
    expect(recipient.value).toBe(ADDR_B);
  });
});
