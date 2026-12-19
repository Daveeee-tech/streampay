import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseSep38IndicativeResponse,
  fetchSep38IndicativeQuote,
  formatIndicativeFxDisplay,
  type Sep38QuoteRequest,
} from "./sep38-fx.ts";

describe("SEP-38 Indicative FX Quote Display (#797)", () => {
  const req: Sep38QuoteRequest = {
    anchorBaseUrl: "https://anchor.example.com/sep38",
    anchorName: "ExampleAnchor",
    sellAsset: "stellar:USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    buyAsset: "iso4217:USD",
    sellAmount: "100",
  };

  it("parses valid SEP-38 fixture, converts via pure bigint math, and rejects wrong asset issuer or malformed payloads", () => {
    const now = Date.parse("2026-06-01T12:00:00.000Z");
    const quote = parseSep38IndicativeResponse(
      {
        price: "0.9950",
        sell_asset: req.sellAsset,
        buy_asset: req.buyAsset,
        expires_at: "2026-06-01T12:05:00.000Z",
      },
      req,
      now,
    );

    const display = formatIndicativeFxDisplay({
      amountSmallestUnits: 1_000_000_000n, // 100.0000000 USDC (7 decimals)
      sellAssetDecimals: 7,
      buyAssetDecimals: 2,
      quote,
      nowMs: now + 30_000,
    });

    assert.equal(display.ok, true);
    if (!display.ok) return;
    assert.equal(display.indicative, true);
    assert.equal(display.source, "ExampleAnchor");
    assert.equal(display.convertedAmount, "100.50");
    assert.equal(display.ageSeconds, 30);
    assert.equal(display.stale, false);
    assert.match(display.label, /Indicative via ExampleAnchor/);

    // Wrong issuer rejected
    assert.throws(
      () =>
        parseSep38IndicativeResponse(
          {
            price: "1.00",
            sell_asset: "stellar:USDC:G_WRONG_ISSUER",
            buy_asset: req.buyAsset,
          },
          req,
          now,
        ),
      /asset mismatch/,
    );

    // Malformed price rejected
    assert.throws(() => parseSep38IndicativeResponse({ price: "not-a-number" }, req, now), /Malformed/);
  });

  it("hides expired/stale quotes, blocks mid-signing refresh, and degrades cleanly to token-only on error", async () => {
    const now = Date.parse("2026-06-01T12:00:00.000Z");
    const quote = parseSep38IndicativeResponse(
      { price: "1.00", expires_at: "2026-06-01T12:01:00.000Z" },
      req,
      now,
    );

    // Stale quote (> expiry) is NOT presented as current
    const stale = formatIndicativeFxDisplay({
      amountSmallestUnits: 100_000_000n,
      sellAssetDecimals: 7,
      buyAssetDecimals: 2,
      quote,
      nowMs: now + 61_000,
    });
    assert.equal(stale.ok, false);
    if (!stale.ok) {
      assert.equal(stale.stale, true);
      assert.equal(stale.fallbackDisplay, "token_only");
    }

    // Mid-signing refresh blocked
    const midSign = await fetchSep38IndicativeQuote(req, { signingInProgress: true });
    assert.equal(midSign.ok, false);

    // Endpoint failure degrades to token-only display
    const failed = await fetchSep38IndicativeQuote(req, {
      fetchImpl: async () => new Response("Service Unavailable", { status: 503 }),
    });
    assert.equal(failed.ok, false);
    if (!failed.ok) {
      assert.equal(failed.fallbackDisplay, "token_only");
    }
  });

  it("refuses plain http endpoints and sends the SEP-38 context", async () => {
    let fetched = "";
    const http = await fetchSep38IndicativeQuote(
      { ...req, anchorBaseUrl: "http://anchor.example.com/sep38" },
      { fetchImpl: async (url) => { fetched = String(url); return new Response("{}"); } },
    );
    assert.equal(http.ok, false);
    assert.equal(fetched, "");
    if (!http.ok) assert.match(http.reason, /https/);

    const ok = await fetchSep38IndicativeQuote(req, {
      fetchImpl: async (url) => {
        fetched = String(url);
        return new Response(JSON.stringify({ price: "1.00" }), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.equal(ok.ok, true);
    assert.match(fetched, /context=sep24/);

    const sep31 = await fetchSep38IndicativeQuote({ ...req, context: "sep31" }, {
      fetchImpl: async (url) => {
        fetched = String(url);
        return new Response(JSON.stringify({ price: "1.00" }), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.equal(sep31.ok, true);
    assert.match(fetched, /context=sep31/);
  });
});
