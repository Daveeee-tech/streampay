// @vitest-environment jsdom
/**
 * Real-route WCAG 2.2 AA gate (#842).
 *
 * Renders the actual Next.js page components below (not hand-written HTML
 * snapshots) inside the same providers the root layout uses, then runs
 * axe-core against the rendered DOM. Routes that need a connected wallet,
 * live chain data, or search params are NOT claimed here — they are listed
 * as uncovered in test/a11y.test.ts, which fails when a new route appears
 * without being classified either way.
 */
import { act, type ComponentPropsWithoutRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axe from "axe-core";
import { LocaleProvider } from "@/lib/i18n/provider";
import { ThemeProvider } from "@/components/ThemeProvider";
import { WalletProvider } from "@/lib/wallet-context";
import SettingsPage from "@/app/settings/page";
import TelemetrySettingsPage from "@/app/settings/telemetry/page";
import RumPage from "@/app/rum/page";
import DocsPage from "@/app/docs/page";
import ComparePage from "@/app/compare/page";
import ListingsPage from "@/app/listings/page";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: ComponentPropsWithoutRef<"a">) => (
    <a href={typeof href === "string" ? href : "#"} {...props}>
      {children}
    </a>
  ),
}));
vi.mock("next/script", () => ({ default: () => null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  document.documentElement.lang = "en";
  document.title = "StreamPay — streaming payments on Stellar";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // Pages that fetch on mount get an empty-but-valid response; the gate
  // audits the real initial/empty-state DOM they render.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ enabled: true, summary: [], listings: [], items: [] }),
    }))
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderPage(page: ReactElement): Promise<void> {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en">
        <ThemeProvider>
          <WalletProvider>{page}</WalletProvider>
        </ThemeProvider>
      </LocaleProvider>
    );
  });
  // Flush mount effects (fetch stubs resolve immediately).
  await act(async () => {});
}

async function expectNoAxeViolations(route: string): Promise<void> {
  const results = await axe.run(container, {
    runOnly: { type: "tag", values: ["wcag2aa", "wcag21aa", "wcag22aa", "best-practice"] },
  });
  const details = results.violations
    .map(
      (v) =>
        `[${v.id}] ${v.help} (impact: ${v.impact ?? "unknown"})\n` +
        v.nodes.map((n) => `  • ${n.html}`).join("\n")
    )
    .join("\n\n");
  expect(results.violations, `${route} axe violations:\n${details}`).toEqual([]);
}

describe("real-route WCAG 2.2 AA gate (#842)", () => {
  it("/settings renders the real page with no axe violations", async () => {
    await renderPage(<SettingsPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/settings");
  });

  it("/settings/telemetry renders the real page with no axe violations", async () => {
    await renderPage(<TelemetrySettingsPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/settings/telemetry");
  });

  it("/rum renders the real page with no axe violations", async () => {
    await renderPage(<RumPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/rum");
  });

  it("/docs renders the real page with no axe violations", async () => {
    await renderPage(<DocsPage />);
    await expectNoAxeViolations("/docs");
  });

  it("/compare renders the real page with no axe violations", async () => {
    await renderPage(<ComparePage />);
    await expectNoAxeViolations("/compare");
  });

  it("/listings renders the real page with no axe violations", async () => {
    await renderPage(<ListingsPage />);
    await expectNoAxeViolations("/listings");
  });
});
