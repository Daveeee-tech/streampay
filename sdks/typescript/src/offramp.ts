/**
 * Anchor-agnostic SEP off-ramp client for `@streampay/sdk` (#777).
 *
 * Covers SEP-1 anchor discovery, SEP-24 capability probing and interactive
 * withdrawal initiation/status, SEP-10 challenge verification + authentication
 * (via signer callback only — this SDK never accepts raw secret keys), and
 * SEP-38 indicative quotes.
 *
 * Trust boundary: StreamPay never holds fiat, never collects or stores KYC or
 * bank details, and never custodies user funds in this flow. KYC and fiat
 * payout occur solely inside the user-chosen anchor's hosted flow.
 */

import { Keypair, StrKey, Transaction } from "@stellar/stellar-sdk";
import { StreamPayError } from "./errors.js";
import {
  resolveRetryPolicy,
  retryAfterMs,
  systemClock,
  withRetry,
  type Clock,
  type SubmitRetryPolicy,
} from "./retry.js";

export type OfframpErrorCode =
  | "MISSING_FETCH"
  | "DISCOVERY_FAILED"
  | "CHALLENGE_INVALID"
  | "AUTH_FAILED"
  | "HTTP_ERROR"
  | "INVALID_RESPONSE"
  | "TIMEOUT"
  | "QUOTE_UNAVAILABLE";

/** Typed error for anchor discovery, SEP-10, SEP-24, and SEP-38 operations. */
export class OfframpError extends Error {
  readonly code: OfframpErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterHeader?: string;

  constructor(
    code: OfframpErrorCode,
    message: string,
    options?: {
      status?: number;
      retryable?: boolean;
      retryAfterHeader?: string;
      cause?: unknown;
    }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "OfframpError";
    this.code = code;
    this.retryable = options?.retryable ?? false;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.retryAfterHeader !== undefined) {
      this.retryAfterHeader = options.retryAfterHeader;
    }
  }

  /** Converts into the shared {@link StreamPayError} transport representation. */
  toStreamPayError(): StreamPayError {
    return new StreamPayError(this.message, "transport", {
      rpcMessage: `${this.code}: ${this.message}`,
      cause: this,
    });
  }
}

/**
 * Signer callback for SEP-10 authentication.
 *
 * The SDK intentionally exposes only a callback interface and never accepts
 * raw secret keys or seeds.
 */
export interface Sep10Signer {
  readonly publicKey: string;
  signTransaction(
    transactionXdr: string,
    networkPassphrase: string
  ): Promise<string>;
}

export interface AnchorEndpoints {
  readonly homeDomain: string;
  readonly transferServerSep24?: string;
  readonly webAuthEndpoint?: string;
  readonly anchorQuoteServer?: string;
  readonly signingKey?: string;
  readonly networkPassphrase?: string;
}

export interface Sep24WithdrawCapability {
  readonly assetCode: string;
  readonly enabled: boolean;
  readonly minAmount?: string;
  readonly maxAmount?: string;
  readonly feeFixed?: string;
  readonly feePercent?: string;
}

export type NormalizedSep24Status =
  | "incomplete"
  | "awaiting_user_payment"
  | "processing"
  | "completed"
  | "expired"
  | "refunded"
  | "failed"
  | "unknown";

export interface Sep24WithdrawInitiation {
  readonly id: string;
  readonly url: string;
  readonly type: "interactive_customer_info_needed";
}

export interface Sep24Transaction {
  readonly id: string;
  readonly rawStatus: string;
  readonly status: NormalizedSep24Status;
  readonly withdrawAnchorAccount?: string;
  readonly withdrawMemo?: string;
  readonly withdrawMemoType?: string;
  readonly amountIn?: string;
  readonly amountInAsset?: string;
  readonly amountOut?: string;
  readonly amountFee?: string;
  readonly message?: string;
  readonly moreInfoUrl?: string;
}

/**
 * Normalized SEP-38 indicative quote.
 *
 * Note on SEP-38 draft caveats: SEP-38 indicative endpoints are non-binding
 * and anchors in the wild may emit slightly different field shapes (such as
 * `price` vs `total_price`, or flat `fee_total` vs nested `fee: { total, asset }`).
 * {@link normalizeSep38Quote} tolerates these documented variants without
 * crashing.
 */
export interface Sep38IndicativeQuote {
  readonly sellAsset: string;
  readonly buyAsset: string;
  readonly sellAmount?: string;
  readonly buyAmount?: string;
  readonly price: string;
  readonly totalPrice?: string;
  readonly feeTotal?: string;
  readonly feeAsset?: string;
  readonly expiresAt?: string;
}

export interface OfframpClientOptions {
  readonly homeDomain: string;
  readonly signer?: Sep10Signer;
  /** Optional initial in-memory SEP-10 JWT (never persisted by the SDK). */
  readonly authToken?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly retry?: SubmitRetryPolicy | boolean;
  readonly timeoutMs?: number;
  readonly clock?: Clock;
  /** Default network passphrase if omitted by `stellar.toml`. */
  readonly networkPassphrase?: string;
  /** Override base URL protocol for local mock anchors (default `https`). */
  readonly protocol?: "https" | "http";
}

/** Exact integer smallest-units -> decimal string conversion (no JS floats). */
export function formatOfframpAmount(
  amount: bigint | string,
  decimals = 7
): string {
  if (typeof amount === "string") {
    const trimmed = amount.trim();
    if (!/^\d+(\.\d+)?$/.test(trimmed)) {
      throw new OfframpError(
        "INVALID_RESPONSE",
        `Invalid decimal amount "${amount}".`
      );
    }
    return trimmed;
  }
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new OfframpError(
      "INVALID_RESPONSE",
      "decimals must be an integer between 0 and 18."
    );
  }
  if (amount <= 0n) {
    throw new OfframpError(
      "INVALID_RESPONSE",
      "Off-ramp amount must be strictly positive."
    );
  }
  const digits = amount.toString().padStart(decimals + 1, "0");
  if (decimals === 0) return digits;
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

/** Parses SEP-1 `stellar.toml` key/value pairs relevant to off-ramp flows. */
export function parseStellarToml(
  toml: string,
  homeDomain: string
): AnchorEndpoints {
  const values = new Map<string, string>();
  let inSection = false;

  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    const commentIdx = findUnquotedComment(val);
    if (commentIdx !== -1) {
      val = val.slice(0, commentIdx).trim();
    }
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    values.set(key, val);
  }

  const transfer = stripTrailingSlash(values.get("TRANSFER_SERVER_SEP0024"));
  const webAuth = stripTrailingSlash(values.get("WEB_AUTH_ENDPOINT"));
  const quote = stripTrailingSlash(values.get("ANCHOR_QUOTE_SERVER"));
  const signingKey = values.get("SIGNING_KEY");
  const networkPassphrase = values.get("NETWORK_PASSPHRASE");

  return {
    homeDomain,
    ...(transfer ? { transferServerSep24: transfer } : {}),
    ...(webAuth ? { webAuthEndpoint: webAuth } : {}),
    ...(quote ? { anchorQuoteServer: quote } : {}),
    ...(signingKey ? { signingKey } : {}),
    ...(networkPassphrase ? { networkPassphrase } : {}),
  };
}

function findUnquotedComment(s: string): number {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return i;
    }
  }
  return -1;
}

function stripTrailingSlash(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return url.replace(/\/+$/, "");
}

/** Maps a raw SEP-24 transaction status to a canonical semantic status. */
export function mapSep24Status(rawStatus: string): NormalizedSep24Status {
  switch (rawStatus.trim().toLowerCase()) {
    case "incomplete":
      return "incomplete";
    case "pending_user_transfer_start":
    case "pending_user":
      return "awaiting_user_payment";
    case "pending_user_transfer_complete":
    case "pending_external":
    case "pending_anchor":
    case "pending_stellar":
    case "pending_trust":
    case "pending_customer_info_update":
    case "pending_transaction_info_update":
      return "processing";
    case "completed":
      return "completed";
    case "expired":
      return "expired";
    case "refunded":
      return "refunded";
    case "error":
    case "no_market":
    case "too_small":
    case "too_large":
      return "failed";
    default:
      return "unknown";
  }
}

export interface VerifySep10ChallengeInput {
  readonly transactionXdr: string;
  readonly networkPassphrase: string;
  readonly expectedSigningKey: string;
  readonly expectedClientAccount: string;
  readonly expectedHomeDomain: string;
  /** Current unix timestamp in seconds (defaults to `Math.floor(Date.now() / 1000)`). */
  readonly nowSeconds?: number;
  /** Allowed clock skew in seconds (default 60). */
  readonly clockSkewSeconds?: number;
}

/**
 * Verifies a SEP-10 challenge transaction before a client signs it.
 *
 * Rejects any challenge that:
 * - fails XDR parsing
 * - has a non-zero sequence number
 * - is not sourced from `expectedSigningKey`
 * - lacks valid or unexpired timebounds
 * - does not start with a `manageData` op sourced by `expectedClientAccount`
 *   matching `<expectedHomeDomain> auth`
 * - does not carry a valid cryptographic signature from `expectedSigningKey`
 */
export function verifySep10Challenge(input: VerifySep10ChallengeInput): Transaction {
  if (!StrKey.isValidEd25519PublicKey(input.expectedSigningKey)) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "Expected anchor signing key is not a valid Stellar Ed25519 public key."
    );
  }
  if (!StrKey.isValidEd25519PublicKey(input.expectedClientAccount)) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "Expected client account is not a valid Stellar Ed25519 public key."
    );
  }

  let tx: Transaction;
  try {
    tx = new Transaction(input.transactionXdr, input.networkPassphrase);
  } catch (err) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "SEP-10 challenge XDR could not be parsed as a Stellar transaction.",
      { cause: err }
    );
  }

  if (tx.sequence !== "0") {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      `SEP-10 challenge must have sequence number 0 (received ${tx.sequence}).`
    );
  }

  if (tx.source !== input.expectedSigningKey) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "SEP-10 challenge source account does not match anchor SIGNING_KEY."
    );
  }

  const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = input.clockSkewSeconds ?? 60;
  if (!tx.timeBounds) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "SEP-10 challenge is missing required timeBounds."
    );
  }
  const minTime = Number(tx.timeBounds.minTime);
  const maxTime = Number(tx.timeBounds.maxTime);
  if (!Number.isFinite(minTime) || !Number.isFinite(maxTime) || maxTime <= 0) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "SEP-10 challenge timeBounds are invalid."
    );
  }
  if (nowSec + skew < minTime || nowSec - skew > maxTime) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "SEP-10 challenge timeBounds are expired or not yet valid."
    );
  }

  const firstOp = tx.operations[0];
  if (!firstOp || firstOp.type !== "manageData") {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "SEP-10 challenge first operation must be manageData."
    );
  }
  if (firstOp.source !== input.expectedClientAccount) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "SEP-10 challenge first manageData source does not match client account."
    );
  }
  const expectedPrefix = `${input.expectedHomeDomain} `;
  if (
    firstOp.name !== `${input.expectedHomeDomain} auth` &&
    !firstOp.name.startsWith(expectedPrefix)
  ) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      `SEP-10 challenge manageData name "${firstOp.name}" does not match home domain "${input.expectedHomeDomain}".`
    );
  }

  // Verify anchor's signature over tx.hash()
  const serverKeypair = Keypair.fromPublicKey(input.expectedSigningKey);
  const hash = tx.hash();
  const hasValidServerSig = tx.signatures.some((decorated) => {
    try {
      const sigBytes = decorated.signature;
      return serverKeypair.verify(hash, sigBytes);
    } catch {
      return false;
    }
  });
  if (!hasValidServerSig) {
    throw new OfframpError(
      "CHALLENGE_INVALID",
      "SEP-10 challenge is missing a valid cryptographic signature from anchor SIGNING_KEY."
    );
  }

  return tx;
}

/**
 * Normalizes SEP-38 indicative quote responses across documented draft-variant
 * field shapes (`price` vs `total_price`, nested `fee.total` vs flat `fee_total`).
 */
export function normalizeSep38Quote(
  raw: Record<string, unknown>,
  fallbackAssets?: { sellAsset?: string; buyAsset?: string }
): Sep38IndicativeQuote {
  const sellAsset = asNonEmptyString(raw.sell_asset) ?? fallbackAssets?.sellAsset;
  const buyAsset = asNonEmptyString(raw.buy_asset) ?? fallbackAssets?.buyAsset;
  const price =
    asNonEmptyString(raw.price) ?? asNonEmptyString(raw.total_price);

  if (!sellAsset || !buyAsset || !price) {
    throw new OfframpError(
      "QUOTE_UNAVAILABLE",
      "SEP-38 quote response is missing required sell_asset, buy_asset, or price fields."
    );
  }

  const sellAmount = asNonEmptyString(raw.sell_amount);
  const buyAmount = asNonEmptyString(raw.buy_amount);
  const totalPrice = asNonEmptyString(raw.total_price);
  const expiresAt = asNonEmptyString(raw.expires_at);

  let feeTotal = asNonEmptyString(raw.fee_total);
  let feeAsset = asNonEmptyString(raw.fee_asset);
  if (raw.fee && typeof raw.fee === "object") {
    const feeObj = raw.fee as Record<string, unknown>;
    feeTotal = feeTotal ?? asNonEmptyString(feeObj.total);
    feeAsset = feeAsset ?? asNonEmptyString(feeObj.asset);
  }

  return {
    sellAsset,
    buyAsset,
    price,
    ...(sellAmount !== undefined ? { sellAmount } : {}),
    ...(buyAmount !== undefined ? { buyAmount } : {}),
    ...(totalPrice !== undefined ? { totalPrice } : {}),
    ...(feeTotal !== undefined ? { feeTotal } : {}),
    ...(feeAsset !== undefined ? { feeAsset } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function asNonEmptyString(val: unknown): string | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  if (typeof val === "string" && val.trim().length > 0) return val.trim();
  return undefined;
}

/**
 * Generic, anchor-agnostic SEP off-ramp client.
 */
export class OfframpClient {
  private readonly homeDomain: string;
  private readonly signer?: Sep10Signer;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly retryPolicy;
  private readonly timeoutMs: number;
  private readonly clock: Clock;
  private readonly defaultNetworkPassphrase?: string;
  private readonly protocol: "https" | "http";
  private endpoints: AnchorEndpoints | null = null;
  private authToken: string | undefined;

  constructor(options: OfframpClientOptions) {
    const fetchFn = options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new OfframpError(
        "MISSING_FETCH",
        "No Fetch API implementation found. Pass `fetch` in OfframpClientOptions on runtimes without globalThis.fetch."
      );
    }
    this.homeDomain = options.homeDomain.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
    if (!this.homeDomain) {
      throw new OfframpError(
        "DISCOVERY_FAILED",
        "homeDomain must be a non-empty hostname."
      );
    }
    if (options.signer !== undefined) this.signer = options.signer;
    this.authToken = options.authToken;
    this.fetchImpl = fetchFn;
    // Opt-in only; anchor POSTs are never replayed (see request()).
    this.retryPolicy = resolveRetryPolicy(options.retry);
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.clock = options.clock ?? systemClock;
    if (options.networkPassphrase !== undefined) {
      this.defaultNetworkPassphrase = options.networkPassphrase;
    }
    this.protocol = options.protocol ?? "https";
  }

  private async request(
    url: string,
    init?: RequestInit
  ): Promise<Response> {
    const method = (init?.method ?? "GET").toUpperCase();
    const idempotent = method === "GET" || method === "HEAD";
    const policy = idempotent ? this.retryPolicy : resolveRetryPolicy(false);
    return withRetry(
      "submission",
      policy,
      this.clock,
      async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const res = await this.fetchImpl(url, {
            ...init,
            signal: controller.signal,
          });
          if (res.status === 429 || res.status === 408 || res.status >= 500) {
            const retryAfter = res.headers.get("Retry-After") ?? undefined;
            const err = new OfframpError(
              "HTTP_ERROR",
              `Anchor request failed with HTTP ${res.status}.`,
              {
                status: res.status,
                retryable: true,
                ...(retryAfter !== undefined
                  ? { retryAfterHeader: retryAfter }
                  : {}),
              }
            );
            // Attach status/headers shape recognised by retry.ts's isTransientError & retryAfterMs
            const retryableErr = Object.assign(err, {
              status: res.status,
              response: { status: res.status, headers: res.headers },
            });
            throw retryableErr;
          }
          return res;
        } catch (err) {
          if (err instanceof OfframpError) throw err;
          if (
            err instanceof Error &&
            (err.name === "AbortError" || err.name === "TimeoutError")
          ) {
            throw new OfframpError(
              "TIMEOUT",
              `Anchor request timed out after ${this.timeoutMs}ms.`,
              { retryable: true, cause: err }
            );
          }
          throw err;
        } finally {
          clearTimeout(timer);
        }
      }
    );
  }

  /** Performs SEP-1 discovery against `/.well-known/stellar.toml`. */
  async discover(forceRefresh = false): Promise<AnchorEndpoints> {
    if (this.endpoints && !forceRefresh) return this.endpoints;
    const url = `${this.protocol}://${this.homeDomain}/.well-known/stellar.toml`;
    const res = await this.request(url, {
      headers: { Accept: "text/plain" },
    });
    if (!res.ok) {
      throw new OfframpError(
        "DISCOVERY_FAILED",
        `Failed to fetch stellar.toml from ${this.homeDomain} (HTTP ${res.status}).`,
        { status: res.status }
      );
    }
    const text = await res.text();
    this.endpoints = parseStellarToml(text, this.homeDomain);
    return this.endpoints;
  }

  /** Probes SEP-24 `GET /info` and returns normalized withdraw capabilities. */
  async getCapabilities(): Promise<Record<string, Sep24WithdrawCapability>> {
    const ep = await this.discover();
    if (!ep.transferServerSep24) {
      throw new OfframpError(
        "DISCOVERY_FAILED",
        `Anchor ${this.homeDomain} does not publish TRANSFER_SERVER_SEP0024.`
      );
    }
    const res = await this.request(`${ep.transferServerSep24}/info`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new OfframpError(
        "HTTP_ERROR",
        `Anchor /info returned HTTP ${res.status}.`,
        { status: res.status }
      );
    }
    const json = (await res.json()) as {
      withdraw?: Record<string, Record<string, unknown>>;
    };
    const out: Record<string, Sep24WithdrawCapability> = {};
    for (const [code, raw] of Object.entries(json.withdraw ?? {})) {
      const minAmount = asNonEmptyString(raw.min_amount);
      const maxAmount = asNonEmptyString(raw.max_amount);
      const feeFixed = asNonEmptyString(raw.fee_fixed);
      const feePercent = asNonEmptyString(raw.fee_percent);
      out[code] = {
        assetCode: code,
        enabled: Boolean(raw.enabled),
        ...(minAmount !== undefined ? { minAmount } : {}),
        ...(maxAmount !== undefined ? { maxAmount } : {}),
        ...(feeFixed !== undefined ? { feeFixed } : {}),
        ...(feePercent !== undefined ? { feePercent } : {}),
      };
    }
    return out;
  }

  /**
   * Performs SEP-10 challenge/response authentication using the configured
   * {@link Sep10Signer} callback. Verifies the anchor challenge strictly before
   * invoking `signer.signTransaction`.
   */
  async authenticate(signerOverride?: Sep10Signer): Promise<string> {
    const signer = signerOverride ?? this.signer;
    if (!signer) {
      throw new OfframpError(
        "AUTH_FAILED",
        "SEP-10 authentication requires a Sep10Signer callback."
      );
    }
    const ep = await this.discover();
    if (!ep.webAuthEndpoint || !ep.signingKey) {
      throw new OfframpError(
        "DISCOVERY_FAILED",
        `Anchor ${this.homeDomain} must publish WEB_AUTH_ENDPOINT and SIGNING_KEY for SEP-10.`
      );
    }

    const challengeUrl = `${ep.webAuthEndpoint}?account=${encodeURIComponent(signer.publicKey)}`;
    const challengeRes = await this.request(challengeUrl, {
      headers: { Accept: "application/json" },
    });
    if (!challengeRes.ok) {
      throw new OfframpError(
        "AUTH_FAILED",
        `SEP-10 challenge request returned HTTP ${challengeRes.status}.`,
        { status: challengeRes.status }
      );
    }
    const challengeBody = (await challengeRes.json()) as {
      transaction?: string;
      network_passphrase?: string;
    };
    if (!challengeBody.transaction) {
      throw new OfframpError(
        "CHALLENGE_INVALID",
        "SEP-10 challenge response missing transaction XDR."
      );
    }

    const passphrase =
      challengeBody.network_passphrase ??
      ep.networkPassphrase ??
      this.defaultNetworkPassphrase;
    if (!passphrase) {
      throw new OfframpError(
        "CHALLENGE_INVALID",
        "SEP-10 challenge did not specify network_passphrase and no default was configured."
      );
    }

    verifySep10Challenge({
      transactionXdr: challengeBody.transaction,
      networkPassphrase: passphrase,
      expectedSigningKey: ep.signingKey,
      expectedClientAccount: signer.publicKey,
      expectedHomeDomain: this.homeDomain,
      nowSeconds: Math.floor(this.clock.now() / 1000),
    });

    const signedXdr = await signer.signTransaction(
      challengeBody.transaction,
      passphrase
    );

    const tokenRes = await this.request(ep.webAuthEndpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ transaction: signedXdr }),
    });
    if (!tokenRes.ok) {
      throw new OfframpError(
        "AUTH_FAILED",
        `SEP-10 token exchange returned HTTP ${tokenRes.status}.`,
        { status: tokenRes.status }
      );
    }
    const tokenBody = (await tokenRes.json()) as { token?: string };
    if (!tokenBody.token) {
      throw new OfframpError(
        "AUTH_FAILED",
        "SEP-10 token response did not include a JWT token."
      );
    }
    this.authToken = tokenBody.token;
    return tokenBody.token;
  }

  private async ensureAuthToken(): Promise<string> {
    if (this.authToken) return this.authToken;
    return this.authenticate();
  }

  /**
   * Executes an authenticated request with a single automatic SEP-10 re-auth
   * if the anchor responds with HTTP 401 (JWT expired mid-polling), preventing
   * any retry storm.
   */
  private async authenticatedRequest(
    url: string,
    init?: RequestInit
  ): Promise<Response> {
    const token = await this.ensureAuthToken();
    const res = await this.request(url, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        Authorization: `Bearer ${token}`,
      },
    });
    if (res.status === 401 && this.signer && ((init?.method ?? "GET").toUpperCase() === "GET")) {
      this.authToken = undefined;
      const freshToken = await this.authenticate();
      return this.request(url, {
        ...init,
        headers: {
          ...(init?.headers ?? {}),
          Authorization: `Bearer ${freshToken}`,
        },
      });
    }
    return res;
  }

  /** Initiates a SEP-24 interactive withdrawal. */
  async initiateWithdraw(params: {
    readonly assetCode: string;
    readonly assetIssuer?: string;
    readonly amount: bigint | string;
    readonly decimals?: number;
    readonly account?: string;
  }): Promise<Sep24WithdrawInitiation> {
    const ep = await this.discover();
    if (!ep.transferServerSep24) {
      throw new OfframpError(
        "DISCOVERY_FAILED",
        `Anchor ${this.homeDomain} does not publish TRANSFER_SERVER_SEP0024.`
      );
    }
    const account = params.account ?? this.signer?.publicKey;
    const payload: Record<string, string> = {
      asset_code: params.assetCode,
      amount: formatOfframpAmount(params.amount, params.decimals ?? 7),
    };
    if (params.assetIssuer) payload.asset_issuer = params.assetIssuer;
    if (account) payload.account = account;

    const res = await this.authenticatedRequest(
      `${ep.transferServerSep24}/transactions/withdraw/interactive`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }
    );
    if (!res.ok) {
      throw new OfframpError(
        "HTTP_ERROR",
        `SEP-24 interactive withdraw returned HTTP ${res.status}.`,
        { status: res.status }
      );
    }
    const body = (await res.json()) as {
      type?: string;
      id?: string;
      url?: string;
    };
    if (
      body.type !== "interactive_customer_info_needed" ||
      !body.id ||
      !body.url
    ) {
      throw new OfframpError(
        "INVALID_RESPONSE",
        "Anchor returned an unexpected SEP-24 interactive withdraw response."
      );
    }
    return {
      type: "interactive_customer_info_needed",
      id: body.id,
      url: body.url,
    };
  }

  /** Fetches a single SEP-24 transaction by id with normalized status. */
  async getTransaction(id: string): Promise<Sep24Transaction> {
    const ep = await this.discover();
    if (!ep.transferServerSep24) {
      throw new OfframpError(
        "DISCOVERY_FAILED",
        `Anchor ${this.homeDomain} does not publish TRANSFER_SERVER_SEP0024.`
      );
    }
    const url = `${ep.transferServerSep24}/transaction?id=${encodeURIComponent(id)}`;
    const res = await this.authenticatedRequest(url, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new OfframpError(
        "HTTP_ERROR",
        `SEP-24 /transaction returned HTTP ${res.status}.`,
        { status: res.status }
      );
    }
    const body = (await res.json()) as {
      transaction?: Record<string, unknown>;
    };
    const tx = body.transaction;
    const rawStatus = tx ? asNonEmptyString(tx.status) : undefined;
    const txId = tx ? asNonEmptyString(tx.id) ?? id : id;
    if (!tx || !rawStatus) {
      throw new OfframpError(
        "INVALID_RESPONSE",
        "SEP-24 /transaction response missing transaction.status."
      );
    }
    const withdrawAnchorAccount = asNonEmptyString(tx.withdraw_anchor_account);
    const withdrawMemo = asNonEmptyString(tx.withdraw_memo);
    const withdrawMemoType = asNonEmptyString(tx.withdraw_memo_type);
    const amountIn = asNonEmptyString(tx.amount_in);
    const amountInAsset = asNonEmptyString(tx.amount_in_asset);
    const amountOut = asNonEmptyString(tx.amount_out);
    const amountFee = asNonEmptyString(tx.amount_fee);
    const message = asNonEmptyString(tx.message);
    const moreInfoUrl = asNonEmptyString(tx.more_info_url);

    return {
      id: txId,
      rawStatus,
      status: mapSep24Status(rawStatus),
      ...(withdrawAnchorAccount !== undefined ? { withdrawAnchorAccount } : {}),
      ...(withdrawMemo !== undefined ? { withdrawMemo } : {}),
      ...(withdrawMemoType !== undefined ? { withdrawMemoType } : {}),
      ...(amountIn !== undefined ? { amountIn } : {}),
      ...(amountInAsset !== undefined ? { amountInAsset } : {}),
      ...(amountOut !== undefined ? { amountOut } : {}),
      ...(amountFee !== undefined ? { amountFee } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(moreInfoUrl !== undefined ? { moreInfoUrl } : {}),
    };
  }

  /** Polls a SEP-24 transaction until `stopWhen` returns true or `maxAttempts` elapses. */
  async pollTransaction(
    id: string,
    options?: {
      readonly intervalMs?: number;
      readonly maxAttempts?: number;
      readonly stopWhen?: (tx: Sep24Transaction) => boolean;
    }
  ): Promise<Sep24Transaction> {
    const intervalMs = options?.intervalMs ?? 1_500;
    const maxAttempts = options?.maxAttempts ?? 30;
    const stopWhen =
      options?.stopWhen ??
      ((tx: Sep24Transaction) =>
        tx.status === "completed" ||
        tx.status === "expired" ||
        tx.status === "refunded" ||
        tx.status === "failed");

    let latest!: Sep24Transaction;
    for (let i = 0; i < maxAttempts; i += 1) {
      latest = await this.getTransaction(id);
      if (stopWhen(latest)) return latest;
      if (i + 1 < maxAttempts) {
        await this.clock.sleep(intervalMs);
      }
    }
    return latest;
  }

  /**
   * Fetches a non-binding SEP-38 indicative price (`GET /price`).
   *
   * **Draft-status caveat:** SEP-38 indicative quotes are non-binding estimates
   * and anchors may expose draft-variant response shapes. Responses are
   * normalized via {@link normalizeSep38Quote}.
   */
  async getIndicativePrice(params: {
    readonly sellAsset: string;
    readonly buyAsset: string;
    readonly sellAmount?: bigint | string;
    readonly buyAmount?: bigint | string;
    readonly decimals?: number;
    readonly context?: "sep6" | "sep24" | "sep31";
  }): Promise<Sep38IndicativeQuote> {
    const ep = await this.discover();
    if (!ep.anchorQuoteServer) {
      throw new OfframpError(
        "QUOTE_UNAVAILABLE",
        `Anchor ${this.homeDomain} does not publish ANCHOR_QUOTE_SERVER for SEP-38.`
      );
    }
    const qs = new URLSearchParams({
      sell_asset: params.sellAsset,
      buy_asset: params.buyAsset,
      context: params.context ?? "sep24",
    });
    if (params.sellAmount !== undefined) {
      qs.set(
        "sell_amount",
        formatOfframpAmount(params.sellAmount, params.decimals ?? 7)
      );
    }
    if (params.buyAmount !== undefined) {
      qs.set(
        "buy_amount",
        formatOfframpAmount(params.buyAmount, params.decimals ?? 7)
      );
    }

    const res = await this.request(
      `${ep.anchorQuoteServer}/price?${qs.toString()}`,
      { headers: { Accept: "application/json" } }
    );
    if (!res.ok) {
      throw new OfframpError(
        "QUOTE_UNAVAILABLE",
        `SEP-38 /price returned HTTP ${res.status}.`,
        { status: res.status }
      );
    }
    const raw = (await res.json()) as Record<string, unknown>;
    return normalizeSep38Quote(raw, {
      sellAsset: params.sellAsset,
      buyAsset: params.buyAsset,
    });
  }

  /** Helper re-exported for callers inspecting HTTP Retry-After headers. */
  static parseRetryAfterMs(error: unknown, nowMs?: number): number | undefined {
    return retryAfterMs(error, nowMs ?? Date.now());
  }
}
