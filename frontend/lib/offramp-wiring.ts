/**
 * Live wiring for auto-off-ramp rules (#775) on the stream detail page.
 *
 * This is the integrator layer the engine in `offramp-rules.ts` deliberately
 * left out: it polls observations (canonical available balance from the
 * page's live-accrual read, stream status, anchor health + fixed fee from
 * SEP-24 `/info`), evaluates the persisted rules scoped to this stream,
 * and turns a `prepare` decision into an honest prompt.
 *
 * Honesty rules enforced here:
 * - The claim leg is never auto-signed. {@link createPromptClaimPreparer}
 *   always returns `prompt-required` until the user has claimed through
 *   the prompt button (a wallet signature they initiate) or attests they
 *   already claimed. No signer is even passed into this module.
 * - The anchor leg needs a SEP-10 JWT from the user's own anchor session,
 *   pasted into the panel and held in memory only. Without one, initiation
 *   fails closed with a message saying so — no session is fabricated.
 * - Anchor health/fee come from live SEP-1 discovery + SEP-24 `/info`.
 *   Any failure reports unknown health/fee, and the engine fails closed.
 * - Account-scoped rules are NOT evaluated here: one stream page cannot
 *   observe the whole account, and evaluating them against a single
 *   stream's balance would be wrong. The panel says so.
 */

import {
  AnchorLiveClient,
  decimalToSmallestUnits,
  type AnchorFetch,
} from "./anchor-live";
import {
  appendOfframpAudit,
  evaluateOfframpRule,
  initialRuleState,
  prepareOfframpExecution,
  resolvePendingExecution,
  type ClaimPreparer,
  type OfframpAuditEntry,
  type OfframpNotification,
  type OfframpRule,
  type OfframpStore,
  type OfframpTarget,
  type PrepareOfframpResult,
  type SepAnchorClient,
} from "./offramp-rules";

// ------------------------------------------------------------ anchor client --

export interface AnchorObservation {
  /** `null` = unknown; evaluation fails closed. */
  healthy: boolean | null;
  /** Fixed fee in smallest units; `null` = unknown, fails closed. */
  fixedFee: bigint | null;
  detail?: string;
}

export interface LiveSepAnchorClientOptions {
  fetchFn?: AnchorFetch;
  /** SEP-10 JWT from the user's anchor session. Memory-only, never stored. */
  authToken?: () => string | undefined;
  /**
   * Decimals of the stream asset, for exact smallest-units <-> decimal
   * conversion of SEP-24 amounts/fees. When unknown, amounts cannot be
   * converted and the client fails closed instead of guessing.
   */
  assetDecimals?: () => number | undefined;
  timeoutMs?: number;
}

interface Sep24AssetInfo {
  enabled?: boolean;
  fee_fixed?: number | string;
  fee_percent?: number | string;
}

/** Exact smallest-units -> decimal string conversion (no floats). */
export function smallestUnitsToDecimal(amount: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error("decimals must be an integer between 0 and 18.");
  }
  const sign = amount < 0n ? "-" : "";
  const digits = (amount < 0n ? -amount : amount).toString().padStart(decimals + 1, "0");
  if (decimals === 0) return sign + digits;
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return fraction ? `${sign}${whole}.${fraction}` : sign + whole;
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
 * {@link SepAnchorClient} backed by live SEP-1 discovery (`anchor-live.ts`)
 * plus SEP-24 `/info` and interactive withdraw. Anchor-agnostic: the home
 * domain comes from each rule's target, never from a hardcoded anchor.
 */
export class LiveSepAnchorClient implements SepAnchorClient {
  private readonly fetchFn: AnchorFetch;
  private readonly authToken?: () => string | undefined;
  private readonly assetDecimals?: () => number | undefined;
  private readonly timeoutMs: number;
  private readonly discoveryClients = new Map<string, AnchorLiveClient>();

  constructor(options: LiveSepAnchorClientOptions = {}) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.authToken = options.authToken;
    this.assetDecimals = options.assetDecimals;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private discoveryClient(homeDomain: string): AnchorLiveClient {
    let client = this.discoveryClients.get(homeDomain);
    if (!client) {
      client = new AnchorLiveClient({ homeDomain, fetchFn: this.fetchFn });
      this.discoveryClients.set(homeDomain, client);
    }
    return client;
  }

  private async transferServer(homeDomain: string): Promise<string> {
    const endpoints = await this.discoveryClient(homeDomain).discover();
    if (!endpoints.transferServerSep24) {
      throw new Error(
        `Anchor ${homeDomain} does not publish TRANSFER_SERVER_SEP0024 in stellar.toml; SEP-24 off-ramp is unavailable.`
      );
    }
    return endpoints.transferServerSep24;
  }

  /**
   * Health + fixed fee from SEP-24 `/info`. Never throws: any discovery,
   * network, or shape problem reports unknown health/fee so evaluation
   * fails closed with the reason available for display.
   */
  async observe(target: OfframpTarget, assetCode: string): Promise<AnchorObservation> {
    try {
      const transfer = await this.transferServer(target.anchorHomeDomain);
      const res = await this.fetchFn(`${transfer}/info`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        return {
          healthy: null,
          fixedFee: null,
          detail: `Anchor /info returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json().catch(() => null)) as {
        withdraw?: Record<string, Sep24AssetInfo>;
      } | null;
      const asset = data?.withdraw?.[assetCode];
      if (!asset) {
        return {
          healthy: false,
          fixedFee: null,
          detail: `Anchor does not list ${assetCode} withdrawals in SEP-24 /info.`,
        };
      }
      if (asset.enabled === false) {
        return {
          healthy: false,
          fixedFee: null,
          detail: `Anchor has ${assetCode} withdrawals disabled.`,
        };
      }
      const decimals = this.assetDecimals?.();
      let fixedFee: bigint | null = null;
      if (asset.fee_fixed !== undefined && decimals !== undefined) {
        try {
          fixedFee = decimalToSmallestUnits(String(asset.fee_fixed), decimals);
        } catch {
          fixedFee = null;
        }
      }
      return {
        healthy: true,
        fixedFee,
        detail:
          fixedFee === null
            ? "Anchor fixed fee is not published in /info (or asset decimals are unknown); the fee ceiling cannot be verified."
            : undefined,
      };
    } catch (error) {
      return {
        healthy: null,
        fixedFee: null,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async checkHealth(
    target: OfframpTarget
  ): Promise<{ healthy: boolean; detail?: string }> {
    // Health re-check at initiation time. The asset code is not part of the
    // target, so this verifies discovery + transfer server reachability via
    // /info; per-asset enablement was checked in the observation.
    try {
      const transfer = await this.transferServer(target.anchorHomeDomain);
      const res = await this.fetchFn(`${transfer}/info`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      return res.ok
        ? { healthy: true }
        : { healthy: false, detail: `Anchor /info returned HTTP ${res.status}.` };
    } catch (error) {
      return {
        healthy: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async initiateWithdrawInteractive(request: {
    target: OfframpTarget;
    amount: bigint;
    assetCode: string;
    accountAddress: string;
    idempotencyKey: string;
  }): Promise<{
    anchorTxId: string;
    interactiveUrl?: string;
    status: string;
    withdrawAnchorAccount?: string;
    withdrawMemo?: string;
  }> {
    const token = this.authToken?.()?.trim();
    if (!token) {
      throw new Error(
        "A SEP-10 token from your anchor session is required to start the SEP-24 session. Paste it in the auto-off-ramp panel, then retry. Nothing was initiated or paid."
      );
    }
    const decimals = this.assetDecimals?.();
    if (decimals === undefined) {
      throw new Error(
        "Asset decimals are unknown, so the amount cannot be converted for the anchor. Nothing was initiated."
      );
    }
    const transfer = await this.transferServer(request.target.anchorHomeDomain);
    const body = new URLSearchParams({
      asset_code: request.assetCode,
      account: request.accountAddress,
      amount: smallestUnitsToDecimal(request.amount, decimals),
      lang: "en",
    });
    let res: Response;
    try {
      res = await this.fetchFn(`${transfer}/transactions/withdraw/interactive`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Bearer ${token}`,
        },
        body: body.toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(
        `Network error contacting anchor: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (!res.ok) {
      throw new Error(
        res.status === 401 || res.status === 403
          ? `Anchor returned HTTP ${res.status}: the SEP-10 token was rejected or expired. Nothing was initiated or paid.`
          : `Anchor returned HTTP ${res.status} starting the SEP-24 session. Nothing was paid.`
      );
    }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!data || typeof data.id !== "string" || !data.id) {
      throw new Error("Anchor interactive response is malformed (missing id); refusing to use it.");
    }
    if (data.type === "non_interactive_customer_info_needed") {
      throw new Error(
        "Anchor requires non-interactive customer info (SEP-12) before this withdrawal, which StreamPay does not collect. Nothing was initiated or paid."
      );
    }
    const url = typeof data.url === "string" ? data.url : undefined;
    if (url !== undefined && !isAllowedInteractiveUrl(url)) {
      throw new Error("Anchor returned a non-HTTPS interactive URL; refusing to open it.");
    }
    return {
      anchorTxId: data.id,
      interactiveUrl: url,
      status: typeof data.type === "string" ? data.type : "interactive_customer_info_needed",
    };
  }
}

// ----------------------------------------------------------- claim preparer --

/**
 * Claim preparer that never signs. Until the user claims through the
 * prompt (their own wallet signature) or attests they already claimed —
 * recorded by idempotency key in `claimedIdempotencyKeys` — every prepare
 * stops at a `sign-claim` prompt and no anchor session is created.
 */
export function createPromptClaimPreparer(options: {
  claimedIdempotencyKeys: () => ReadonlySet<string>;
}): ClaimPreparer {
  return {
    async prepareClaim(request) {
      if (options.claimedIdempotencyKeys().has(request.idempotencyKey)) {
        return {
          kind: "ready",
          claimReference: request.idempotencyKey,
          automatedSteps: [
            "Claim already completed by you in your wallet (not auto-signed)",
          ],
        };
      }
      return {
        kind: "prompt-required",
        promptKind: "sign-claim",
        message:
          `Claim ${request.amount.toString()} smallest units of ${request.rule.assetCode} to your wallet first. ` +
          "StreamPay will not sign this for you: use the claim button in the auto-off-ramp panel and approve it in your wallet.",
        automatedSteps: ["Evaluated the rule and prepared the execution amount"],
      };
    },
  };
}

// ------------------------------------------------------------------ prompts --

/** A user-action prompt produced by preparing an execution. */
export interface OfframpPrompt {
  ruleId: string;
  idempotencyKey: string;
  /** Smallest units, decimal string. */
  amount: string;
  stage: "claim-signature" | "anchor-hosted-kyc-bank" | "ready-to-sign-payment";
  message: string;
  manualSteps: string[];
  interactiveUrl?: string;
  anchorTxId?: string;
  withdrawAnchorAccount?: string;
  withdrawMemo?: string;
}

function promptFromResult(
  ruleId: string,
  amount: bigint,
  idempotencyKey: string,
  result: PrepareOfframpResult
): OfframpPrompt | null {
  if (result.kind === "prompt-required") {
    return {
      ruleId,
      idempotencyKey,
      amount: amount.toString(),
      stage: result.stage,
      message: result.message,
      manualSteps: result.manualSteps,
      interactiveUrl: result.interactiveUrl,
      anchorTxId: result.anchorTxId,
    };
  }
  if (result.kind === "ready") {
    return {
      ruleId,
      idempotencyKey,
      amount: amount.toString(),
      stage: "ready-to-sign-payment",
      message: result.message,
      manualSteps: result.manualSteps,
      anchorTxId: result.anchorTxId,
      withdrawAnchorAccount: result.withdrawAnchorAccount,
      withdrawMemo: result.withdrawMemo,
    };
  }
  return null;
}

export interface OfframpWiringDeps {
  anchorClient: SepAnchorClient;
  claimPreparer: ClaimPreparer;
  /** Live anchor health/fee for one rule; must fail closed, never throw. */
  observeAnchor: (rule: OfframpRule) => Promise<AnchorObservation>;
}

/**
 * Appends audit entries with ids made unique against the existing log.
 * The engine's prepare/resolve audit ids key on evaluation count + second,
 * so a claim prompt and its same-second continuation would collide (and
 * the panel keys rows by id); suffix duplicates instead of dropping them.
 */
function appendUniqueAudit(
  store: OfframpStore,
  entries: readonly OfframpAuditEntry[]
): OfframpStore {
  const seen = new Set(store.auditLog.map((entry) => entry.id));
  const unique = entries.map((entry) => {
    if (!seen.has(entry.id)) {
      seen.add(entry.id);
      return entry;
    }
    let suffix = 2;
    while (seen.has(`${entry.id}#${suffix}`)) suffix += 1;
    const id = `${entry.id}#${suffix}`;
    seen.add(id);
    return { ...entry, id };
  });
  return appendOfframpAudit(store, unique);
}

export interface OfframpPollResult {
  store: OfframpStore;
  notifications: OfframpNotification[];
  prompts: OfframpPrompt[];
  /** Human-readable status lines (aborts, anchor detail) for display. */
  messages: string[];
}

/**
 * Prepares the pending execution of one rule (claim prompt first, anchor
 * session only after the claim is done). Used by the poll tick right after
 * a `prepare` decision and by the panel's continue/resume buttons.
 */
export async function preparePendingOfframp(args: {
  store: OfframpStore;
  ruleId: string;
  accountAddress: string | null;
  now: number;
  deps: Pick<OfframpWiringDeps, "anchorClient" | "claimPreparer">;
}): Promise<OfframpPollResult> {
  const rule = args.store.rules.find((candidate) => candidate.id === args.ruleId);
  const state = args.store.states[args.ruleId];
  if (!rule || !state?.pending) {
    return { store: args.store, notifications: [], prompts: [], messages: [] };
  }
  const pending = state.pending;
  const result = await prepareOfframpExecution({
    rule,
    state,
    idempotencyKey: pending.idempotencyKey,
    accountAddress: args.accountAddress,
    guardrails: { killSwitch: args.store.killSwitch },
    anchor: args.deps.anchorClient,
    claimPreparer: args.deps.claimPreparer,
    now: args.now,
  });
  const store = appendUniqueAudit(
    {
      ...args.store,
      states: { ...args.store.states, [rule.id]: result.nextState },
    },
    [result.auditEntry]
  );
  const prompt = promptFromResult(rule.id, pending.amount, pending.idempotencyKey, result);
  return {
    store,
    notifications: result.notifications,
    prompts: prompt ? [prompt] : [],
    messages: result.kind === "aborted" ? [result.message] : [],
  };
}

/**
 * One polling tick for the rules scoped to `streamId`: observe, evaluate,
 * audit, notify, and prepare (prompt) any execution whose trigger fired.
 * Account-scoped rules are left untouched — see the module doc.
 */
export async function runOfframpPoll(args: {
  store: OfframpStore;
  streamId: string;
  accountAddress: string | null;
  streamStatus: string;
  /** Canonical accrued-but-unwithdrawn balance, smallest units. */
  available: bigint;
  /** Cumulative accrued including withdrawn, smallest units. */
  totalAccrued: bigint;
  now: number;
  deps: OfframpWiringDeps;
}): Promise<OfframpPollResult> {
  let store = args.store;
  const notifications: OfframpNotification[] = [];
  const prompts: OfframpPrompt[] = [];
  const messages: string[] = [];
  const anchorCache = new Map<string, AnchorObservation>();

  const streamRules = store.rules.filter(
    (rule) => rule.scope.kind === "stream" && rule.scope.streamId === args.streamId
  );

  for (const rule of streamRules) {
    const state =
      store.states[rule.id] ??
      initialRuleState(rule, args.now, args.totalAccrued);

    // Only spend a network read when the rule could actually prepare;
    // otherwise unknown fee/health is fine because earlier ladder rungs
    // (kill switch, opt-out, suspension, trigger) decide first. The one
    // case that must not see a fabricated unknown is trigger-due, which
    // is exactly the enabled/unsuspended case fetched here.
    let anchor: AnchorObservation = { healthy: null, fixedFee: null };
    if (rule.enabled && !store.killSwitch && !state.suspended && !state.pending) {
      const cacheKey = `${rule.target.anchorHomeDomain}:${rule.assetCode}`;
      const cached = anchorCache.get(cacheKey);
      if (cached) {
        anchor = cached;
      } else {
        anchor = await args.deps.observeAnchor(rule);
        anchorCache.set(cacheKey, anchor);
        if (anchor.detail) messages.push(anchor.detail);
      }
    }

    const evaluation = evaluateOfframpRule(
      rule,
      state,
      {
        accountAddress: args.accountAddress,
        streamStatus: args.streamStatus,
        available: args.available,
        totalAccrued: args.totalAccrued,
        fixedFee: anchor.fixedFee,
        anchorHealthy: anchor.healthy,
      },
      { killSwitch: store.killSwitch },
      args.now
    );
    store = appendUniqueAudit(
      { ...store, states: { ...store.states, [rule.id]: evaluation.nextState } },
      [evaluation.auditEntry]
    );
    notifications.push(...evaluation.notifications);

    if (evaluation.decision.kind === "prepare") {
      const prepared = await preparePendingOfframp({
        store,
        ruleId: rule.id,
        accountAddress: args.accountAddress,
        now: args.now,
        deps: args.deps,
      });
      store = prepared.store;
      notifications.push(...prepared.notifications);
      prompts.push(...prepared.prompts);
      messages.push(...prepared.messages);
    }
  }

  return { store, notifications, prompts, messages };
}

/** Resolves a pending execution on the user's attestation, with audit. */
export function resolveOfframpPending(args: {
  store: OfframpStore;
  ruleId: string;
  outcome: "completed" | "abandoned";
  now: number;
}): OfframpStore {
  const rule = args.store.rules.find((candidate) => candidate.id === args.ruleId);
  const state = args.store.states[args.ruleId];
  if (!rule || !state) return args.store;
  const resolved = resolvePendingExecution(rule, state, args.outcome, args.now);
  return appendUniqueAudit(
    { ...args.store, states: { ...args.store.states, [rule.id]: resolved.nextState } },
    [resolved.auditEntry]
  );
}

// --- UI copy ------------------------------------------------------------
//
// Copy lives here rather than in JSX because the i18n extraction gate
// forbids new hardcoded JSX strings, mirroring OFFRAMP_RULES_COPY.

export const OFFRAMP_WIRING_COPY = {
  accountScopeNote:
    "Account-wide rules are not evaluated on a single stream page, because this page can only observe this stream's balance. Stream-scoped rules for this stream are polled while this page is open.",
  pollingNote: (seconds: number): string =>
    `Polling this stream's accrued balance and anchor health every ${seconds} seconds while this page is open and visible. Nothing is signed automatically.`,
  lastChecked: (iso: string): string => `Last checked ${iso}.`,
  waitingForBalance: "Waiting for the stream balance read before evaluating rules.",
  tokenLabel: "SEP-10 token from your anchor session (memory only, never stored)",
  tokenHelp:
    "Needed only to start the anchor's SEP-24 session after you claim. Paste it before continuing; without it initiation fails closed and nothing is paid.",
  promptHeading: "Action needed",
  claimButton: (amount: string, assetCode: string): string =>
    `Claim ${amount} smallest units of ${assetCode} (wallet prompt)`,
  alreadyClaimedButton: "I already claimed — continue to anchor",
  claiming: "Waiting for your wallet…",
  continueButton: "Continue to anchor session",
  openAnchorButton: "Open anchor hosted page",
  markCompletedButton: "Mark completed",
  abandonButton: "Abandon this execution",
  dismissButton: "Dismiss",
  pendingResume:
    "An execution was prepared earlier and is still pending. No duplicate will be queued. Claim first if you have not, then continue — or abandon it.",
  paymentInstructions: (account: string, memo: string | undefined): string =>
    `Pay the anchor account ${account}${memo ? ` with memo ${memo}` : ""}. Signing that payment is your wallet action; it is never auto-signed.`,
  claimFailed: (message: string): string => `Claim did not complete: ${message}`,
} as const;
