// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/lib/i18n/provider";
import type { StreamArgs } from "@/lib/stellar";
import {
  buildInstantiateHandoff,
  parseInstantiateHandoffParams,
  type FreshApprovedTemplate,
  type GalleryTemplate,
} from "@/lib/template-gallery";
import StreamForm from "./StreamForm";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/stellar", () => ({
  NATIVE_XLM: "native",
  tokenContractId: () => "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  fetchAssetMeta: vi.fn(async () => ({ code: "USDC", decimals: 7 })),
}));
vi.mock("@/app/actions", () => ({
  readMultisigConfigAction: vi.fn(async () => null),
  readStreamPolicyAction: vi.fn(async () => null),
  readApprovedTemplateAction: vi.fn(async () => null),
}));
// The trustline assistant (#865) reads the wallet; this suite has no wallet connected.
vi.mock("@/lib/wallet-context", () => ({
  useWallet: () => ({ address: null, network: null, signTransaction: vi.fn() }),
}));
vi.mock("@/lib/multisig", () => ({
  isContractAddress: (address: string) => address.startsWith("C"),
}));

const RECIPIENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const SENDER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 100)).publicKey();
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 9));

const TEMPLATE: GalleryTemplate = {
  id: 2,
  version: 3,
  status: "Active",
  supersededBy: null,
  token: TOKEN,
  tokenSymbol: "USDC",
  tokenDecimals: 7,
  durationSeconds: "604800",
  cancelable: false,
  useOracle: true,
  minDeposit: "7000000",
  maxDeposit: "14000000",
};

const FRESH: FreshApprovedTemplate = {
  id: 2,
  version: 3,
  token: TOKEN,
  durationSeconds: "604800",
  cancelable: false,
  useOracle: true,
  minDeposit: "7000000",
  maxDeposit: "14000000",
};

function handoff() {
  const parsed = parseInstantiateHandoffParams(
    new URL(buildInstantiateHandoff(TEMPLATE).url, "https://x.invalid").searchParams
  );
  if (!parsed) throw new Error("fixture handoff must parse");
  return parsed;
}

let root: Root;
let container: HTMLDivElement;
let onCreate: (args: StreamArgs) => Promise<void>;
let onCreateFromTemplate: (
  args: StreamArgs & { templateId: number; templateVersion: number }
) => Promise<void>;
let verifyTemplate: (
  templateId: number,
  templateVersion: number
) => Promise<FreshApprovedTemplate | null>;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  onCreate = vi.fn(async () => {});
  onCreateFromTemplate = vi.fn(async () => {});
  verifyTemplate = vi.fn(async () => FRESH);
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

async function renderForm() {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en">
        <StreamForm
          sender={SENDER}
          onCreate={onCreate}
          templateHandoff={handoff()}
          onCreateFromTemplate={onCreateFromTemplate}
          verifyTemplate={verifyTemplate}
        />
      </LocaleProvider>
    );
  });
  await act(async () => {});
}

async function fillAndSubmit(deposit: string) {
  const recipient = container.querySelector<HTMLInputElement>(
    'input[placeholder="G… / C…"]'
  )!;
  await act(async () => typeInto(recipient, RECIPIENT));
  const inputs = Array.from(container.querySelectorAll<HTMLInputElement>("input"));
  const depositInput = inputs.find((input) => input.inputMode === "numeric")!;
  await act(async () => typeInto(depositInput, deposit));
  const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await act(async () => submit.click());
  await act(async () => {});
}

describe("StreamForm gallery template checkout", () => {
  it("prefills and locks the approved fields, leaving deposit to the sender", async () => {
    await renderForm();

    expect(container.textContent).toContain("Using approved template 2 · version 3");
    expect(container.textContent).toContain("locked to the approved template");
    expect(container.textContent).toContain(
      "Deposit must be between 7000000 and 14000000 smallest token units"
    );
    expect(container.textContent).toContain("Uses oracle: Yes");

    const selects = Array.from(container.querySelectorAll<HTMLSelectElement>("select"));
    expect(selects[0].value).toBe("contract");
    expect(selects[0].disabled).toBe(true);
    expect(selects[1].value).toBe("no");
    expect(selects[1].disabled).toBe(true);

    const token = Array.from(container.querySelectorAll<HTMLInputElement>("input")).find(
      (input) => input.value === TOKEN
    )!;
    expect(token.disabled).toBe(true);

    const days = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    expect(days.value).toBe("7");
    expect(days.disabled).toBe(true);

    const deposit = Array.from(
      container.querySelectorAll<HTMLInputElement>("input")
    ).find((input) => input.inputMode === "numeric")!;
    expect(deposit.value).toBe("");
    expect(deposit.disabled).toBe(false);
  });

  it("re-reads the template before signing and instantiates the pinned version", async () => {
    await renderForm();
    await fillAndSubmit("10000000");

    expect(verifyTemplate).toHaveBeenCalledWith(2, 3);
    expect(onCreate).not.toHaveBeenCalled();
    expect(onCreateFromTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: 2,
        templateVersion: 3,
        token: TOKEN,
        recipient: RECIPIENT,
        deposit: "10000000",
        days: "7",
        cancelable: false,
      })
    );
  });

  it("blocks signing when the fresh template drifted from the link", async () => {
    verifyTemplate = vi.fn(async () => ({ ...FRESH, cancelable: true }));
    await renderForm();
    await fillAndSubmit("10000000");

    expect(onCreateFromTemplate).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("signing is blocked");
  });

  it("blocks signing when the template cannot be re-read", async () => {
    verifyTemplate = vi.fn(async () => null);
    await renderForm();
    await fillAndSubmit("10000000");

    expect(onCreateFromTemplate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("could not be re-read onchain");
  });

  it("rejects an out-of-bounds deposit before any re-read or signing", async () => {
    await renderForm();
    await fillAndSubmit("6999999");

    expect(verifyTemplate).not.toHaveBeenCalled();
    expect(onCreateFromTemplate).not.toHaveBeenCalled();
    expect(container.textContent).toContain("outside the template bounds");
  });
});
