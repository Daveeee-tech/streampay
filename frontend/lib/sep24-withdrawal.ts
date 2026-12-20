/**
 * SEP-24 hosted withdrawal flow (#771): from claim to anchor payment.
 *
 * Anchor-agnostic by design: no named anchor partner, no partnership or
 * availability commitment, and no anchor-specific code paths. StreamPay never
 * holds fiat, never collects or stores KYC/bank details, and never custodies
 * funds — KYC and fiat payout happen entirely inside the anchor's hosted flow.
 */

import { Memo, StrKey } from "@stellar/stellar-sdk";
import {
  AnchorLiveClient,
  decimalToSmallestUnits,
  SEP24_TERMINAL_STATUSES,
  type AnchorFetch,
} from "./anchor-live";
import { smallestUnitsToDecimal } from "./offramp-wiring";

export { decimalToSmallestUnits, smallestUnitsToDecimal };

export type Sep24WithdrawalState =
  | "initiating"
  | "awaiting-hosted-flow"
  | "awaiting-payment"
  | "payment-submitting"
  | "payment-submitted"
  | "completed"
  | "failed"
  | "abandoned";

export type Sep24MemoType = "id" | "text" | "hash";

export interface Sep24AssetCapability {
  assetCode: string;
  assetIssuer?: string;
  enabled: boolean;
  minAmount?: bigint;
  maxAmount?: bigint;
  feeFixed?: bigint;
  feePercent?: string;
}

export interface Sep24PreflightInput {
  assetCode: string;
  assetIssuer?: string;
  decimals: number;
  amount: bigint;
  availableBalance: bigint;
  hasTrustline: boolean;
  capability: Sep24AssetCapability | null;
  /**
   * Multiplier over `feeFixed` below which a fee-efficiency warning is shown.
   * Defaults to 10 (warns when fixed fee >= 10% of the withdrawal amount).
   */
  feeEfficiencyMultiplier?: bigint;
}

export interface Sep24PreflightResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export interface Sep24PaymentInstruction {
  readonly destination: string;
  readonly assetCode: string;
  readonly assetIssuer?: string;
  readonly amount: bigint;
  readonly amountDecimal: string;
  readonly memoType: Sep24MemoType;
  readonly memoValue: string;
  readonly memo: Memo;
  readonly transactionId: string;
}

export interface Sep24WithdrawalSession {
  readonly sessionKey: string;
  readonly streamId: string;
  readonly homeDomain: string;
  readonly account: string;
  readonly assetCode: string;
  readonly assetIssuer?: string;
  readonly decimals: number;
  readonly amount: string; // bigint serialized as decimal integer string
  readonly amountDecimal: string;
  state: Sep24WithdrawalState;
  transactionId?: string;
  interactiveUrl?: string;
  popupBlocked?: boolean;
  anchorStatus?: string;
  withdrawAnchorAccount?: string;
  withdrawMemo?: string;
  withdrawMemoType?: Sep24MemoType;
  anchorAmountIn?: string;
  anchorAssetIn?: string;
  stellarTxHash?: string;
  errorCode?: Sep24WithdrawalErrorCode;
  errorMessage?: string;
  expired?: boolean;
  updatedAt: number;
}

export type Sep24WithdrawalErrorCode =
  | "PREFLIGHT_FAILED"
  | "AUTH_REQUIRED"
  | "DISCOVERY_FAILED"
  | "INITIATION_FAILED"
  | "INVALID_INTERACTIVE_URL"
  | "SESSION_EXPIRED"
  | "ACCOUNT_MISMATCH"
  | "PAYMENT_INSTRUCTION_MISMATCH"
  | "INVALID_MEMO"
  | "PAYMENT_SUBMISSION_FAILED"
  | "ANCHOR_FAILURE";

export class Sep24WithdrawalError extends Error {
  readonly code: Sep24WithdrawalErrorCode;

  constructor(code: Sep24WithdrawalErrorCode, message: string) {
    super(message);
    this.name = "Sep24WithdrawalError";
    this.code = code;
  }
}

export interface Sep24WithdrawalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface Sep24WindowHandle {
  closed?: boolean;
  close?: () => void;
}

export interface Sep24WithdrawalFlowOptions {
  streamId: string;
  homeDomain: string;
  account: string;
  assetCode: string;
  assetIssuer?: string;
  decimals: number;
  /** Returns the current in-memory SEP-10 JWT (never persisted). */
  getAuthToken: () => string | undefined;
  fetchFn?: AnchorFetch;
  storage?: Sep24WithdrawalStorage;
  openWindow?: (
    url: string,
    target: string,
    features: string
  ) => Sep24WindowHandle | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const STORAGE_PREFIX = "streampay.sep24.withdrawal.v1:";

export function sep24SessionKey(streamId: string, account: string): string {
  return `${STORAGE_PREFIX}${streamId}:${account}`;
}

export function createMemoryStorage(): Sep24WithdrawalStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

export function createBrowserStorage(): Sep24WithdrawalStorage {
  if (typeof globalThis.localStorage !== "undefined") {
    return globalThis.localStorage;
  }
  return createMemoryStorage();
}

function isAllowedInteractiveUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        (url.hostname === "localhost" || url.hostname === "127.0.0.1"))
    );
  } catch {
    return false;
  }
}

/**
 * Validates and constructs a Stellar {@link Memo} from anchor SEP-24
 * `withdraw_memo_type` and `withdraw_memo` without ever truncating.
 */
export function buildStellarMemo(
  memoType: string | undefined,
  memoValue: string | undefined
): { memoType: Sep24MemoType; memoValue: string; memo: Memo } {
  if (!memoType || !memoValue) {
    throw new Sep24WithdrawalError(
      "INVALID_MEMO",
      "Anchor payment instructions are missing withdraw_memo or withdraw_memo_type."
    );
  }
  const normalizedType = memoType.trim().toLowerCase();
  const value = memoValue.trim();

  if (normalizedType === "id") {
    if (!/^\d+$/.test(value)) {
      throw new Sep24WithdrawalError(
        "INVALID_MEMO",
        `Anchor returned non-numeric memo id "${value}".`
      );
    }
    const parsed = BigInt(value);
    if (parsed < 0n || parsed > 18446744073709551615n) {
      throw new Sep24WithdrawalError(
        "INVALID_MEMO",
        `Anchor memo id "${value}" exceeds uint64 range.`
      );
    }
    return { memoType: "id", memoValue: value, memo: Memo.id(value) };
  }

  if (normalizedType === "text") {
    const byteLength = new TextEncoder().encode(value).byteLength;
    if (byteLength === 0 || byteLength > 28) {
      throw new Sep24WithdrawalError(
        "INVALID_MEMO",
        `Anchor text memo must be 1–28 UTF-8 bytes (received ${byteLength} bytes); refusing to truncate.`
      );
    }
    return { memoType: "text", memoValue: value, memo: Memo.text(value) };
  }

  if (normalizedType === "hash") {
    let hexValue: string;
    if (/^[0-9a-fA-F]{64}$/.test(value)) {
      hexValue = value.toLowerCase();
    } else {
      // SEP-24 anchors frequently base64-encode 32-byte hash memos.
      let decoded: Uint8Array;
      try {
        const binary = globalThis.atob(value);
        decoded = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          decoded[i] = binary.charCodeAt(i);
        }
      } catch {
        throw new Sep24WithdrawalError(
          "INVALID_MEMO",
          "Anchor hash memo is neither 64-char hex nor valid base64."
        );
      }
      if (decoded.byteLength !== 32) {
        throw new Sep24WithdrawalError(
          "INVALID_MEMO",
          `Anchor hash memo must decode to exactly 32 bytes (received ${decoded.byteLength} bytes); refusing to truncate.`
        );
      }
      hexValue = Array.from(decoded)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
    return { memoType: "hash", memoValue: hexValue, memo: Memo.hash(hexValue) };
  }

  throw new Sep24WithdrawalError(
    "INVALID_MEMO",
    `Unsupported anchor memo type "${memoType}". Expected "id", "text", or "hash".`
  );
}

/**
 * Pre-flight checks before SEP-24 initiation:
 * - asset supported per probed `/info` capabilities
 * - amount within anchor min/max (with limits shown in errors)
 * - recipient trustline and available balance sufficiency
 * - clear warning when amount is below the fee-efficient threshold implied by `feeFixed`
 */
export function runSep24Preflight(
  input: Sep24PreflightInput
): Sep24PreflightResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (input.amount <= 0n) {
    errors.push("Withdrawal amount must be greater than zero.");
  }

  if (!input.capability || !input.capability.enabled) {
    errors.push(
      `Asset ${input.assetCode} is not supported for SEP-24 withdrawals by this anchor.`
    );
  } else {
    const cap = input.capability;
    if (cap.minAmount !== undefined && input.amount < cap.minAmount) {
      errors.push(
        `Amount ${smallestUnitsToDecimal(input.amount, input.decimals)} ${input.assetCode} is below the anchor minimum of ${smallestUnitsToDecimal(cap.minAmount, input.decimals)} ${input.assetCode}.`
      );
    }
    if (cap.maxAmount !== undefined && input.amount > cap.maxAmount) {
      errors.push(
        `Amount ${smallestUnitsToDecimal(input.amount, input.decimals)} ${input.assetCode} exceeds the anchor maximum of ${smallestUnitsToDecimal(cap.maxAmount, input.decimals)} ${input.assetCode}.`
      );
    }
    if (cap.feeFixed !== undefined && cap.feeFixed > 0n && input.amount > 0n) {
      const multiplier = input.feeEfficiencyMultiplier ?? 10n;
      const feeStr = smallestUnitsToDecimal(cap.feeFixed, input.decimals);
      const thresholdStr = smallestUnitsToDecimal(
        cap.feeFixed * multiplier,
        input.decimals
      );
      if (input.amount <= cap.feeFixed) {
        errors.push(
          `Amount does not cover the anchor's fixed fee of ${feeStr} ${input.assetCode}.`
        );
      } else if (input.amount < cap.feeFixed * multiplier) {
        warnings.push(
          `Anchor fixed fee is ${feeStr} ${input.assetCode}; amounts below ${thresholdStr} ${input.assetCode} lose more than ${Math.round(100 / Number(multiplier))}% to fixed fees.`
        );
      }
    }
  }

  if (input.assetCode !== "XLM" && !input.hasTrustline) {
    errors.push(
      `Account is missing a Stellar trustline for ${input.assetCode}.`
    );
  }

  if (input.amount > input.availableBalance) {
    errors.push(
      `Insufficient ${input.assetCode} balance: available ${smallestUnitsToDecimal(input.availableBalance, input.decimals)}, requested ${smallestUnitsToDecimal(input.amount, input.decimals)}.`
    );
  }

  return { ok: errors.length === 0, errors, warnings };
}

function parseOptionalSmallestUnits(
  value: number | string | undefined,
  decimals: number
): bigint | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return decimalToSmallestUnits(String(value), decimals);
}

function normalizeSepAsset(asset: string): { code: string; issuer?: string } {
  const trimmed = asset.trim();
  if (trimmed.startsWith("stellar:")) {
    const rest = trimmed.slice("stellar:".length);
    const [code, issuer] = rest.split(":");
    return issuer ? { code: code ?? "", issuer } : { code: code ?? "" };
  }
  const [code, issuer] = trimmed.split(":");
  return issuer ? { code: code ?? "", issuer } : { code: code ?? "" };
}

export interface RawSep24AnchorTransaction {
  id: string;
  status: string;
  withdraw_anchor_account?: string;
  withdraw_memo?: string;
  withdraw_memo_type?: string;
  amount_in?: string;
  amountIn?: string;
  amount_in_asset?: string;
  message?: string;
}

/**
 * Verifies that anchor payment instructions match the initiated withdrawal
 * (payer account, destination address, amount, asset, and exact memo) before
 * prompting a wallet signature.
 */
export function buildVerifiedAnchorPayment(
  session: Sep24WithdrawalSession,
  tx: RawSep24AnchorTransaction,
  payerAccount: string
): Sep24PaymentInstruction {
  if (payerAccount !== session.account) {
    throw new Sep24WithdrawalError(
      "ACCOUNT_MISMATCH",
      `Connected wallet (${payerAccount}) differs from the SEP-10 authenticated account (${session.account}). Switch wallets or restart the anchor flow.`
    );
  }

  const destination =
    tx.withdraw_anchor_account ?? session.withdrawAnchorAccount ?? "";
  if (!destination || !StrKey.isValidEd25519PublicKey(destination)) {
    throw new Sep24WithdrawalError(
      "PAYMENT_INSTRUCTION_MISMATCH",
      "Anchor did not return a valid Stellar destination account (withdraw_anchor_account)."
    );
  }

  const expectedAmount = BigInt(session.amount);
  const reportedAmountStr =
    tx.amount_in ?? tx.amountIn ?? session.anchorAmountIn;
  if (reportedAmountStr !== undefined) {
    const reportedAmount = decimalToSmallestUnits(
      reportedAmountStr,
      session.decimals
    );
    if (reportedAmount !== expectedAmount) {
      throw new Sep24WithdrawalError(
        "PAYMENT_INSTRUCTION_MISMATCH",
        `Anchor requested ${reportedAmountStr} ${session.assetCode}, which does not match initiated amount ${session.amountDecimal} ${session.assetCode}. Aborting before signing.`
      );
    }
  }

  const reportedAssetStr = tx.amount_in_asset ?? session.anchorAssetIn;
  if (reportedAssetStr !== undefined) {
    const parsed = normalizeSepAsset(reportedAssetStr);
    const codeMismatch = parsed.code !== session.assetCode;
    const issuerMismatch =
      Boolean(session.assetIssuer) &&
      Boolean(parsed.issuer) &&
      parsed.issuer !== session.assetIssuer;
    if (codeMismatch || issuerMismatch) {
      throw new Sep24WithdrawalError(
        "PAYMENT_INSTRUCTION_MISMATCH",
        `Anchor requested asset "${reportedAssetStr}", which does not match initiated asset ${session.assetCode}. Aborting before signing.`
      );
    }
  }

  const memoResult = buildStellarMemo(
    tx.withdraw_memo_type ?? session.withdrawMemoType,
    tx.withdraw_memo ?? session.withdrawMemo
  );

  return Object.freeze({
    destination,
    assetCode: session.assetCode,
    ...(session.assetIssuer ? { assetIssuer: session.assetIssuer } : {}),
    amount: expectedAmount,
    amountDecimal: session.amountDecimal,
    memoType: memoResult.memoType,
    memoValue: memoResult.memoValue,
    memo: memoResult.memo,
    transactionId: session.transactionId ?? tx.id,
  });
}

const ACTIVE_STATES: ReadonlySet<Sep24WithdrawalState> = new Set([
  "initiating",
  "awaiting-hosted-flow",
  "awaiting-payment",
  "payment-submitting",
  "payment-submitted",
  "abandoned",
]);

/**
 * Stateful, resumable SEP-24 hosted withdrawal flow controller.
 * Persists transaction state across page reloads so mid-flow reloads resume
 * from the persisted `transactionId` without creating duplicate anchor txs.
 */
export class Sep24WithdrawalFlow {
  private readonly opts: Sep24WithdrawalFlowOptions;
  private readonly fetchFn: AnchorFetch;
  private readonly storage: Sep24WithdrawalStorage;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly anchorClient: AnchorLiveClient;
  private readonly sessionKey: string;
  private inFlightInitiation: Promise<Sep24WithdrawalSession> | null = null;
  private inFlightPayment: Promise<Sep24WithdrawalSession> | null = null;
  private cachedTransferServer: string | null = null;

  constructor(opts: Sep24WithdrawalFlowOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.storage = opts.storage ?? createBrowserStorage();
    this.now = opts.now ?? (() => Date.now());
    this.sleep =
      opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.anchorClient = new AnchorLiveClient({
      homeDomain: opts.homeDomain,
      fetchFn: this.fetchFn,
      timeoutMs: this.timeoutMs,
    });
    this.sessionKey = sep24SessionKey(opts.streamId, opts.account);
  }

  loadSession(): Sep24WithdrawalSession | null {
    const raw = this.storage.getItem(this.sessionKey);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Sep24WithdrawalSession;
    } catch {
      return null;
    }
  }

  private saveSession(session: Sep24WithdrawalSession): Sep24WithdrawalSession {
    session.updatedAt = this.now();
    this.storage.setItem(this.sessionKey, JSON.stringify(session));
    return session;
  }

  clearSession(): void {
    this.storage.removeItem(this.sessionKey);
  }

  private async transferServer(): Promise<string> {
    if (this.cachedTransferServer) return this.cachedTransferServer;
    try {
      const endpoints = await this.anchorClient.discover();
      if (!endpoints.transferServerSep24) {
        throw new Sep24WithdrawalError(
          "DISCOVERY_FAILED",
          `Anchor ${this.opts.homeDomain} does not publish TRANSFER_SERVER_SEP0024.`
        );
      }
      this.cachedTransferServer = endpoints.transferServerSep24;
      return endpoints.transferServerSep24;
    } catch (err) {
      if (err instanceof Sep24WithdrawalError) throw err;
      throw new Sep24WithdrawalError(
        "DISCOVERY_FAILED",
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  /** Probes SEP-24 `GET /info` for the configured asset's withdrawal capability. */
  async probeCapability(): Promise<Sep24AssetCapability | null> {
    const server = await this.transferServer();
    const res = await this.fetchFn(`${server}/info`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Sep24WithdrawalError(
        "DISCOVERY_FAILED",
        `Anchor /info returned HTTP ${res.status}.`
      );
    }
    const body = (await res.json()) as {
      withdraw?: Record<
        string,
        {
          enabled?: boolean;
          min_amount?: number | string;
          max_amount?: number | string;
          fee_fixed?: number | string;
          fee_percent?: number | string;
        }
      >;
    };
    const entry = body.withdraw?.[this.opts.assetCode];
    if (!entry) return null;
    const minAmount = parseOptionalSmallestUnits(
      entry.min_amount,
      this.opts.decimals
    );
    const maxAmount = parseOptionalSmallestUnits(
      entry.max_amount,
      this.opts.decimals
    );
    const feeFixed = parseOptionalSmallestUnits(
      entry.fee_fixed,
      this.opts.decimals
    );
    return {
      assetCode: this.opts.assetCode,
      ...(this.opts.assetIssuer ? { assetIssuer: this.opts.assetIssuer } : {}),
      enabled: Boolean(entry.enabled),
      ...(minAmount !== undefined ? { minAmount } : {}),
      ...(maxAmount !== undefined ? { maxAmount } : {}),
      ...(feeFixed !== undefined ? { feeFixed } : {}),
      ...(entry.fee_percent !== undefined
        ? { feePercent: String(entry.fee_percent) }
        : {}),
    };
  }

  /**
   * Initiates a SEP-24 interactive withdrawal with idempotency protection:
   * - Duplicate clicks / concurrent calls share the same in-flight promise.
   * - If an active session already exists in storage, resumes it instead of
   *   creating a duplicate anchor transaction.
   */
  async initiate(params: {
    amount: bigint;
    availableBalance: bigint;
    hasTrustline: boolean;
    capability?: Sep24AssetCapability | null;
  }): Promise<Sep24WithdrawalSession> {
    if (this.inFlightInitiation) {
      return this.inFlightInitiation;
    }

    const existing = this.loadSession();
    if (existing && ACTIVE_STATES.has(existing.state)) {
      if (
        existing.amount !== params.amount.toString() ||
        existing.homeDomain !== this.opts.homeDomain ||
        existing.assetCode !== this.opts.assetCode ||
        (existing.assetIssuer ?? undefined) !== this.opts.assetIssuer
      ) {
        throw new Sep24WithdrawalError(
          "ANCHOR_FAILURE",
          "An active SEP-24 session exists for different amount/anchor/asset; reconcile or finish it before starting another."
        );
      }
      // Even without a transaction id, a prior POST may have reached the
      // anchor. Never create a second anchor transaction automatically.
      return existing;
    }

    const run = (async (): Promise<Sep24WithdrawalSession> => {
      const capability =
        params.capability !== undefined
          ? params.capability
          : await this.probeCapability();
      const preflight = runSep24Preflight({
        assetCode: this.opts.assetCode,
        ...(this.opts.assetIssuer ? { assetIssuer: this.opts.assetIssuer } : {}),
        decimals: this.opts.decimals,
        amount: params.amount,
        availableBalance: params.availableBalance,
        hasTrustline: params.hasTrustline,
        capability,
      });
      if (!preflight.ok) {
        throw new Sep24WithdrawalError(
          "PREFLIGHT_FAILED",
          preflight.errors.join(" ")
        );
      }

      const token = this.opts.getAuthToken();
      if (!token) {
        throw new Sep24WithdrawalError(
          "AUTH_REQUIRED",
          "SEP-10 authentication token is required before initiating an anchor withdrawal."
        );
      }

      const amountDecimal = smallestUnitsToDecimal(
        params.amount,
        this.opts.decimals
      );
      const session = this.saveSession({
        sessionKey: this.sessionKey,
        streamId: this.opts.streamId,
        homeDomain: this.opts.homeDomain,
        account: this.opts.account,
        assetCode: this.opts.assetCode,
        ...(this.opts.assetIssuer ? { assetIssuer: this.opts.assetIssuer } : {}),
        decimals: this.opts.decimals,
        amount: params.amount.toString(),
        amountDecimal,
        state: "initiating",
        updatedAt: this.now(),
      });

      const server = await this.transferServer();
      const payload: Record<string, string> = {
        asset_code: this.opts.assetCode,
        amount: amountDecimal,
        account: this.opts.account,
      };
      if (this.opts.assetIssuer) {
        payload.asset_issuer = this.opts.assetIssuer;
      }

      const res = await this.fetchFn(
        `${server}/transactions/withdraw/interactive`,
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        }
      );

      if (!res.ok) {
        // 5xx/408/429 may mean anchor created tx; keep blocking state.
        session.state = res.status >= 500 || res.status === 408 || res.status === 429 ? "initiating" : "failed";
        session.errorCode = "INITIATION_FAILED";
        session.errorMessage = `Anchor interactive withdraw returned HTTP ${res.status}.`;
        this.saveSession(session);
        throw new Sep24WithdrawalError(
          "INITIATION_FAILED",
          session.errorMessage
        );
      }

      const data = (await res.json()) as {
        type?: string;
        url?: string;
        id?: string;
      };
      if (
        data.type !== "interactive_customer_info_needed" ||
        !data.url ||
        !data.id
      ) {
        session.state = "failed";
        session.errorCode = "INITIATION_FAILED";
        session.errorMessage =
          "Anchor returned an unexpected interactive withdrawal response.";
        this.saveSession(session);
        throw new Sep24WithdrawalError(
          "INITIATION_FAILED",
          session.errorMessage
        );
      }

      if (!isAllowedInteractiveUrl(data.url)) {
        session.state = "failed";
        session.errorCode = "INVALID_INTERACTIVE_URL";
        session.errorMessage =
          "Anchor returned a non-HTTPS interactive URL; refusing to open.";
        this.saveSession(session);
        throw new Sep24WithdrawalError(
          "INVALID_INTERACTIVE_URL",
          session.errorMessage
        );
      }

      session.transactionId = data.id;
      session.interactiveUrl = data.url;
      session.state = "awaiting-hosted-flow";

      if (this.opts.openWindow) {
        const handle = this.opts.openWindow(
          data.url,
          "_blank",
          "noopener,noreferrer"
        );
        session.popupBlocked = handle === null;
      }

      return this.saveSession(session);
    })();

    this.inFlightInitiation = run;
    try {
      return await run;
    } finally {
      this.inFlightInitiation = null;
    }
  }

  /** Marks the current awaiting-hosted-flow session as user-abandoned (still resumable). */
  markAbandoned(): Sep24WithdrawalSession | null {
    const session = this.loadSession();
    if (!session) return null;
    if (session.state === "awaiting-hosted-flow") {
      session.state = "abandoned";
      return this.saveSession(session);
    }
    return session;
  }

  /**
   * Fetches the latest transaction status from the anchor and advances the
   * persisted state machine. Safe to call after a page reload.
   */
  async syncStatus(): Promise<{
    session: Sep24WithdrawalSession;
    transaction: RawSep24AnchorTransaction;
  }> {
    const session = this.loadSession();
    if (!session || !session.transactionId) {
      throw new Sep24WithdrawalError(
        "INITIATION_FAILED",
        "No persisted SEP-24 withdrawal session to resume."
      );
    }
    const token = this.opts.getAuthToken();
    if (!token) {
      throw new Sep24WithdrawalError(
        "AUTH_REQUIRED",
        "SEP-10 authentication token is required to poll transaction status."
      );
    }

    const server = await this.transferServer();
    const url = `${server}/transaction?id=${encodeURIComponent(session.transactionId)}`;
    const res = await this.fetchFn(url, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Sep24WithdrawalError(
        "ANCHOR_FAILURE",
        `Anchor /transaction returned HTTP ${res.status}.`
      );
    }
    const body = (await res.json()) as {
      transaction?: RawSep24AnchorTransaction;
    };
    const tx = body.transaction;
    if (!tx || !tx.status) {
      throw new Sep24WithdrawalError(
        "ANCHOR_FAILURE",
        "Anchor /transaction response missing transaction payload."
      );
    }

    session.anchorStatus = tx.status;
    if (tx.withdraw_anchor_account) {
      session.withdrawAnchorAccount = tx.withdraw_anchor_account;
    }
    if (tx.withdraw_memo) {
      session.withdrawMemo = tx.withdraw_memo;
    }
    if (
      tx.withdraw_memo_type === "id" ||
      tx.withdraw_memo_type === "text" ||
      tx.withdraw_memo_type === "hash"
    ) {
      session.withdrawMemoType = tx.withdraw_memo_type;
    }
    if (tx.amount_in !== undefined) {
      session.anchorAmountIn = tx.amount_in;
    }
    if (tx.amount_in_asset !== undefined) {
      session.anchorAssetIn = tx.amount_in_asset;
    }

    if (tx.status === "pending_user_transfer_start") {
      if (!session.stellarTxHash) {
        session.state = "awaiting-payment";
      }
    } else if (tx.status === "completed") {
      session.state = "completed";
    } else if (tx.status === "expired") {
      session.state = "failed";
      session.expired = true;
      session.errorCode = "SESSION_EXPIRED";
      session.errorMessage =
        "Anchor interactive session expired before completion. You can safely start a new withdrawal.";
    } else if (
      tx.status === "error" ||
      tx.status === "no_market" ||
      tx.status === "too_small" ||
      tx.status === "too_large" ||
      tx.status === "refunded"
    ) {
      session.state = "failed";
      session.errorCode = "ANCHOR_FAILURE";
      session.errorMessage =
        tx.message ?? `Anchor reported terminal status "${tx.status}".`;
    } else if (
      session.state === "abandoned" &&
      tx.status === "incomplete"
    ) {
      // Keep abandoned state while user has not finished hosted flow.
    }

    this.saveSession(session);
    return { session, transaction: tx };
  }

  /**
   * Polls until the anchor reaches `pending_user_transfer_start` or a terminal
   * status (`completed`, `expired`, `error`, etc.).
   */
  async pollUntilPaymentReady(options?: {
    intervalMs?: number;
    maxAttempts?: number;
  }): Promise<{
    session: Sep24WithdrawalSession;
    transaction: RawSep24AnchorTransaction;
  }> {
    const intervalMs = options?.intervalMs ?? 1_500;
    const maxAttempts = options?.maxAttempts ?? 40;
    let last!: Awaited<ReturnType<Sep24WithdrawalFlow["syncStatus"]>>;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      last = await this.syncStatus();
      const status = last.transaction.status;
      if (
        status === "pending_user_transfer_start" ||
        SEP24_TERMINAL_STATUSES.has(status)
      ) {
        return last;
      }
      if (attempt + 1 < maxAttempts) {
        await this.sleep(intervalMs);
      }
    }
    return last;
  }

  /**
   * Verifies anchor payment instructions and submits the Stellar payment via
   * the caller's wallet adapter callback. Refuses to sign on any memo/amount/
   * asset/account mismatch, and refuses to double-pay if a tx hash is already
   * recorded or the session expired.
   */
  async submitAnchorPayment(params: {
    payerAccount: string;
    submitPayment: (
      instruction: Sep24PaymentInstruction
    ) => Promise<{ hash: string }>;
  }): Promise<Sep24WithdrawalSession> {
    if (this.inFlightPayment) return this.inFlightPayment;
    const run = this.submitAnchorPaymentOnce(params);
    this.inFlightPayment = run;
    try { return await run; } finally { if (this.inFlightPayment === run) this.inFlightPayment = null; }
  }

  private async submitAnchorPaymentOnce(params: {
    payerAccount: string;
    submitPayment: (
      instruction: Sep24PaymentInstruction
    ) => Promise<{ hash: string }>;
  }): Promise<Sep24WithdrawalSession> {
    const { session, transaction } = await this.syncStatus();

    if (session.expired || transaction.status === "expired") {
      throw new Sep24WithdrawalError(
        "SESSION_EXPIRED",
        "Anchor session has expired; refusing to submit payment. Restart the withdrawal to get a fresh session."
      );
    }

    const persisted = this.loadSession();
    if (persisted?.stellarTxHash) return persisted;
    if (persisted?.state === "payment-submitting") {
      throw new Sep24WithdrawalError(
        "PAYMENT_SUBMISSION_FAILED",
        "A payment submission is already in progress or its outcome is unknown; reconcile with the anchor before paying again."
      );
    }
    if (session.stellarTxHash) {
      return session;
    }

    if (transaction.status !== "pending_user_transfer_start") {
      throw new Sep24WithdrawalError(
        "ANCHOR_FAILURE",
        `Anchor is in status "${transaction.status}", not "pending_user_transfer_start".`
      );
    }

    const instruction = buildVerifiedAnchorPayment(
      session,
      transaction,
      params.payerAccount
    );

    session.state = "payment-submitting";
    session.errorCode = undefined;
    session.errorMessage = undefined;
    this.saveSession(session);
    try {
      const result = await params.submitPayment(instruction);
      session.stellarTxHash = result.hash;
      session.state = "payment-submitted";
      return this.saveSession(session);
    } catch (err) {
      // Ambiguous: network may have accepted tx. Keep blocking state, never auto-repay.
      session.state = "payment-submitting";
      session.errorCode = "PAYMENT_SUBMISSION_FAILED";
      session.errorMessage = `Payment outcome unknown; reconcile before retrying. ${err instanceof Error ? err.message : String(err)}`;
      this.saveSession(session);
      throw new Sep24WithdrawalError(
        "PAYMENT_SUBMISSION_FAILED",
        session.errorMessage
      );
    }
  }

  /** Polls until the anchor reports a terminal status after payment submission. */
  async pollUntilCompleted(options?: {
    intervalMs?: number;
    maxAttempts?: number;
  }): Promise<Sep24WithdrawalSession> {
    const intervalMs = options?.intervalMs ?? 1_500;
    const maxAttempts = options?.maxAttempts ?? 40;
    let current = this.loadSession();
    if (!current) {
      throw new Sep24WithdrawalError(
        "INITIATION_FAILED",
        "No persisted SEP-24 withdrawal session to poll."
      );
    }
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const { session, transaction } = await this.syncStatus();
      current = session;
      if (SEP24_TERMINAL_STATUSES.has(transaction.status)) {
        return session;
      }
      if (attempt + 1 < maxAttempts) {
        await this.sleep(intervalMs);
      }
    }
    return current;
  }

  /**
   * Cleanly resets a failed, expired, or abandoned session so the user can
   * restart without risking a double-payment on an already-submitted tx.
   */
  restart(): void {
    const existing = this.loadSession();
    if (existing && (existing.state === "payment-submitting" || (existing.stellarTxHash && existing.state === "payment-submitted"))) {
      throw new Sep24WithdrawalError(
        "PAYMENT_SUBMISSION_FAILED",
        `Payment ${existing.stellarTxHash} was already submitted for transaction ${existing.transactionId}; refusing to clear before settlement.`
      );
    }
    this.clearSession();
  }
}

