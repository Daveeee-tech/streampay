/**
 * SEP-38 Indicative FX Quote Client & Display Formatter (Issue #797)
 *
 * DISPLAY-ONLY: Indicative FX quotes are NEVER used for on-chain amounts,
 * accrual, or settlement. Signing payloads remain byte-identical with FX
 * display enabled or disabled.
 *
 * All amount conversions use pure `bigint` fixed-point arithmetic (zero float math).
 */

/** SEP-38 quote context: which Stellar flow the quote will be used in. */
export type Sep38Context = "sep6" | "sep24" | "sep31";

export interface Sep38QuoteRequest {
  /** User- or deployment-configured SEP-38 base URL (https only; never hard-coded as "the" price). */
  anchorBaseUrl: string;
  /** SEP-38 context sent to the anchor; defaults to "sep24" (interactive anchor flow). */
  context?: Sep38Context;
  /** Human-readable anchor label shown alongside every converted amount. */
  anchorName: string;
  /** Canonical SEP-38 asset identifier, e.g. "stellar:USDC:G..." */
  sellAsset: string;
  /** Canonical SEP-38 target asset, e.g. "iso4217:USD" */
  buyAsset: string;
  /** Sell amount as a decimal string (optional for /price). */
  sellAmount: string;
}

export interface Sep38IndicativeQuote {
  indicative: true;
  source: string;
  anchorBaseUrl: string;
  sellAsset: string;
  buyAsset: string;
  /** Decimal string price: sell_amount / buy_amount per SEP-38 specification. */
  price: string;
  quotedAtMs: number;
  expiresAtMs: number;
  quoteId?: string;
}

export interface FxDisplayResult {
  ok: true;
  indicative: true;
  source: string;
  convertedAmount: string;
  buyAsset: string;
  price: string;
  quotedAtIso: string;
  expiresAtIso: string;
  ageSeconds: number;
  stale: false;
  label: string;
}

export interface FxDisplayFallback {
  ok: false;
  fallbackDisplay: "token_only";
  stale: boolean;
  reason: string;
}

const DECIMAL_RE = /^\d+(?:\.\d+)?$/;

function parseDecimalToScaledBigInt(value: string, scaleDecimals: number): bigint {
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw new Error(`Invalid decimal value: '${value}'`);
  }
  const [whole, frac = ""] = trimmed.split(".");
  const padded = frac.padEnd(scaleDecimals, "0").slice(0, scaleDecimals);
  return BigInt(`${whole || "0"}${padded}`);
}

function formatScaledBigInt(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const str = abs.toString().padStart(decimals + 1, "0");
  if (decimals === 0) return `${negative ? "-" : ""}${str}`;
  const whole = str.slice(0, str.length - decimals);
  const frac = str.slice(str.length - decimals);
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

/**
 * Validates a raw SEP-38 /price or /quote JSON payload against the requested asset/issuer pair.
 * Rejects malformed payloads, wrong asset/issuer mismatches, or firm-only responses lacking price/expiry.
 */
export function parseSep38IndicativeResponse(
  raw: unknown,
  req: Sep38QuoteRequest,
  nowMs: number = Date.now(),
): Sep38IndicativeQuote {
  if (!raw || typeof raw !== "object") {
    throw new Error("Malformed SEP-38 response: expected JSON object.");
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.price !== "string" || !DECIMAL_RE.test(obj.price.trim()) || BigInt(obj.price.replace(".", "")) === 0n) {
    throw new Error("Malformed SEP-38 response: missing or non-positive price.");
  }

  // Exact asset code & issuer match when echoed by anchor
  if (typeof obj.sell_asset === "string" && obj.sell_asset !== req.sellAsset) {
    throw new Error(
      `SEP-38 asset mismatch: requested sell_asset '${req.sellAsset}', anchor returned '${obj.sell_asset}'.`,
    );
  }
  if (typeof obj.buy_asset === "string" && obj.buy_asset !== req.buyAsset) {
    throw new Error(
      `SEP-38 asset mismatch: requested buy_asset '${req.buyAsset}', anchor returned '${obj.buy_asset}'.`,
    );
  }

  // Reject firm quotes masquerading as indicative if explicitly flagged
  if (obj.quote_type === "firm") {
    throw new Error("Firm quotes are out of scope for display-only indicative FX.");
  }

  let expiresAtMs: number;
  if (typeof obj.expires_at === "string") {
    expiresAtMs = Date.parse(obj.expires_at);
    if (!Number.isFinite(expiresAtMs)) {
      throw new Error(`Malformed SEP-38 expires_at timestamp: '${obj.expires_at}'.`);
    }
  } else {
    // Indicative /price responses without explicit expires_at receive a conservative 60s TTL
    expiresAtMs = nowMs + 60_000;
  }

  return {
    indicative: true,
    source: req.anchorName,
    anchorBaseUrl: req.anchorBaseUrl,
    sellAsset: req.sellAsset,
    buyAsset: req.buyAsset,
    price: obj.price.trim(),
    quotedAtMs: nowMs,
    expiresAtMs,
    quoteId: typeof obj.id === "string" ? obj.id : undefined,
  };
}

/**
 * Fetches an indicative SEP-38 quote from a user-selected anchor endpoint.
 * Never throws on network/malformed errors — degrades cleanly to token-only display.
 */
export async function fetchSep38IndicativeQuote(
  req: Sep38QuoteRequest,
  options: {
    fetchImpl?: typeof fetch;
    nowMs?: number;
    /** When true (mid-signing), refuses to refresh or alter displayed quotes. */
    signingInProgress?: boolean;
  } = {},
): Promise<{ ok: true; quote: Sep38IndicativeQuote } | FxDisplayFallback> {
  if (options.signingInProgress) {
    return {
      ok: false,
      fallbackDisplay: "token_only",
      stale: false,
      reason: "FX quote refresh is disabled while transaction signing is in progress.",
    };
  }
  let anchorUrl: URL;
  try {
    anchorUrl = new URL(req.anchorBaseUrl);
  } catch {
    return {
      ok: false,
      fallbackDisplay: "token_only",
      stale: false,
      reason: "No valid user-selected SEP-38 anchor endpoint configured.",
    };
  }
  if (anchorUrl.protocol !== "https:") {
    return {
      ok: false,
      fallbackDisplay: "token_only",
      stale: false,
      reason: "SEP-38 anchor endpoint must use https; plain http is refused.",
    };
  }
  const context = req.context ?? "sep24";
  if (context !== "sep6" && context !== "sep24" && context !== "sep31") {
    return {
      ok: false,
      fallbackDisplay: "token_only",
      stale: false,
      reason: `Invalid SEP-38 context '${String(context)}'; expected sep6, sep24, or sep31.`,
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? Date.now();
  const url = new URL(`${req.anchorBaseUrl.replace(/\/+$/, "")}/price`);
  url.searchParams.set("sell_asset", req.sellAsset);
  url.searchParams.set("buy_asset", req.buyAsset);
  url.searchParams.set("sell_amount", req.sellAmount);
  url.searchParams.set("context", context);

  try {
    const res = await fetchImpl(url.toString(), {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      return {
        ok: false,
        fallbackDisplay: "token_only",
        stale: false,
        reason: `Anchor SEP-38 endpoint returned HTTP ${res.status}.`,
      };
    }
    const json = await res.json();
    const quote = parseSep38IndicativeResponse(json, req, nowMs);
    return { ok: true, quote };
  } catch (err: unknown) {
    return {
      ok: false,
      fallbackDisplay: "token_only",
      stale: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Converts integer smallest units (`bigint`) using a SEP-38 indicative price
 * (`buy = sell / price`) with pure bigint fixed-point arithmetic (floor rounding).
 * Refuses stale/expired quotes (`nowMs >= quote.expiresAtMs`) so expired rates
 * are never presented as current.
 */
export function formatIndicativeFxDisplay(params: {
  amountSmallestUnits: bigint;
  sellAssetDecimals: number;
  buyAssetDecimals: number;
  quote: Sep38IndicativeQuote | null | undefined;
  nowMs?: number;
}): FxDisplayResult | FxDisplayFallback {
  const { amountSmallestUnits, sellAssetDecimals, buyAssetDecimals, quote, nowMs = Date.now() } = params;

  if (!quote) {
    return {
      ok: false,
      fallbackDisplay: "token_only",
      stale: false,
      reason: "No indicative quote available.",
    };
  }

  if (nowMs >= quote.expiresAtMs) {
    return {
      ok: false,
      fallbackDisplay: "token_only",
      stale: true,
      reason: `Indicative quote from ${quote.source} expired at ${new Date(quote.expiresAtMs).toISOString()}.`,
    };
  }

  // Fixed-point bigint division:
  // sell = amountSmallestUnits / 10^sellAssetDecimals
  // buy_scaled = floor( (amountSmallestUnits * 10^(buyAssetDecimals + PRICE_SCALE)) / (price_scaled * 10^sellAssetDecimals) )
  const PRICE_SCALE = 12;
  const priceScaled = parseDecimalToScaledBigInt(quote.price, PRICE_SCALE);
  if (priceScaled <= 0n) {
    return {
      ok: false,
      fallbackDisplay: "token_only",
      stale: false,
      reason: "Invalid non-positive quote price.",
    };
  }

  const numerator =
    amountSmallestUnits * 10n ** BigInt(buyAssetDecimals + PRICE_SCALE);
  const denominator = priceScaled * 10n ** BigInt(sellAssetDecimals);
  const buyScaled = numerator / denominator; // deterministic floor rounding (no float math)

  const convertedAmount = formatScaledBigInt(buyScaled, buyAssetDecimals);
  const ageSeconds = Math.max(0, Math.floor((nowMs - quote.quotedAtMs) / 1000));

  return {
    ok: true,
    indicative: true,
    source: quote.source,
    convertedAmount,
    buyAsset: quote.buyAsset,
    price: quote.price,
    quotedAtIso: new Date(quote.quotedAtMs).toISOString(),
    expiresAtIso: new Date(quote.expiresAtMs).toISOString(),
    ageSeconds,
    stale: false,
    label: `~${convertedAmount} ${quote.buyAsset} (Indicative via ${quote.source}, ${ageSeconds}s ago)`,
  };
}

