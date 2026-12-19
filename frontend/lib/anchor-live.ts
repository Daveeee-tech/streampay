/**
 * Live anchor client: SEP-1 discovery, SEP-38 quotes, SEP-24 status polling.
 *
 * Fail-closed contract:
 * - No configured anchor home domain => `AnchorNotConfiguredError`; callers
 *   must fall back to explicitly-labelled user-entered values, never to a
 *   fabricated quote/status.
 * - Discovery reads `https://<homeDomain>/.well-known/stellar.toml` and only
 *   trusts top-level `TRANSFER_SERVER_SEP0024` / `ANCHOR_QUOTE_SERVER` /
 *   `WEB_AUTH_ENDPOINT` values over HTTPS (localhost HTTP allowed for dev).
 * - A SEP-38 quote whose `expires_at` has passed is rejected, not returned.
 * - SEP-24 polling never presents stale data as live: if polling fails and
 *   the last successful fetch is older than `staleAfterMs`, it throws
 *   `AnchorStaleError` instead of returning the old status.
 *
 * Auth: SEP-38 `POST /quote` and SEP-24 `GET /transaction` normally require
 * a SEP-10 JWT. This client accepts an in-memory token (string or provider
 * callback) obtained from the user's own anchor session; it never stores it
 * and there is deliberately no env var for it (a `NEXT_PUBLIC_*` token would
 * ship to every browser). Without a token the anchor's 401 surfaces as an
 * `AnchorHttpError` — fail-closed, not simulated.
 */

export type AnchorFetch = typeof globalThis.fetch;

export class AnchorNotConfiguredError extends Error {
  constructor() {
    super(
      "No anchor is configured (set NEXT_PUBLIC_ANCHOR_HOME_DOMAIN). No live quote or status was fetched."
    );
    this.name = "AnchorNotConfiguredError";
  }
}

export class AnchorDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnchorDiscoveryError";
  }
}

export class AnchorHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "AnchorHttpError";
    this.status = status;
  }
}

export class AnchorStaleError extends Error {
  readonly lastFetchedAt: number;
  constructor(lastFetchedAt: number, staleAfterMs: number) {
    super(
      `Anchor status is stale: last successful fetch was ${new Date(lastFetchedAt).toISOString()}, ` +
        `older than the ${staleAfterMs}ms freshness limit. Refusing to present it as live.`
    );
    this.name = "AnchorStaleError";
    this.lastFetchedAt = lastFetchedAt;
  }
}

export interface AnchorConfig {
  homeDomain: string;
}

const HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

/**
 * Reads the configured anchor from env. Returns undefined when unset or
 * invalid — callers treat that as "not configured" and fail closed.
 * Accepts a bare hostname (`anchor.example.com`) or an https URL whose
 * host is used; anything else is rejected rather than guessed at.
 */
export function anchorConfigFromEnv(
  env?: Record<string, string | undefined>
): AnchorConfig | undefined {
  // Direct member access so Next.js inlines NEXT_PUBLIC_* into the browser
  // bundle; reading it off a passed-around process.env object would not.
  const raw = (
    env ? env.NEXT_PUBLIC_ANCHOR_HOME_DOMAIN : process.env.NEXT_PUBLIC_ANCHOR_HOME_DOMAIN
  )?.trim();
  if (!raw) return undefined;
  let host = raw;
  if (raw.includes("://")) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:") return undefined;
      host = url.hostname;
    } catch {
      return undefined;
    }
  }
  host = host.replace(/\/+$/, "").toLowerCase();
  if (host !== "localhost" && !HOSTNAME_RE.test(host)) return undefined;
  return { homeDomain: host };
}

export interface AnchorEndpoints {
  homeDomain: string;
  transferServerSep24?: string;
  anchorQuoteServer?: string;
  webAuthEndpoint?: string;
}

function isAllowedAnchorUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return (
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

/**
 * Parses the top-level string keys StreamPay needs from a stellar.toml.
 * Only keys before the first `[section]` header are trusted (SEP-1 puts
 * these at top level; a `[[CURRENCIES]]` block must not override them).
 */
export function parseStellarToml(
  text: string,
  homeDomain: string
): AnchorEndpoints {
  const found: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) break;
    const match = trimmed.match(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*(?:#.*)?$/);
    if (match && !(match[1] in found)) found[match[1]] = match[2];
  }
  const pick = (key: string): string | undefined => {
    const value = found[key]?.trim();
    if (!value) return undefined;
    if (!isAllowedAnchorUrl(value)) {
      throw new AnchorDiscoveryError(
        `stellar.toml ${key} is not an HTTPS URL; refusing to use it.`
      );
    }
    return value.replace(/\/+$/, "");
  };
  return {
    homeDomain,
    transferServerSep24: pick("TRANSFER_SERVER_SEP0024"),
    anchorQuoteServer: pick("ANCHOR_QUOTE_SERVER"),
    webAuthEndpoint: pick("WEB_AUTH_ENDPOINT"),
  };
}

export interface Sep38Quote {
  source: "live_anchor";
  id: string;
  expiresAt: string;
  totalPrice: string;
  price: string;
  sellAsset: string;
  sellAmount: string;
  buyAsset: string;
  buyAmount: string;
  feeTotal?: string;
  feeAsset?: string;
  fetchedAt: number;
}

export interface Sep38QuoteRequest {
  /** SEP-38 asset identifier, e.g. `stellar:USDC:G...` or `iso4217:NGN`. */
  sellAsset: string;
  buyAsset: string;
  /** Exactly one of sellAmount / buyAmount, decimal string. */
  sellAmount?: string;
  buyAmount?: string;
  context?: "sep6" | "sep24" | "sep31";
  countryCode?: string;
  expireAfter?: string;
}

export interface Sep24TransactionStatus {
  source: "live_anchor";
  id: string;
  status: string;
  amountIn?: string;
  amountOut?: string;
  amountFee?: string;
  stellarTransactionId?: string;
  refunds: Array<{ id: string; amount: string; fee?: string }>;
  fetchedAt: number;
}

export const SEP24_TERMINAL_STATUSES = new Set([
  "completed",
  "error",
  "refunded",
  "expired",
  "no_market",
  "too_small",
  "too_large",
]);

const DECIMAL_RE = /^\d+(\.\d+)?$/;

function requireDecimal(value: unknown, field: string): string {
  if (typeof value !== "string" || !DECIMAL_RE.test(value) || Number(value) <= 0) {
    throw new AnchorDiscoveryError(
      `Anchor returned an invalid ${field}; refusing to use the response.`
    );
  }
  return value;
}

export interface AnchorLiveClientOptions {
  homeDomain?: string;
  fetchFn?: AnchorFetch;
  /** SEP-10 JWT from the user's anchor session, or a provider for one. Memory-only. */
  authToken?: string | (() => string | undefined | Promise<string | undefined>);
  timeoutMs?: number;
  now?: () => number;
}

export class AnchorLiveClient {
  private readonly homeDomain?: string;
  private readonly fetchFn: AnchorFetch;
  private readonly authToken?: AnchorLiveClientOptions["authToken"];
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private discovery?: Promise<AnchorEndpoints>;

  constructor(options: AnchorLiveClientOptions = {}) {
    // An explicitly-passed homeDomain (even undefined = unconfigured, for
    // tests) wins over env; omitting it reads NEXT_PUBLIC_ANCHOR_HOME_DOMAIN.
    this.homeDomain =
      "homeDomain" in options
        ? options.homeDomain
        : anchorConfigFromEnv()?.homeDomain;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.authToken = options.authToken;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.now = options.now ?? Date.now;
  }

  get configured(): boolean {
    return Boolean(this.homeDomain);
  }

  private async request(
    url: string,
    init: { method?: string; body?: string; auth?: boolean } = {}
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (init.body) headers["Content-Type"] = "application/json";
    if (init.auth) {
      const token =
        typeof this.authToken === "function"
          ? await this.authToken()
          : this.authToken;
      if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
    }
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: init.method ?? "GET",
        headers,
        body: init.body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new AnchorDiscoveryError(
        `Network error contacting anchor: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!res.ok) {
      throw new AnchorHttpError(
        res.status,
        res.status === 401 || res.status === 403
          ? `Anchor returned HTTP ${res.status}: a valid SEP-10 token from your anchor session is required. No live data was fetched.`
          : `Anchor returned HTTP ${res.status}. No live data was fetched.`
      );
    }
    return res;
  }

  /** SEP-1 discovery via stellar.toml (cached per client instance). */
  async discover(): Promise<AnchorEndpoints> {
    if (!this.homeDomain) throw new AnchorNotConfiguredError();
    if (!this.discovery) {
      const homeDomain = this.homeDomain;
      this.discovery = (async () => {
        const scheme = homeDomain === "localhost" ? "http" : "https";
        const res = await this.request(
          `${scheme}://${homeDomain}/.well-known/stellar.toml`
        );
        return parseStellarToml(await res.text(), homeDomain);
      })();
      // A failed discovery must not poison the cache for the session.
      this.discovery.catch(() => {
        this.discovery = undefined;
      });
    }
    return this.discovery;
  }

  /** SEP-38 firm quote via `POST {ANCHOR_QUOTE_SERVER}/quote`. */
  async getSep38Quote(req: Sep38QuoteRequest): Promise<Sep38Quote> {
    if (!req.sellAsset?.trim() || !req.buyAsset?.trim()) {
      throw new AnchorDiscoveryError("sellAsset and buyAsset are required.");
    }
    const hasSell = Boolean(req.sellAmount);
    const hasBuy = Boolean(req.buyAmount);
    if (hasSell === hasBuy) {
      throw new AnchorDiscoveryError(
        "Exactly one of sellAmount / buyAmount is required for a SEP-38 quote."
      );
    }
    requireDecimal(req.sellAmount ?? req.buyAmount, "requested amount");

    const endpoints = await this.discover();
    if (!endpoints.anchorQuoteServer) {
      throw new AnchorDiscoveryError(
        `Anchor ${endpoints.homeDomain} does not publish ANCHOR_QUOTE_SERVER in stellar.toml; SEP-38 quotes are unavailable.`
      );
    }
    const res = await this.request(`${endpoints.anchorQuoteServer}/quote`, {
      method: "POST",
      auth: true,
      body: JSON.stringify({
        sell_asset: req.sellAsset.trim(),
        buy_asset: req.buyAsset.trim(),
        ...(hasSell ? { sell_amount: req.sellAmount } : { buy_amount: req.buyAmount }),
        context: req.context ?? "sep24",
        ...(req.countryCode ? { country_code: req.countryCode } : {}),
        ...(req.expireAfter ? { expire_after: req.expireAfter } : {}),
      }),
    });
    const data = (await res.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!data || typeof data.id !== "string" || !data.id) {
      throw new AnchorDiscoveryError(
        "Anchor quote response is malformed (missing id); refusing to use it."
      );
    }
    const expiresAt = typeof data.expires_at === "string" ? data.expires_at : "";
    const expiresMs = Date.parse(expiresAt);
    if (!expiresAt || Number.isNaN(expiresMs) || expiresMs <= this.now()) {
      throw new AnchorDiscoveryError(
        "Anchor quote is already expired; refusing to present it as executable. Fetch a fresh quote."
      );
    }
    const fee = (data.fee ?? {}) as Record<string, unknown>;
    return {
      source: "live_anchor",
      id: data.id,
      expiresAt,
      totalPrice: requireDecimal(data.total_price, "total_price"),
      price: requireDecimal(data.price, "price"),
      sellAsset: req.sellAsset.trim(),
      sellAmount: requireDecimal(data.sell_amount, "sell_amount"),
      buyAsset: req.buyAsset.trim(),
      buyAmount: requireDecimal(data.buy_amount, "buy_amount"),
      feeTotal: typeof fee.total === "string" ? fee.total : undefined,
      feeAsset: typeof fee.asset === "string" ? fee.asset : undefined,
      fetchedAt: this.now(),
    };
  }

  /** SEP-24 single-transaction status via `GET {TRANSFER_SERVER_SEP0024}/transaction?id=`. */
  async getSep24Transaction(id: string): Promise<Sep24TransactionStatus> {
    if (!id.trim()) throw new AnchorDiscoveryError("Anchor transaction id is required.");
    const endpoints = await this.discover();
    if (!endpoints.transferServerSep24) {
      throw new AnchorDiscoveryError(
        `Anchor ${endpoints.homeDomain} does not publish TRANSFER_SERVER_SEP0024 in stellar.toml; SEP-24 status is unavailable.`
      );
    }
    const url = `${endpoints.transferServerSep24}/transaction?id=${encodeURIComponent(id.trim())}`;
    const res = await this.request(url, { auth: true });
    const data = (await res.json().catch(() => null)) as {
      transaction?: Record<string, unknown>;
    } | null;
    const tx = data?.transaction;
    if (!tx || typeof tx.status !== "string" || !tx.status) {
      throw new AnchorDiscoveryError(
        "Anchor transaction response is malformed (missing status); refusing to use it."
      );
    }
    if (typeof tx.id === "string" && tx.id !== id.trim()) {
      throw new AnchorDiscoveryError(
        "Anchor returned a different transaction id than requested; refusing to use it."
      );
    }
    const refundPayments =
      (tx.refunds as { payments?: unknown } | undefined)?.payments;
    const refunds = Array.isArray(refundPayments)
      ? refundPayments
          .filter(
            (p): p is Record<string, unknown> =>
              typeof p === "object" && p !== null
          )
          .map((p) => ({
            id: String(p.id ?? ""),
            amount: String(p.amount ?? "0"),
            fee: typeof p.fee === "string" ? p.fee : undefined,
          }))
          .filter((p) => p.id)
      : [];
    const optDecimal = (v: unknown) =>
      typeof v === "string" && DECIMAL_RE.test(v) ? v : undefined;
    return {
      source: "live_anchor",
      id: id.trim(),
      status: tx.status,
      amountIn: optDecimal(tx.amount_in),
      amountOut: optDecimal(tx.amount_out),
      amountFee: optDecimal(tx.amount_fee),
      stellarTransactionId:
        typeof tx.stellar_transaction_id === "string"
          ? tx.stellar_transaction_id
          : undefined,
      refunds,
      fetchedAt: this.now(),
    };
  }

  /**
   * Polls SEP-24 status until a terminal status or `maxAttempts`.
   * Fail-closed on staleness: a failed poll after `staleAfterMs` since the
   * last success throws `AnchorStaleError`; with no success at all the
   * underlying anchor error is thrown. Stale status is never returned.
   */
  async pollSep24Transaction(
    id: string,
    options: {
      intervalMs?: number;
      maxAttempts?: number;
      staleAfterMs?: number;
      onUpdate?: (status: Sep24TransactionStatus) => void;
      sleep?: (ms: number) => Promise<void>;
      shouldStop?: () => boolean;
    } = {}
  ): Promise<Sep24TransactionStatus> {
    const intervalMs = options.intervalMs ?? 5_000;
    const maxAttempts = options.maxAttempts ?? 12;
    const staleAfterMs = options.staleAfterMs ?? 30_000;
    const sleep =
      options.sleep ??
      ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let lastSuccess: Sep24TransactionStatus | null = null;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (options.shouldStop?.()) {
        if (lastSuccess && this.now() - lastSuccess.fetchedAt <= staleAfterMs) {
          return lastSuccess;
        }
        throw lastError ?? new AnchorStaleError(lastSuccess?.fetchedAt ?? 0, staleAfterMs);
      }
      try {
        const status = await this.getSep24Transaction(id);
        lastSuccess = status;
        lastError = null;
        options.onUpdate?.(status);
        if (SEP24_TERMINAL_STATUSES.has(status.status)) return status;
        if (attempt === maxAttempts) return status;
      } catch (err) {
        lastError = err;
        if (lastSuccess && this.now() - lastSuccess.fetchedAt > staleAfterMs) {
          throw new AnchorStaleError(lastSuccess.fetchedAt, staleAfterMs);
        }
        if (attempt === maxAttempts) {
          if (lastSuccess) {
            throw new AnchorStaleError(lastSuccess.fetchedAt, staleAfterMs);
          }
          throw err;
        }
      }
      await sleep(intervalMs);
    }
    // Unreachable: loop returns or throws on the final attempt.
    throw lastError ?? new AnchorDiscoveryError("Polling ended without a status.");
  }
}

/**
 * Exact decimal-string -> smallest-units conversion (no floats).
 * Rejects amounts with more fractional digits than `decimals` allows
 * instead of silently rounding a quote.
 */
export function decimalToSmallestUnits(amount: string, decimals: number): bigint {
  if (!DECIMAL_RE.test(amount.trim())) {
    throw new Error(`"${amount}" is not a valid decimal amount.`);
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error("decimals must be an integer between 0 and 18.");
  }
  const [whole, fraction = ""] = amount.trim().split(".");
  if (fraction.length > decimals) {
    throw new Error(
      `Amount ${amount} has more than ${decimals} fractional digits; refusing to round it.`
    );
  }
  return BigInt(whole + fraction.padEnd(decimals, "0"));
}
