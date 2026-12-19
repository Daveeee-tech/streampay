// @vitest-environment jsdom

import axe from "axe-core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import TemplateGallery from "./TemplateGallery";
import type {
  GallerySnapshot,
  GalleryTemplate,
} from "@/lib/template-gallery";

const FETCHED_AT = "2026-12-18T12:00:00.000Z";
const FETCHED_MS = Date.parse(FETCHED_AT);

const TEMPLATES: GalleryTemplate[] = [
  {
    id: 1, version: 1, status: "Active", supersededBy: null,
    token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    tokenSymbol: "XLM", tokenDecimals: 7,
    durationSeconds: "2592000", cancelable: true, useOracle: true,
    minDeposit: "100000000", maxDeposit: "1000000000",
  },
  {
    id: 2, version: 3, status: "Active", supersededBy: null,
    token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    tokenSymbol: "USDC", tokenDecimals: 6,
    durationSeconds: "604800", cancelable: false, useOracle: false,
    minDeposit: "7000000", maxDeposit: "14000000",
  },
  {
    id: 3, version: 1, status: "Deprecated", supersededBy: null,
    token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    tokenSymbol: "XLM", tokenDecimals: 7,
    durationSeconds: "86400", cancelable: true, useOracle: false,
    minDeposit: "50000000", maxDeposit: "50000000",
  },
  {
    id: 4, version: 2, status: "Superseded", supersededBy: 5,
    token: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    tokenSymbol: null, tokenDecimals: null,
    durationSeconds: "7776000", cancelable: false, useOracle: true,
    minDeposit: "1000", maxDeposit: "2000",
  },
];

type LoadedSnapshot = Extract<GallerySnapshot, { status: "loaded" }>;
const loaded = (templates: GalleryTemplate[] = TEMPLATES): LoadedSnapshot => ({
  status: "loaded",
  templates,
  fetchedAt: FETCHED_AT,
  skippedEntries: 0,
  truncated: false,
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  document.documentElement.lang = "en";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(props: Partial<Parameters<typeof TemplateGallery>[0]> = {}) {
  act(() => {
    root.render(
      <TemplateGallery
        loadGallery={props.loadGallery ?? (async () => loaded())}
        initialSnapshot={props.initialSnapshot}
        clock={props.clock ?? (() => FETCHED_MS)}
      />
    );
  });
}

const text = (): string => container.textContent ?? "";
const buttons = (): HTMLButtonElement[] =>
  [...container.querySelectorAll("button")];
const buttonByText = (label: string): HTMLButtonElement | undefined =>
  buttons().find((button) => button.textContent?.trim() === label);

function setValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const prototype =
    element instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? "change" : "input", {
        bubbles: true,
      })
    );
  });
}

describe("TemplateGallery", () => {
  it("shows a labelled loading state, then the loaded gallery", async () => {
    let resolveLoad: (snapshot: GallerySnapshot) => void = () => {};
    const loadGallery = vi.fn(
      () => new Promise<GallerySnapshot>((resolve) => { resolveLoad = resolve; })
    );
    render({ loadGallery });
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Loading approved templates"
    );
    await act(async () => resolveLoad(loaded()));
    expect(text()).toContain("Showing 4 of 4 approved templates.");
    expect(text()).toContain(`Registry data fetched at ${FETCHED_AT}.`);
    expect(text()).not.toContain("Stale data");
  });

  it("badges deprecated/superseded and blocks them from instantiation", () => {
    render({ initialSnapshot: loaded() });
    const badges = [...container.querySelectorAll("[data-status]")].map(
      (badge) => badge.textContent
    );
    expect(badges).toEqual(["Active", "Active", "Deprecated", "Superseded"]);

    const useButtons = buttons().filter(
      (button) => button.textContent?.trim() === "Use this template"
    );
    expect(useButtons).toHaveLength(2);
    expect(useButtons.every((button) => button.disabled)).toBe(true);
    expect(text()).toContain("Deprecated; cannot be instantiated.");
    expect(text()).toContain("Superseded by template 5; cannot be instantiated.");

    // Only the two Active templates link toward the stream form, with
    // lineage (id + version) preserved in the handoff params.
    const links = [...container.querySelectorAll("a")].filter(
      (link) => link.textContent?.trim() === "Use this template"
    );
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute("href")).toContain("templateId=1");
    expect(links[0].getAttribute("href")).toContain("templateVersion=1");
    expect(links[1].getAttribute("href")).toContain("templateId=2");
    expect(links[1].getAttribute("href")).toContain("templateVersion=3");
  });

  it("renders unknown token metadata as labelled raw smallest units", () => {
    render({ initialSnapshot: loaded() });
    expect(text()).toContain(
      "1000–2000 smallest units (token metadata unavailable)"
    );
  });

  it("filters by search and token exactly, and clears", () => {
    render({ initialSnapshot: loaded() });
    const search = container.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search).not.toBeNull();
    setValue(search as HTMLInputElement, "usdc");
    expect(text()).toContain("Showing 1 of 4 approved templates.");
    expect(text()).toContain("Template 2 · version 3");
    expect(text()).not.toContain("Template 1 · version 1");

    setValue(search as HTMLInputElement, "nothing-matches");
    expect(text()).toContain("No templates match these filters");

    act(() => buttonByText("Clear filters")?.click());
    expect(text()).toContain("Showing 4 of 4 approved templates.");
  });

  it("compares two templates side by side with a cross-asset note", () => {
    render({ initialSnapshot: loaded() });
    const compareButtons = buttons().filter((button) =>
      button.getAttribute("aria-label")?.startsWith("Compare template")
    );
    expect(compareButtons).toHaveLength(4);
    expect(compareButtons[0].getAttribute("aria-pressed")).toBe("false");

    act(() => compareButtons[0].click());
    expect(compareButtons[0].getAttribute("aria-pressed")).toBe("true");
    expect(text()).toContain("1 template selected for comparison");

    act(() => compareButtons[1].click());
    expect(text()).toContain("Compare templates");
    expect(text()).toContain("different tokens");
    expect(text()).toContain("10–100 XLM");
    expect(text()).toContain("7–14 USDC");
    const table = container.querySelector("table");
    expect(table?.querySelector("caption")?.textContent).toContain("Template 1");
    expect(table?.querySelectorAll('th[scope="row"]').length).toBeGreaterThan(0);

    // A third selection is disabled until one is deselected.
    expect(compareButtons[2].disabled).toBe(true);
    act(() => compareButtons[0].click());
    expect(compareButtons[2].disabled).toBe(false);
  });

  it("handles 0 and 1 registry templates", () => {
    render({ initialSnapshot: loaded([]) });
    expect(text()).toContain("No approved templates yet");
    expect(container.querySelector("a")?.getAttribute("href")).toBe("/");

    act(() => root.unmount());
    root = createRoot(container);
    render({ initialSnapshot: loaded([TEMPLATES[0]]) });
    expect(text()).toContain("Showing 1 of 1 approved template.");
  });

  it("degrades to a labelled unavailable state and retries", async () => {
    const loadGallery = vi
      .fn<() => Promise<GallerySnapshot>>()
      .mockResolvedValueOnce(loaded());
    render({
      loadGallery,
      initialSnapshot: {
        status: "unavailable",
        reason: "NEXT_PUBLIC_STREAM_ADMIN_CONTRACT_ID is not set",
        fetchedAt: FETCHED_AT,
      },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "could not be read"
    );
    expect(text()).toContain("NEXT_PUBLIC_STREAM_ADMIN_CONTRACT_ID is not set");
    expect(text()).not.toContain("Template 1");

    await act(async () => buttonByText("Retry")?.click());
    expect(loadGallery).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Showing 4 of 4 approved templates.");
  });

  it("labels stale snapshots and partial registry loads", () => {
    render({
      initialSnapshot: { ...loaded(), skippedEntries: 2, truncated: true },
      clock: () => FETCHED_MS + 61_000,
    });
    expect(text()).toContain("Stale data");
    expect(text()).toContain("2 registry entries could not be loaded");
    expect(text()).toContain("more templates than this gallery loaded");
  });

  it("is axe-clean (WCAG AA tags) with labelled controls and ordered headings", async () => {
    render({ initialSnapshot: loaded() });
    const headings = [...container.querySelectorAll("h1, h2")].map(
      (heading) => heading.tagName
    );
    expect(headings[0]).toBe("H1");
    expect(headings.slice(1).every((tag) => tag === "H2")).toBe(true);
    for (const control of container.querySelectorAll("input, select")) {
      expect(control.id).not.toBe("");
      expect(
        container.querySelector(`label[for="${control.id}"]`)
      ).not.toBeNull();
    }
    const results = await axe.run(container, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"] },
    });
    expect(
      results.violations.map((violation) => `${violation.id}: ${violation.help}`)
    ).toEqual([]);
  });
});
