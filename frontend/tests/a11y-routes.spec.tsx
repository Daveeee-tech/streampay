// @vitest-environment jsdom
/**
 * Real-route WCAG 2.2 AA gate (#842).
 *
 * Renders the actual Next.js page components for every app route (not
 * hand-written HTML snapshots) inside the same providers the root layout
 * uses, then runs axe-core against the rendered DOM. Chain/indexer/API
 * reads are fixture-stubbed at the module boundary (@/lib/stellar,
 * @/lib/stellar-read, @/app/actions, @/lib/governance-client, fetch,
 * Freighter) so pages render their real initial/loaded DOM — including
 * the async server pages, which are awaited with fixture params — without
 * a wallet, live chain, or network. The route inventory in
 * test/a11y.test.ts fails when a new route appears without being rendered
 * here or recorded uncovered with a reason.
 */
import { act, type ComponentPropsWithoutRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import axe from "axe-core";
import { LocaleProvider } from "@/lib/i18n/provider";
import { ThemeProvider } from "@/components/ThemeProvider";
import { ToastProvider } from "@/components/toast";
import { WalletProvider } from "@/lib/wallet-context";
import HomePage from "@/app/page";
import AddressPage from "@/app/address/[addr]/page";
import AnalyticsPage from "@/app/analytics/page";
import BenchmarksPage from "@/app/benchmarks/page";
import EmbedFramePage from "@/app/embed/frame/page";
import GovernancePage from "@/app/governance/page";
import PasskeyPage from "@/app/passkey/page";
import PaymentLinkPage from "@/app/pay/[ref]/page";
import SettingsPage from "@/app/settings/page";
import NotificationsSettingsPage from "@/app/settings/notifications/page";
import TelemetrySettingsPage from "@/app/settings/telemetry/page";
import WebhooksSettingsPage from "@/app/settings/webhooks/page";
import CalendarSettingsPage from "@/app/settings/calendar/page";
import SimulatorPage from "@/app/simulator/page";
import StreamPage from "@/app/stream/[id]/page";
import TxBuilderPage from "@/app/tx-builder/page";
import RumPage from "@/app/rum/page";
import DocsPage from "@/app/docs/page";
import ComparePage from "@/app/compare/page";
import ListingsPage from "@/app/listings/page";
import TemplatesPage from "@/app/templates/page";
import TemplateHistoryPage from "@/app/templates/[id]/history/page";

const RECIPIENT = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";

const fixtures = vi.hoisted(() => {
  const now = Math.floor(Date.now() / 1000);
  const stream = {
    id: "42",
    sender: "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR",
    recipient: "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U",
    token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    deposit: "1000000000",
    withdrawn: "250000000",
    startTime: now - 86_400,
    endTime: now + 86_400 * 29,
    cancelable: true,
    status: "Active",
  };
  const policy = {
    minRate: "1",
    maxRate: "100",
    minDuration: "60",
    maxDuration: "86400",
    minDeposit: "100",
  };
  return {
    stream,
    nav: { search: "", params: {} as Record<string, string> },
    governanceSnapshot: {
      initialized: true,
      signers: [stream.sender, stream.recipient],
      vetoWindow: 86_400n,
      proposalCount: 1n,
      proposals: [
        {
          id: "1",
          action: { variant: "SetStreamPolicy", payload: [null, policy] },
          proposedBy: stream.sender,
          proposedAt: BigInt(now),
          executableAt: BigInt(now + 3_600),
          signers: [stream.sender],
          vetoed: false,
          executed: false,
        },
      ],
      governor: stream.sender,
      pendingGovernor: null,
      policyAdmin: "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG",
      pendingPolicyAdmin: null,
      policyTimelockDelay: 86_400n,
      globalPolicy: policy,
      assets: [{ asset: stream.token, allowed: true, queued: null }],
      ledgerTimestamp: BigInt(now),
    },
  };
});

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: ComponentPropsWithoutRef<"a">) => (
    <a href={typeof href === "string" ? href : "#"} {...props}>
      {children}
    </a>
  ),
}));
vi.mock("next/script", () => ({ default: () => null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(fixtures.nav.search),
  useParams: () => fixtures.nav.params,
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
}));

// Chain reads: keep every real export, fixture only the network reads the
// pages perform on mount.
vi.mock("@/lib/stellar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/stellar")>();
  const s = fixtures.stream;
  return {
    ...actual,
    readStream: vi.fn(async () => s),
    readAvailable: vi.fn(async () => 123_450_000n),
    readRateSegments: vi.fn(async () => null),
    readRefundTarget: vi.fn(async () => null),
    readSponsor: vi.fn(async () => null),
    readBeneficiaryKey: vi.fn(async () => null),
    fetchStreamsFor: vi.fn(async () => [s]),
    fetchAssetMeta: vi.fn(async () => ({ code: "XLM", decimals: 7 })),
    fetchAddressStreamsPage: vi.fn(async () => ({
      streams: [s],
      asOfTimestamp: Math.floor(Date.now() / 1000),
      nextCursor: null,
      prevCursor: null,
      hasMore: false,
      hasPrev: false,
      totalMatching: 1,
    })),
  };
});
// stellar-read imports "server-only", so it cannot be spread via
// importOriginal in jsdom; the stream page only needs this one read.
vi.mock("@/lib/stellar-read", () => ({
  readStreamOptional: vi.fn(async () => fixtures.stream),
  readTemplateVersionHistory: vi.fn(async () => ({
    latestVersion: 2,
    entries: [
      {
        id: 7,
        version: 2,
        token: fixtures.stream.token,
        durationSeconds: "86400",
        cancelable: true,
        useOracle: false,
        minDeposit: "100",
        maxDeposit: "1000000",
        createdAt: String(Math.floor(Date.now() / 1000)),
      },
      {
        id: 7,
        version: 1,
        token: fixtures.stream.token,
        durationSeconds: "43200",
        cancelable: true,
        useOracle: false,
        minDeposit: "100",
        maxDeposit: "1000000",
        createdAt: String(Math.floor(Date.now() / 1000) - 3600),
      },
    ],
    gaps: [],
  })),
}));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: () => undefined })),
  headers: vi.fn(async () => new Headers()),
}));
vi.mock("@/app/actions", () => ({
  readStreamAction: vi.fn(async () => fixtures.stream),
  readAvailableAction: vi.fn(async () => "123450000"),
  readApprovedTemplateAction: vi.fn(async () => null),
  readTemplateGalleryAction: vi.fn(async () => ({ status: "unavailable", reason: "fixture", fetchedAt: new Date().toISOString() })),
  readAssetPreflightAction: vi.fn(async () => null),
  readRefundTargetAction: vi.fn(async () => null),
  fetchStreamIdsPageAction: vi.fn(async () => ({ ids: [], nextCursor: null })),
  readStreamPolicyAction: vi.fn(async () => null),
  readTemplatePolicyAction: vi.fn(async () => ({
    status: "loaded" as const,
    policy: {
      minDeposit: "100",
      minDuration: 60,
      maxDuration: 86_400,
      minRate: "1",
      maxRate: "100",
    },
    assetAllowed: true,
    source: "global" as const,
    fetchedAt: new Date().toISOString(),
  })),
  readMultisigConfigAction: vi.fn(async () => null),
  readPaymentLinkAction: vi.fn(async () => ({
    valid: true,
    decoded: {
      version: 1,
      streamId: fixtures.stream.id,
      contractHint: fixtures.stream.token,
      blindedRecipient: "fixture-blinded-recipient",
      salt: "fixture-salt",
    },
    stream: fixtures.stream,
    available: "123450000",
  })),
  createPaymentLinkAction: vi.fn(async () => "fixture-ref"),
}));
vi.mock("@/lib/governance-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/governance-client")>();
  return {
    ...actual,
    readGovernanceSnapshot: vi.fn(async () => fixtures.governanceSnapshot),
    prepareGovernanceMutation: vi.fn(async () => ({
      xdr: "prepared-xdr",
      minFee: "123",
      preparedAt: Date.now(),
    })),
    submitPreparedGovernanceMutation: vi.fn(async () => ({
      txHash: "fixture-tx-hash",
      result: null,
    })),
    readAssetPolicy: vi.fn(async () => null),
    readAssetImpactPreview: vi.fn(async () => ({})),
  };
});
vi.mock("@stellar/freighter-api", () => {
  const api = {
    isConnected: vi.fn(async () => ({ isConnected: false })),
    requestAccess: vi.fn(async () => ({ address: "", error: undefined })),
    getAddress: vi.fn(async () => ({ address: "", error: undefined })),
    getNetwork: vi.fn(async () => ({
      network: "TESTNET",
      networkPassphrase: "Test SDF Network ; September 2015",
    })),
    signMessage: vi.fn(async () => ({ signedMessage: "", signerAddress: "" })),
    signTransaction: vi.fn(async () => ({ signedTxXdr: "", signerAddress: "" })),
  };
  return { ...api, default: api };
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  document.documentElement.lang = "en";
  document.title = "StreamPay — streaming payments on Stellar";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  fixtures.nav.search = "";
  fixtures.nav.params = {};
  // jsdom lacks these layout observers; pages only use them for sizing.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    }
  );
  // Pages that fetch on mount get empty-but-valid responses shaped like
  // their real APIs; the gate audits the real DOM they render from them.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      const body = url.includes("/api/webhooks")
        ? []
        : {
            enabled: true,
            summary: [],
            listings: [],
            items: [],
            data: [],
            subscriptions: [],
            staleness: null,
          };
      return { ok: true, status: 200, json: async () => body };
    })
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
          <WalletProvider>
            <ToastProvider>{page}</ToastProvider>
          </WalletProvider>
        </ThemeProvider>
      </LocaleProvider>
    );
  });
  // Flush mount effects: fixture reads resolve immediately, a few pages
  // defer their first load behind a 0ms timer (governance).
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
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
  it("/ renders the real page with no axe violations", async () => {
    await renderPage(<HomePage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/");
  });

  it("/address/[addr] renders the real page with no axe violations", async () => {
    const page = await AddressPage({
      params: Promise.resolve({ addr: RECIPIENT }),
      searchParams: Promise.resolve({}),
    });
    await renderPage(page);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/address/[addr]");
  });

  it("/analytics renders the real page with no axe violations", async () => {
    await renderPage(<AnalyticsPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/analytics");
  });

  it("/benchmarks renders the real page with no axe violations", async () => {
    await renderPage(<BenchmarksPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/benchmarks");
  });

  it("/embed/frame renders the real page with no axe violations", async () => {
    fixtures.nav.search =
      "streamId=42&mode=read&theme=dark&widgetId=fixture-widget" +
      "&origin=https%3A%2F%2Fhost.example";
    await renderPage(<EmbedFramePage />);
    await expectNoAxeViolations("/embed/frame");
  });

  it("/governance renders the real page with no axe violations", async () => {
    await renderPage(<GovernancePage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/governance");
  });

  it("/passkey renders the real page with no axe violations", async () => {
    await renderPage(<PasskeyPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/passkey");
  });

  it("/pay/[ref] renders the real page with no axe violations", async () => {
    const page = await PaymentLinkPage({
      params: Promise.resolve({ ref: "fixture-ref" }),
    });
    await renderPage(page);
    await expectNoAxeViolations("/pay/[ref]");
  });

  it("/settings renders the real page with no axe violations", async () => {
    await renderPage(<SettingsPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/settings");
  });

  it("/settings/notifications renders the real page with no axe violations", async () => {
    await renderPage(<NotificationsSettingsPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/settings/notifications");
  });

  it("/settings/telemetry renders the real page with no axe violations", async () => {
    await renderPage(<TelemetrySettingsPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/settings/telemetry");
  });

  it("/settings/webhooks renders the real page with no axe violations", async () => {
    await renderPage(<WebhooksSettingsPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/settings/webhooks");
  });

  it("/settings/calendar renders the real page with no axe violations", async () => {
    await renderPage(<CalendarSettingsPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/settings/calendar");
  });

  it("/simulator renders the real page with no axe violations", async () => {
    await renderPage(<SimulatorPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/simulator");
  });

  it("/stream/[id] renders the real page with no axe violations", async () => {
    fixtures.nav.params = { id: "42" };
    const page = await StreamPage({
      params: Promise.resolve({ id: "42" }),
    });
    await renderPage(page);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/stream/[id]");
  });

  it("/tx-builder renders the real page with no axe violations", async () => {
    await renderPage(<TxBuilderPage />);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/tx-builder");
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

  it("/templates renders the real page with no axe violations", async () => {
    await renderPage(<TemplatesPage />);
    await expectNoAxeViolations("/templates");
  });

  it("/templates/[id]/history renders the real page with no axe violations", async () => {
    const page = await TemplateHistoryPage({
      params: Promise.resolve({ id: "7" }),
      searchParams: Promise.resolve({}),
    });
    await renderPage(page);
    expect(container.querySelector("h1")?.textContent).toBeTruthy();
    await expectNoAxeViolations("/templates/[id]/history");
  });
});

