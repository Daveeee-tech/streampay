import { describe, expect, it } from "vitest";
import {
  AnchorHttpError,
  AnchorLiveClient,
  AnchorNotConfiguredError,
  AnchorStaleError,
  anchorConfigFromEnv,
  decimalToSmallestUnits,
  parseStellarToml,
} from "./anchor-live";

const TOML = `
# test anchor
TRANSFER_SERVER_SEP0024="https://anchor.example.com/sep24"
ANCHOR_QUOTE_SERVER="https://anchor.example.com/sep38"
WEB_AUTH_ENDPOINT="https://anchor.example.com/auth"
SIGNING_KEY="GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"

[[CURRENCIES]]
code="USDC"
TRANSFER_SERVER_SEP0024="https://evil.example.com/sep24"
`;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function tomlResponse(): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({}),
    text: async () => TOML,
  } as Response;
}

describe("anchor config + stellar.toml discovery", () => {
  it("fails closed when no anchor is configured", async () => {
    expect(anchorConfigFromEnv({})).toBeUndefined();
    expect(
      anchorConfigFromEnv({ NEXT_PUBLIC_ANCHOR_HOME_DOMAIN: "not a host!" })
    ).toBeUndefined();
    expect(
      anchorConfigFromEnv({
        NEXT_PUBLIC_ANCHOR_HOME_DOMAIN: "https://anchor.example.com",
      })
    ).toEqual({ homeDomain: "anchor.example.com" });

    const client = new AnchorLiveClient({
      homeDomain: undefined,
      fetchFn: (async () => {
        throw new Error("must not fetch when unconfigured");
      }) as typeof fetch,
    });
    await expect(client.discover()).rejects.toBeInstanceOf(
      AnchorNotConfiguredError
    );
    await expect(
      client.getSep38Quote({
        sellAsset: "stellar:USDC:GABC",
        buyAsset: "iso4217:NGN",
        sellAmount: "10",
      })
    ).rejects.toBeInstanceOf(AnchorNotConfiguredError);
  });

  it("parses only top-level HTTPS endpoints from stellar.toml", () => {
    const endpoints = parseStellarToml(TOML, "anchor.example.com");
    expect(endpoints.transferServerSep24).toBe(
      "https://anchor.example.com/sep24"
    );
    expect(endpoints.anchorQuoteServer).toBe(
      "https://anchor.example.com/sep38"
    );
    expect(() =>
      parseStellarToml(
        'TRANSFER_SERVER_SEP0024="http://anchor.example.com/sep24"',
        "anchor.example.com"
      )
    ).toThrow(/not an HTTPS URL/);
  });

  it("discovers endpoints from /.well-known/stellar.toml (mocked fetch)", async () => {
    const urls: string[] = [];
    const client = new AnchorLiveClient({
      homeDomain: "anchor.example.com",
      fetchFn: (async (url: string) => {
        urls.push(url);
        return tomlResponse();
      }) as typeof fetch,
    });
    const endpoints = await client.discover();
    expect(urls).toEqual([
      "https://anchor.example.com/.well-known/stellar.toml",
    ]);
    expect(endpoints.webAuthEndpoint).toBe("https://anchor.example.com/auth");
    // Cached: a second discover does not refetch.
    await client.discover();
    expect(urls).toHaveLength(1);
  });
});

describe("SEP-38 live quote", () => {
  function quoteClient(quoteBody: unknown, status = 200) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = new AnchorLiveClient({
      homeDomain: "anchor.example.com",
      authToken: "test-sep10-token",
      now: () => Date.parse("2026-12-18T12:00:00Z"),
      fetchFn: (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url.endsWith("/.well-known/stellar.toml")) return tomlResponse();
        return jsonResponse(quoteBody, status);
      }) as typeof fetch,
    });
    return { client, calls };
  }

  it("posts to /quote with SEP-10 bearer and returns a live-labelled quote", async () => {
    const { client, calls } = quoteClient({
      id: "quote-1",
      expires_at: "2026-12-18T12:05:00Z",
      total_price: "1500.5",
      price: "1500",
      sell_amount: "10",
      buy_amount: "15005",
      fee: { total: "5", asset: "iso4217:NGN" },
    });
    const quote = await client.getSep38Quote({
      sellAsset: "stellar:USDC:GABC",
      buyAsset: "iso4217:NGN",
      sellAmount: "10",
    });
    expect(quote.source).toBe("live_anchor");
    expect(quote.buyAmount).toBe("15005");
    expect(quote.feeTotal).toBe("5");
    const quoteCall = calls.find((c) => c.url.endsWith("/quote"));
    expect(quoteCall?.url).toBe("https://anchor.example.com/sep38/quote");
    expect(
      (quoteCall?.init?.headers as Record<string, string>).Authorization
    ).toBe("Bearer test-sep10-token");
    expect(JSON.parse(String(quoteCall?.init?.body))).toMatchObject({
      sell_asset: "stellar:USDC:GABC",
      buy_asset: "iso4217:NGN",
      sell_amount: "10",
      context: "sep24",
    });
  });

  it("rejects expired quotes and anchor 401s instead of simulating", async () => {
    const expired = quoteClient({
      id: "quote-old",
      expires_at: "2026-12-18T11:59:00Z",
      total_price: "1",
      price: "1",
      sell_amount: "10",
      buy_amount: "10",
    });
    await expect(
      expired.client.getSep38Quote({
        sellAsset: "stellar:USDC:GABC",
        buyAsset: "iso4217:NGN",
        sellAmount: "10",
      })
    ).rejects.toThrow(/already expired/);

    const unauthorized = quoteClient({ error: "unauthorized" }, 401);
    await expect(
      unauthorized.client.getSep38Quote({
        sellAsset: "stellar:USDC:GABC",
        buyAsset: "iso4217:NGN",
        sellAmount: "10",
      })
    ).rejects.toBeInstanceOf(AnchorHttpError);
  });

  it("converts decimal amounts to smallest units exactly, refusing to round", () => {
    expect(decimalToSmallestUnits("15005", 2)).toBe(1500500n);
    expect(decimalToSmallestUnits("1.5", 7)).toBe(15000000n);
    expect(() => decimalToSmallestUnits("1.234", 2)).toThrow(/refusing to round/);
  });
});

describe("SEP-24 live status polling", () => {
  it("polls /transaction until terminal and surfaces refunds", async () => {
    const statuses = ["pending_anchor", "refunded"];
    let call = 0;
    const client = new AnchorLiveClient({
      homeDomain: "anchor.example.com",
      authToken: "test-sep10-token",
      fetchFn: (async (url: string) => {
        if (url.endsWith("/.well-known/stellar.toml")) return tomlResponse();
        expect(url).toBe(
          "https://anchor.example.com/sep24/transaction?id=tx-9"
        );
        const status = statuses[Math.min(call++, statuses.length - 1)];
        return jsonResponse({
          transaction: {
            id: "tx-9",
            status,
            amount_in: "10",
            refunds:
              status === "refunded"
                ? { payments: [{ id: "abc123", amount: "10", fee: "0" }] }
                : undefined,
          },
        });
      }) as typeof fetch,
    });
    const seen: string[] = [];
    const final = await client.pollSep24Transaction("tx-9", {
      intervalMs: 0,
      sleep: async () => {},
      onUpdate: (s) => seen.push(s.status),
    });
    expect(seen).toEqual(["pending_anchor", "refunded"]);
    expect(final.source).toBe("live_anchor");
    expect(final.refunds).toEqual([{ id: "abc123", amount: "10", fee: "0" }]);
  });

  it("fails closed on stale data instead of returning the old status", async () => {
    let now = 1_000_000;
    let call = 0;
    const client = new AnchorLiveClient({
      homeDomain: "anchor.example.com",
      now: () => now,
      fetchFn: (async (url: string) => {
        if (url.endsWith("/.well-known/stellar.toml")) return tomlResponse();
        call += 1;
        if (call === 1) {
          return jsonResponse({
            transaction: { id: "tx-1", status: "pending_anchor" },
          });
        }
        now += 60_000; // anchor goes down; last success ages past the limit
        return jsonResponse({ error: "down" }, 503);
      }) as typeof fetch,
    });
    await expect(
      client.pollSep24Transaction("tx-1", {
        intervalMs: 0,
        maxAttempts: 5,
        staleAfterMs: 30_000,
        sleep: async () => {},
      })
    ).rejects.toBeInstanceOf(AnchorStaleError);
  });

  it("throws the anchor error when no poll ever succeeds", async () => {
    const client = new AnchorLiveClient({
      homeDomain: "anchor.example.com",
      fetchFn: (async (url: string) => {
        if (url.endsWith("/.well-known/stellar.toml")) return tomlResponse();
        return jsonResponse({ error: "down" }, 503);
      }) as typeof fetch,
    });
    await expect(
      client.pollSep24Transaction("tx-1", {
        intervalMs: 0,
        maxAttempts: 2,
        sleep: async () => {},
      })
    ).rejects.toBeInstanceOf(AnchorHttpError);
  });
});
