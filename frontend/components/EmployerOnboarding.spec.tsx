// @vitest-environment jsdom

import { act, type ComponentPropsWithoutRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmployerOnboarding from "./EmployerOnboarding";
import { LocaleProvider } from "@/lib/i18n/provider";
import {
  evaluateEmployerOnboarding,
  type EmployerOnboardingInput,
} from "@/lib/employer-onboarding";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: ComponentPropsWithoutRef<"a">) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

let root: Root;
let container: HTMLDivElement;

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

const empty: EmployerOnboardingInput = {
  address: "GEMPLOYER",
  loading: false,
  loadError: false,
  outgoingCount: 0,
  incomingCount: 0,
  networkMismatch: false,
  dismissed: false,
  retired: false,
};

async function render(input: EmployerOnboardingInput, handlers = {}) {
  const onPreset = vi.fn();
  const onDismiss = vi.fn();
  await act(async () =>
    root.render(
      <LocaleProvider locale="en">
        <EmployerOnboarding
          evaluation={evaluateEmployerOnboarding(input)}
          networkMismatch={input.networkMismatch}
          onPreset={onPreset}
          onDismiss={onDismiss}
          {...handlers}
        />
      </LocaleProvider>
    )
  );
  return { onPreset, onDismiss };
}

describe("EmployerOnboarding", () => {
  it("empty state: checklist, honest mechanics, docs link, presets", async () => {
    const { onPreset } = await render(empty);
    expect(container.textContent).toContain("Create your first payroll stream");
    expect(container.textContent).toContain("Wallet connected");
    expect(container.textContent).toContain("Funds lock upfront");
    expect(container.querySelector("a[href='/docs']")).not.toBeNull();

    const monthly = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Monthly salary")
    )!;
    await act(async () => monthly.click());
    expect(onPreset).toHaveBeenCalledWith(
      expect.objectContaining({ id: "monthly-salary", days: "30", cancelable: true })
    );
  });

  it("wrong-network checklist step is not checked off", async () => {
    await render({ ...empty, networkMismatch: true });
    expect(container.textContent).toContain("wrong network");
  });

  it("dismiss button reports dismissal", async () => {
    const { onDismiss } = await render(empty);
    const dismiss = container.querySelector<HTMLButtonElement>(
      "button[aria-label='Dismiss onboarding']"
    )!;
    await act(async () => dismiss.click());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["dismissed", { dismissed: true }],
    ["completed (has streams)", { outgoingCount: 1 }],
    ["loading", { loading: true }],
    ["error", { loadError: true }],
    ["incoming-only recipient", { incomingCount: 1 }],
  ])("renders nothing when %s", async (_name, patch) => {
    await render({ ...empty, ...patch });
    expect(container.textContent).not.toContain("first payroll stream");
  });
});
