// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/network", () => ({
  explorerTxUrl: (hash: string) =>
    `https://stellar.expert/explorer/testnet/tx/${hash}`,
}));

vi.mock("@/lib/i18n/provider", async () => {
  const { makeFormatter } = await import("@/lib/i18n/format");
  const { formatTokenAmount } = await import("@/lib/i18n/amounts");
  return {
    LocaleProvider: ({ children }: { children: React.ReactNode }) => children,
    useLocale: () => ({
      t: makeFormatter("en"),
      locale: "en",
      formatToken: (raw: bigint, decimals: number) =>
        formatTokenAmount(raw, { locale: "en", decimals }),
    }),
  };
});

import StreamTimeline from "./StreamTimeline";
import { LocaleProvider } from "@/lib/i18n/provider";
import type { StreamView } from "@/lib/stream-types";

const stream: StreamView = {
  id: "7",
  sender: "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR",
  recipient: "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U",
  token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  deposit: "360000",
  withdrawn: "90000",
  startTime: 1000,
  endTime: 4600,
  cancelable: true,
  status: "Active",
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(fetchHistory: () => Promise<never> | Promise<{
  events: never[];
  next_cursor: null;
}>, tipLedger?: number) {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en">
        <StreamTimeline
          stream={stream}
          fetchHistory={fetchHistory as never}
          tipLedger={tipLedger}
        />
      </LocaleProvider>
    );
  });
}

describe("StreamTimeline", () => {
  it("indexer-down renders labelled snapshot fallback, no fabricated entries", async () => {
    await render(async () => {
      throw new Error("indexer down");
    });
    expect(
      container.querySelector('[data-testid="timeline-unavailable"]')?.textContent
    ).toContain("unavailable");
    expect(container.textContent).toContain("Contract snapshot");
    expect(container.querySelectorAll("li")).toHaveLength(1);
    // Claimable/refundable cannot be derived from deposit alone (paused or
    // rate-changed streams): shown unknown, with deposit/withdrawn only.
    expect(container.textContent).toContain(
      "Claimable and refundable unknown without indexer history"
    );
    expect(container.textContent).not.toMatch(/Claimable [0-9]/);
    expect(container.textContent).not.toMatch(/Refundable [0-9]/);
  });

  it("lagging indexer shows stale badge with last-synced ledger", async () => {
    await render(
      async () => ({
        events: [
          {
            seq: 1,
            event_id: "evt-1",
            name: "stream_created",
            ledger: 100,
            ledger_closed_at: new Date(1000 * 1000).toISOString(),
            tx_hash: "abc",
            payload: {
              sender: stream.sender,
              deposit: "360000",
              start_time: 1000,
              end_time: 4600,
            },
          },
        ] as never[],
        next_cursor: null,
        syncedLedger: 100,
      }),
      500
    );
    const stale = container.querySelector('[data-testid="timeline-stale"]');
    expect(stale?.textContent).toContain("100");
    expect(container.textContent).toContain("Stream created");
    expect(container.querySelector("a")?.getAttribute("href")).toContain("/tx/abc");
  });

  it("zero indexed events shows labelled snapshot, not an empty list", async () => {
    await render(async () => ({ events: [], next_cursor: null }));
    expect(container.textContent).toContain("Contract snapshot");
    expect(container.querySelectorAll("li")).toHaveLength(1);
    expect(container.textContent).not.toContain("No events yet");
    // Snapshot time is local read time, never labelled ledger time.
    expect(container.textContent).toContain("not ledger time");
    expect(container.textContent).not.toContain("Ledger time");
  });

  it("unknown freshness and truncation are surfaced, not hidden", async () => {
    await render(async () => ({
      events: [
        {
          seq: 1,
          event_id: "evt-1",
          name: "stream_created",
          ledger: 100,
          ledger_closed_at: new Date(1000 * 1000).toISOString(),
          tx_hash: "abc",
          payload: {
            sender: stream.sender,
            deposit: "360000",
            start_time: 1000,
            end_time: 4600,
          },
        },
      ] as never[],
      next_cursor: null,
      truncated: true,
    }) as never);
    expect(
      container.querySelector('[data-testid="timeline-freshness-unknown"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="timeline-truncated"]')
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="timeline-stale"]')
    ).toBeNull();
  });
});
