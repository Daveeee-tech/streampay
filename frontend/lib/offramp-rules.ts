/**
 * Auto-off-ramp rules engine with guardrails (#775).
 *
 * A recipient may opt in — per stream or per account — to rules that watch
 * accrued-but-unwithdrawn balance and, when a trigger fires, *prepare* an
 * off-ramp through a generic SEP-24 anchor: claim the accrued funds to the
 * recipient wallet, then hand the user a hosted anchor session to complete.
 *
 * ## Execution honesty (read this before wiring anything to it)
 *
 * This engine prepares and prompts. It does not, and cannot, fully automate
 * an off-ramp:
 *
 * - SEP-24 hosted KYC, bank-detail entry and fee confirmation happen on the
 *   anchor's hosted page and always pause for the user.
 * - Signing the Stellar payment to the anchor always needs the user's
 *   wallet. No authority this codebase can record covers it: a signed claim
 *   intent (see `claim-scheduler.ts`) authorizes one `withdraw_max` to the
 *   recipient's own wallet, and delegated session keys are a design record,
 *   not shipped surface (`docs/SESSION_KEYS_SECURITY.md`: merged #660,
 *   reverted #697 for Wasm size).
 * - What existing machinery *can* automate, given a recorded authority:
 *   evaluation, guardrails, audit, notifications, submitting a held signed
 *   claim intent when it is still valid and within the granted amount, and
 *   SEP-1/SEP-38/SEP-24 discovery, quote and status reads
 *   (`anchor-live.ts`).
 *
 * No execution is prepared without a recorded, unexpired, in-scope
 * {@link OfframpAuthority}. The engine never signs anything itself, never
 * holds fiat, KYC data, bank details or custody, and is anchor-agnostic:
 * anchors are reached only through the injected {@link SepAnchorClient}.
 *
 * ## Why client-side persistence
 *
 * Rules, state and the audit log persist in `localStorage`, scoped by
 * network + address following `storage.ts`. There is deliberately no
 * server-side copy: a server holding rules would need custody of the
 * authority/credentials to act on them (signed intents, SEP-10 tokens),
 * which is exactly the trust this design refuses. The cost is honest too:
 * rules only evaluate while the client runs, so a trigger crossed while
 * the tab is closed fires — coalesced into one execution — on next open.
 *
 * ## Money and time
 *
 * All amounts are `bigint` smallest units end to end; storage and audit
 * serialize them as decimal strings. All times are Unix seconds and all
 * schedule math is UTC epoch arithmetic (see {@link ScheduleTrigger}), so
 * evaluation is deterministic under a fake clock in any timezone.
 */

const DAY_SECONDS = 86_400;
const WEEK_SECONDS = 7 * DAY_SECONDS;
/** Floor for retry backoff after fee/anchor skips, even with cooldown 0. */
const MIN_RETRY_SECONDS = 60;
/** Default cap on the persisted local audit log (oldest pruned first). */
export const OFFRAMP_AUDIT_LOG_CAP = 500;

// ------------------------------------------------------------------ rules --

/** Fire once when available balance crosses `threshold` from below. */
export interface ThresholdTrigger {
  kind: "threshold";
  /** Smallest units. Re-arms only after available drops below this. */
  threshold: bigint;
}

/**
 * Fire once per period on a fixed UTC epoch grid:
 * slots are `floor((now - anchorEpochSeconds) / intervalSeconds)`.
 *
 * Timezone handling: the anchor is an absolute epoch second, chosen once
 * (the UI converts the user's local wall-clock pick to epoch at creation).
 * Intervals are exact epoch durations, so a weekly rule fires every
 * 604800s at the same UTC time; its local display time shifts across DST
 * transitions rather than the interval stretching or shrinking. Missed
 * slots (tab closed) coalesce into a single execution on next evaluation.
 */
export interface ScheduleTrigger {
  kind: "schedule";
  intervalSeconds: number;
  anchorEpochSeconds: number;
}

/**
 * Sweep a percentage of *new* accrual since the last execution.
 * Candidate = `floor(newAccrual * percentBps / 10_000)`, where newAccrual
 * is cumulative accrued minus the baseline recorded at the last completed
 * execution (or rule creation). The unswept remainder is not re-swept:
 * the baseline advances past it on completion.
 */
export interface PercentOfAccrualTrigger {
  kind: "percent-of-accrual";
  /** 1..10_000 basis points of new accrual to sweep. */
  percentBps: number;
}

export type OfframpTrigger =
  | ThresholdTrigger
  | ScheduleTrigger
  | PercentOfAccrualTrigger;

/** Opt-in scope: one stream, or the whole account (caller aggregates). */
export type OfframpRuleScope =
  | { kind: "stream"; streamId: string }
  | { kind: "account" };

/** Anchor + corridor a rule targets. Generic SEP identifiers only. */
export interface OfframpTarget {
  /** Anchor home domain for SEP-1 discovery, e.g. `anchor.example.com`. */
  anchorHomeDomain: string;
  /** SEP-38 style sell asset, e.g. `stellar:USDC:G...`. */
  sellAsset: string;
  /** SEP-38 style buy asset, e.g. `iso4217:NGN`. */
  buyAsset: string;
  countryCode?: string;
}

/**
 * Recorded authority to prepare executions. Required before any execution;
 * the engine never acts beyond it (amounts are capped to
 * `maxAmountPerExecution` when set).
 *
 * - `signed-claim-intent`: a signed `withdraw_max` intent held by the claim
 *   scheduler (`claim-runtime.ts`). Automates the claim leg only.
 * - `delegated-session-key`: recorded for forward compatibility; the
 *   on-chain delegation is not currently shipped, so a preparer must
 *   verify it live and prompt if it cannot.
 *
 * `reference` is an opaque id (e.g. queued claim id) — never a secret,
 * signed envelope, or token.
 */
export interface OfframpAuthority {
  id: string;
  kind: "signed-claim-intent" | "delegated-session-key";
  grantedAt: number;
  expiresAt: number | null;
  /** Stream the authority covers; `null` covers every stream in scope. */
  streamId: string | null;
  maxAmountPerExecution: bigint | null;
  reference?: string;
}

export interface OfframpRule {
  id: string;
  /** Wallet that opted in. Evaluation suspends if another wallet connects. */
  ownerAddress: string;
  scope: OfframpRuleScope;
  /** Display asset code, e.g. `USDC`. Amounts are its smallest units. */
  assetCode: string;
  trigger: OfframpTrigger;
  target: OfframpTarget;
  minPerExecution: bigint;
  maxPerExecution: bigint;
  cooldownSeconds: number;
  /** Unix seconds after which the rule never fires again; null = no expiry. */
  expiresAt: number | null;
  /** Opt-in switch for this rule. */
  enabled: boolean;
  /** Rolling 24h cap on completed executions; null = uncapped. */
  dailyCap: bigint | null;
  /** Rolling 7d cap on completed executions; null = uncapped. */
  weeklyCap: bigint | null;
  /**
   * Fee-share ceiling in basis points: skip (and notify) when the anchor's
   * fixed fee exceeds this share of the execution amount.
   */
  maxFeeShareBps: number;
  authority: OfframpAuthority | null;
  createdAt: number;
  updatedAt: number;
}

/** Structural validation. An invalid rule fails closed in evaluation. */
export function validateOfframpRule(rule: OfframpRule): string[] {
  const errors: string[] = [];
  if (!rule.id.trim()) errors.push("rule id is required");
  if (!rule.ownerAddress.trim()) errors.push("owner address is required");
  if (rule.scope.kind === "stream" && !rule.scope.streamId.trim()) {
    errors.push("stream scope requires a stream id");
  }
  if (!rule.target.anchorHomeDomain.trim()) {
    errors.push("target anchor home domain is required");
  }
  if (!rule.target.sellAsset.trim() || !rule.target.buyAsset.trim()) {
    errors.push("target corridor sell/buy assets are required");
  }
  if (rule.minPerExecution <= 0n) errors.push("min per execution must be positive");
  if (rule.maxPerExecution < rule.minPerExecution) {
    errors.push("max per execution must be at least min per execution");
  }
  if (!Number.isFinite(rule.cooldownSeconds) || rule.cooldownSeconds < 0) {
    errors.push("cooldown must be a non-negative number of seconds");
  }
  if (rule.expiresAt !== null && rule.expiresAt <= rule.createdAt) {
    errors.push("expiry must be after rule creation");
  }
  if (rule.dailyCap !== null && rule.dailyCap < rule.minPerExecution) {
    errors.push("daily cap is below min per execution; rule could never fire");
  }
  if (rule.weeklyCap !== null && rule.weeklyCap < rule.minPerExecution) {
    errors.push("weekly cap is below min per execution; rule could never fire");
  }
  if (
    !Number.isInteger(rule.maxFeeShareBps) ||
    rule.maxFeeShareBps < 0 ||
    rule.maxFeeShareBps > 10_000
  ) {
    errors.push("fee-share ceiling must be 0..10000 basis points");
  }
  switch (rule.trigger.kind) {
    case "threshold":
      if (rule.trigger.threshold <= 0n) errors.push("threshold must be positive");
      break;
    case "schedule":
      if (!Number.isInteger(rule.trigger.intervalSeconds) || rule.trigger.intervalSeconds <= 0) {
        errors.push("schedule interval must be a positive number of seconds");
      }
      if (!Number.isFinite(rule.trigger.anchorEpochSeconds)) {
        errors.push("schedule anchor must be a Unix epoch second");
      }
      break;
    case "percent-of-accrual":
      if (
        !Number.isInteger(rule.trigger.percentBps) ||
        rule.trigger.percentBps < 1 ||
        rule.trigger.percentBps > 10_000
      ) {
        errors.push("percent-of-accrual must be 1..10000 basis points");
      }
      break;
  }
  if (rule.authority) {
    if (rule.authority.expiresAt !== null && rule.authority.expiresAt <= rule.authority.grantedAt) {
      errors.push("authority expiry must be after it was granted");
    }
    if (
      rule.authority.maxAmountPerExecution !== null &&
      rule.authority.maxAmountPerExecution <= 0n
    ) {
      errors.push("authority max amount must be positive");
    }
  }
  return errors;
}

// ------------------------------------------------------------------ state --

export type SuspensionReason =
  | "wallet-disconnected"
  | "account-switched"
  | "stream-cancelled"
  | "stream-paused"
  | "rule-expired"
  | "manual";

export interface CompletedExecution {
  at: number;
  /** Smallest units. */
  amount: bigint;
  idempotencyKey: string;
}

/**
 * An execution the engine decided to prepare but that has not completed.
 * Its presence blocks duplicate queueing: evaluation waits, and a repeated
 * prepare with the same idempotency key returns the existing session.
 * Trigger state (threshold arm, schedule slot, accrual baseline) advances
 * only when the pending execution resolves as completed.
 */
export interface PendingExecution {
  idempotencyKey: string;
  amount: bigint;
  preparedAt: number;
  /** Schedule slot this execution satisfies, when schedule-triggered. */
  scheduleSlot: number | null;
  /** Cumulative accrued observed at prepare time (percent baseline). */
  totalAccruedAtPrepare: bigint;
  anchorTxId?: string;
  interactiveUrl?: string;
}

export interface OfframpRuleState {
  ruleId: string;
  /** Threshold trigger: true while a crossing may still fire. */
  thresholdArmed: boolean;
  /** Last schedule slot satisfied (or baselined at creation). */
  lastScheduleSlot: number | null;
  /** Cumulative accrued at last completed execution / creation. */
  accrualBaseline: bigint;
  lastExecutionAt: number | null;
  /** Earliest retry after a fee/anchor/cap skip. */
  nextRetryAt: number | null;
  /** Completed executions, pruned to the rolling weekly window. */
  executions: CompletedExecution[];
  pending: PendingExecution | null;
  suspended: { reason: SuspensionReason; at: number } | null;
  /** Monotonic evaluation counter; makes audit ids unique per second. */
  evaluationCount: number;
}

/**
 * Fresh state for a newly created (or previewed) rule. A schedule rule
 * baselines at the current slot, so it first fires at the *next* slot —
 * creating a rule never fires it immediately. A threshold rule starts
 * armed, so balance already above threshold fires on first evaluation
 * (that is also what coalesces downtime crossings into one execution).
 */
export function initialRuleState(
  rule: OfframpRule,
  now: number,
  baselineTotalAccrued: bigint = 0n
): OfframpRuleState {
  return {
    ruleId: rule.id,
    thresholdArmed: true,
    lastScheduleSlot:
      rule.trigger.kind === "schedule" ? scheduleSlot(rule.trigger, now) : null,
    accrualBaseline: baselineTotalAccrued,
    lastExecutionAt: null,
    nextRetryAt: null,
    executions: [],
    pending: null,
    suspended: null,
    evaluationCount: 0,
  };
}

/** Schedule slot containing `now` on the trigger's UTC epoch grid. */
export function scheduleSlot(trigger: ScheduleTrigger, now: number): number {
  return Math.floor((now - trigger.anchorEpochSeconds) / trigger.intervalSeconds);
}

/**
 * Suspends every rule immediately (wallet disconnect / account switch).
 * Suspension is sticky: reconnecting does not resume rules — the user
 * resumes explicitly via {@link resumeRuleState}, so a rule can never
 * fire in the first tick after an account change surprises the user.
 */
export function suspendAllRules(
  states: readonly OfframpRuleState[],
  reason: SuspensionReason,
  now: number
): OfframpRuleState[] {
  return states.map((state) =>
    state.suspended ? state : { ...state, suspended: { reason, at: now } }
  );
}

/** Explicit user resume. Expired rules still fail closed in evaluation. */
export function resumeRuleState(state: OfframpRuleState): OfframpRuleState {
  return { ...state, suspended: null };
}

// ------------------------------------------------------------- evaluation --

export interface OfframpObservation {
  /** Connected wallet; `null` when disconnected. */
  accountAddress: string | null;
  /**
   * Stream status for stream-scoped rules (`Active`, `Paused`,
   * `Cancelled`, ...). For account scope the caller aggregates: pass
   * `Active` while any in-scope stream can accrue.
   */
  streamStatus: string;
  /** Accrued-but-unwithdrawn balance, smallest units. */
  available: bigint;
  /** Cumulative accrued (including already withdrawn), smallest units. */
  totalAccrued: bigint;
  /**
   * Anchor fixed fee in the same smallest units, from SEP-24 `/info` or a
   * SEP-38 quote. `null` = unknown; evaluation fails closed because the
   * fee-share ceiling cannot be verified.
   */
  fixedFee: bigint | null;
  /** Anchor health; `null` = unknown and also fails closed. */
  anchorHealthy: boolean | null;
}

export interface OfframpGuardrails {
  /** Global kill switch: when true, no rule prepares an execution. */
  killSwitch: boolean;
}

export type OfframpDecisionKind = "wait" | "skip" | "prepare";

export type OfframpReason =
  | "trigger-met"
  | "below-threshold"
  | "threshold-not-rearmed"
  | "schedule-not-due"
  | "accrual-below-minimum"
  | "below-minimum"
  | "cooldown"
  | "pending-execution"
  | "opted-out"
  | "kill-switch"
  | "wallet-disconnected"
  | "account-switched"
  | "suspended"
  | "stream-cancelled"
  | "stream-paused"
  | "rule-expired"
  | "invalid-rule"
  | "no-authority"
  | "authority-expired"
  | "authority-scope-mismatch"
  | "daily-cap"
  | "weekly-cap"
  | "fee-ceiling"
  | "fee-unknown"
  | "anchor-unhealthy"
  | "anchor-health-unknown"
  | "anchor-error"
  | "prepared"
  | "prompt-required"
  | "completed"
  | "abandoned";

export interface OfframpDecision {
  kind: OfframpDecisionKind;
  reason: OfframpReason;
  /** Execution amount for `prepare`, smallest units. */
  amount?: bigint;
  /** Deterministic per trigger occurrence; safe to retry preparation. */
  idempotencyKey?: string;
  /** When a skip may be retried, Unix seconds. */
  nextRetryAt?: number;
  detail?: string;
}

/**
 * One audit record. Every evaluation, preparation, skip and resolution
 * produces exactly one. Amounts are decimal strings (smallest units).
 * The log is local-only and contains no KYC, bank or credential data.
 */
export interface OfframpAuditEntry {
  id: string;
  ruleId: string;
  at: number;
  outcome: "wait" | "skip" | "prepare" | "prompt-required" | "ready" | "aborted" | "completed" | "abandoned";
  reason: OfframpReason;
  available: string;
  amount: string | null;
  idempotencyKey: string | null;
  detail: string | null;
}

/**
 * Notification intent for the caller to deliver (in-app, or mapped onto
 * `lib/notifications/` channels by wiring code). `dedupeKey` is stable per
 * rule+reason+trigger occurrence so repeated ticks do not re-notify.
 */
export interface OfframpNotification {
  kind: "offramp-skip" | "offramp-prepare" | "offramp-suspended" | "offramp-prompt";
  ruleId: string;
  reason: OfframpReason;
  title: string;
  body: string;
  dedupeKey: string;
  amount: string | null;
}

export interface OfframpEvaluation {
  decision: OfframpDecision;
  nextState: OfframpRuleState;
  auditEntry: OfframpAuditEntry;
  notifications: OfframpNotification[];
}

function retryDelay(rule: OfframpRule): number {
  return Math.max(rule.cooldownSeconds, MIN_RETRY_SECONDS);
}

function windowTotal(
  executions: readonly CompletedExecution[],
  now: number,
  windowSeconds: number
): bigint {
  let total = 0n;
  for (const execution of executions) {
    if (execution.at > now - windowSeconds && execution.at <= now) {
      total += execution.amount;
    }
  }
  return total;
}

function pruneExecutions(
  executions: readonly CompletedExecution[],
  now: number
): CompletedExecution[] {
  return executions.filter((execution) => execution.at > now - WEEK_SECONDS);
}

function authorityProblem(
  rule: OfframpRule,
  now: number
): Extract<OfframpReason, "no-authority" | "authority-expired" | "authority-scope-mismatch"> | null {
  const authority = rule.authority;
  if (!authority) return "no-authority";
  if (authority.expiresAt !== null && now >= authority.expiresAt) {
    return "authority-expired";
  }
  if (rule.scope.kind === "stream") {
    if (authority.streamId !== null && authority.streamId !== rule.scope.streamId) {
      return "authority-scope-mismatch";
    }
  } else if (authority.streamId !== null) {
    // A stream-bound authority cannot cover an account-wide rule.
    return "authority-scope-mismatch";
  }
  return null;
}

interface TriggerCheck {
  due: boolean;
  /** Raw candidate before min/max/cap/authority sizing, when due. */
  candidate: bigint;
  waitReason: OfframpReason;
  /** Stable identity of this trigger occurrence, for idempotency. */
  occurrenceKey: string;
  scheduleSlot: number | null;
}

function checkTrigger(
  rule: OfframpRule,
  state: OfframpRuleState,
  observation: OfframpObservation,
  now: number
): TriggerCheck {
  const trigger = rule.trigger;
  switch (trigger.kind) {
    case "threshold": {
      if (observation.available < trigger.threshold) {
        return { due: false, candidate: 0n, waitReason: "below-threshold", occurrenceKey: "threshold", scheduleSlot: null };
      }
      if (!state.thresholdArmed) {
        return { due: false, candidate: 0n, waitReason: "threshold-not-rearmed", occurrenceKey: "threshold", scheduleSlot: null };
      }
      // One execution per crossing, however far past the threshold the
      // balance jumped during downtime; sizing below applies the caps.
      return {
        due: true,
        candidate: observation.available,
        waitReason: "below-threshold",
        occurrenceKey: `threshold:${state.accrualBaseline.toString()}:${state.executions.length}`,
        scheduleSlot: null,
      };
    }
    case "schedule": {
      const slot = scheduleSlot(trigger, now);
      const last = state.lastScheduleSlot;
      if (last === null || slot <= last) {
        return { due: false, candidate: 0n, waitReason: "schedule-not-due", occurrenceKey: `slot:${slot}`, scheduleSlot: slot };
      }
      // However many slots were missed, they coalesce into one execution
      // keyed by the latest slot.
      return {
        due: true,
        candidate: observation.available,
        waitReason: "schedule-not-due",
        occurrenceKey: `slot:${slot}`,
        scheduleSlot: slot,
      };
    }
    case "percent-of-accrual": {
      const newAccrual =
        observation.totalAccrued > state.accrualBaseline
          ? observation.totalAccrued - state.accrualBaseline
          : 0n;
      const candidate = (newAccrual * BigInt(trigger.percentBps)) / 10_000n;
      const capped = candidate > observation.available ? observation.available : candidate;
      if (capped < rule.minPerExecution) {
        return { due: false, candidate: capped, waitReason: "accrual-below-minimum", occurrenceKey: `accrual:${state.accrualBaseline}`, scheduleSlot: null };
      }
      return {
        due: true,
        candidate: capped,
        waitReason: "accrual-below-minimum",
        occurrenceKey: `accrual:${state.accrualBaseline}`,
        scheduleSlot: null,
      };
    }
  }
}

/**
 * The pure decision core: `(rule, state, observation, guardrails, now)`
 * → decision + next state + audit entry + notifications. No I/O, no
 * clock reads, no randomness — deterministic under a fake clock.
 *
 * Decision ladder, first match wins:
 *  1. wallet disconnected / account switched → suspend + skip
 *  2. global kill switch → skip
 *  3. rule opted out → wait
 *  4. rule expired → suspend + skip
 *  5. rule suspended → skip (sticky until explicit resume)
 *  6. stream cancelled / paused → suspend + skip
 *  7. invalid rule → skip (fail closed)
 *  8. authority missing / expired / out of scope → skip + notify
 *  9. trigger not due → wait (re-arms a threshold that dropped below)
 * 10. pending execution → wait (never queue a duplicate)
 * 11. cooldown / skip-retry backoff → wait
 * 12. sizing: min/max per execution, authority max, rolling daily/weekly
 *     caps (cap down when possible; skip + notify when exhausted)
 * 13. fee unknown or above fee-share ceiling → skip + notify + backoff
 * 14. anchor unhealthy or health unknown → skip + notify + backoff
 * 15. otherwise → prepare one execution (pending until resolved)
 */
export function evaluateOfframpRule(
  rule: OfframpRule,
  state: OfframpRuleState,
  observation: OfframpObservation,
  guardrails: OfframpGuardrails,
  now: number
): OfframpEvaluation {
  const evaluationCount = state.evaluationCount + 1;
  let nextState: OfframpRuleState = {
    ...state,
    evaluationCount,
    executions: pruneExecutions(state.executions, now),
  };

  const finish = (
    decision: OfframpDecision,
    notifications: OfframpNotification[] = []
  ): OfframpEvaluation => ({
    decision,
    nextState,
    auditEntry: {
      id: `${rule.id}:eval:${evaluationCount}`,
      ruleId: rule.id,
      at: now,
      outcome: decision.kind,
      reason: decision.reason,
      available: observation.available.toString(),
      amount: decision.amount?.toString() ?? null,
      idempotencyKey: decision.idempotencyKey ?? null,
      detail: decision.detail ?? null,
    },
    notifications,
  });

  const skipNotice = (
    reason: OfframpReason,
    title: string,
    body: string,
    occurrenceKey = "guardrail"
  ): OfframpNotification => ({
    kind: "offramp-skip",
    ruleId: rule.id,
    reason,
    title,
    body,
    dedupeKey: `${rule.id}:${reason}:${occurrenceKey}`,
    amount: null,
  });

  // 1. Wallet identity: disconnect / switch suspends immediately.
  if (observation.accountAddress === null || observation.accountAddress !== rule.ownerAddress) {
    const reason: OfframpReason =
      observation.accountAddress === null ? "wallet-disconnected" : "account-switched";
    if (!nextState.suspended) {
      nextState = { ...nextState, suspended: { reason, at: now } };
    }
    return finish({ kind: "skip", reason, detail: "all rules suspended until explicitly resumed" }, [
      {
        kind: "offramp-suspended",
        ruleId: rule.id,
        reason,
        title: "Auto-off-ramp suspended",
        body:
          reason === "wallet-disconnected"
            ? "Wallet disconnected; auto-off-ramp rules are suspended until you resume them."
            : "Connected account changed; auto-off-ramp rules are suspended until you resume them.",
        dedupeKey: `${rule.id}:${reason}:${now}`,
        amount: null,
      },
    ]);
  }

  // 2. Global kill switch.
  if (guardrails.killSwitch) {
    return finish({ kind: "skip", reason: "kill-switch" }, [
      skipNotice("kill-switch", "Auto-off-ramp paused", "The global kill switch is on; no off-ramp was prepared."),
    ]);
  }

  // 3. Opt-in.
  if (!rule.enabled) {
    return finish({ kind: "wait", reason: "opted-out" });
  }

  // 4. Expiry.
  if (rule.expiresAt !== null && now >= rule.expiresAt) {
    if (!nextState.suspended) {
      nextState = { ...nextState, suspended: { reason: "rule-expired", at: now } };
    }
    return finish({ kind: "skip", reason: "rule-expired" }, [
      skipNotice("rule-expired", "Auto-off-ramp rule expired", "This rule reached its expiry and will not fire again."),
    ]);
  }

  // 5. Sticky suspension.
  if (nextState.suspended) {
    return finish({
      kind: "skip",
      reason: "suspended",
      detail: nextState.suspended.reason,
    });
  }

  // 6. Stream lifecycle.
  if (observation.streamStatus === "Cancelled" || observation.streamStatus === "Paused") {
    const reason: OfframpReason =
      observation.streamStatus === "Cancelled" ? "stream-cancelled" : "stream-paused";
    nextState = { ...nextState, suspended: { reason, at: now } };
    return finish({ kind: "skip", reason, detail: "rule suspended; resume explicitly to re-enable" }, [
      {
        kind: "offramp-suspended",
        ruleId: rule.id,
        reason,
        title: "Auto-off-ramp suspended",
        body: `Stream is ${observation.streamStatus.toLowerCase()}; the rule is suspended with reason ${reason}.`,
        dedupeKey: `${rule.id}:${reason}:${now}`,
        amount: null,
      },
    ]);
  }

  // 7. Fail closed on a malformed rule.
  const errors = validateOfframpRule(rule);
  if (errors.length > 0) {
    return finish({ kind: "skip", reason: "invalid-rule", detail: errors.join("; ") }, [
      skipNotice("invalid-rule", "Auto-off-ramp rule invalid", errors.join("; ")),
    ]);
  }

  // 8. Recorded authority is mandatory.
  const problem = authorityProblem(rule, now);
  if (problem) {
    return finish({ kind: "skip", reason: problem }, [
      skipNotice(
        problem,
        "Auto-off-ramp needs your authority",
        problem === "no-authority"
          ? "No authority is recorded for this rule, so nothing was prepared. Grant authority to enable it."
          : problem === "authority-expired"
            ? "The recorded authority expired, so nothing was prepared. Re-grant authority to continue."
            : "The recorded authority does not cover this rule's scope, so nothing was prepared."
      ),
    ]);
  }

  // Threshold re-arm is observable even when the trigger is not due.
  if (
    rule.trigger.kind === "threshold" &&
    observation.available < rule.trigger.threshold &&
    !nextState.thresholdArmed
  ) {
    nextState = { ...nextState, thresholdArmed: true };
  }

  // 9. Trigger.
  const trigger = checkTrigger(rule, nextState, observation, now);
  if (!trigger.due) {
    return finish({ kind: "wait", reason: trigger.waitReason });
  }

  // 10. Never queue a duplicate while one execution is unresolved.
  if (nextState.pending) {
    return finish({
      kind: "wait",
      reason: "pending-execution",
      idempotencyKey: nextState.pending.idempotencyKey,
      amount: nextState.pending.amount,
    });
  }

  // 11. Cooldown after completion, backoff after skips.
  const cooldownUntil =
    nextState.lastExecutionAt === null
      ? null
      : nextState.lastExecutionAt + rule.cooldownSeconds;
  const blockedUntil = Math.max(cooldownUntil ?? 0, nextState.nextRetryAt ?? 0);
  if (now < blockedUntil) {
    return finish({ kind: "wait", reason: "cooldown", nextRetryAt: blockedUntil });
  }

  // 12. Sizing within every bound. Cap down where possible; only skip
  // when a bound makes a minimum execution impossible.
  let amount = trigger.candidate;
  if (amount > rule.maxPerExecution) amount = rule.maxPerExecution;
  const authorityMax = rule.authority?.maxAmountPerExecution ?? null;
  if (authorityMax !== null && amount > authorityMax) amount = authorityMax;
  if (amount > observation.available) amount = observation.available;

  const capChecks: Array<{ reason: "daily-cap" | "weekly-cap"; cap: bigint | null; window: number; label: string }> = [
    { reason: "daily-cap", cap: rule.dailyCap, window: DAY_SECONDS, label: "daily" },
    { reason: "weekly-cap", cap: rule.weeklyCap, window: WEEK_SECONDS, label: "weekly" },
  ];
  for (const check of capChecks) {
    if (check.cap === null) continue;
    const used = windowTotal(nextState.executions, now, check.window);
    const remaining = check.cap - used;
    if (remaining < rule.minPerExecution) {
      const nextRetryAt = now + retryDelay(rule);
      nextState = { ...nextState, nextRetryAt };
      return finish({ kind: "skip", reason: check.reason, nextRetryAt }, [
        skipNotice(
          check.reason,
          "Auto-off-ramp skipped: cap reached",
          `The rolling ${check.label} cap leaves ${remaining.toString()} smallest units, below the rule minimum. Nothing was prepared.`,
          trigger.occurrenceKey
        ),
      ]);
    }
    if (amount > remaining) amount = remaining;
  }

  if (amount < rule.minPerExecution) {
    // Balance may grow into the minimum; wait rather than skip-notify.
    return finish({ kind: "wait", reason: "below-minimum" });
  }

  // 13. Fee-share ceiling on the anchor's fixed fee.
  if (observation.fixedFee === null) {
    const nextRetryAt = now + retryDelay(rule);
    nextState = { ...nextState, nextRetryAt };
    return finish({ kind: "skip", reason: "fee-unknown", nextRetryAt }, [
      skipNotice(
        "fee-unknown",
        "Auto-off-ramp skipped: fee unknown",
        "The anchor fixed fee could not be verified against your fee ceiling, so nothing was prepared.",
        trigger.occurrenceKey
      ),
    ]);
  }
  if (observation.fixedFee * 10_000n > amount * BigInt(rule.maxFeeShareBps)) {
    const nextRetryAt = now + retryDelay(rule);
    nextState = { ...nextState, nextRetryAt };
    return finish({ kind: "skip", reason: "fee-ceiling", nextRetryAt, amount }, [
      skipNotice(
        "fee-ceiling",
        "Auto-off-ramp skipped: fees too high",
        `Fixed fee ${observation.fixedFee.toString()} exceeds ${rule.maxFeeShareBps} bps of the ${amount.toString()} smallest-unit execution. Nothing was prepared.`,
        trigger.occurrenceKey
      ),
    ]);
  }

  // 14. Anchor health, checked before initiation.
  if (observation.anchorHealthy !== true) {
    const reason: OfframpReason =
      observation.anchorHealthy === false ? "anchor-unhealthy" : "anchor-health-unknown";
    const nextRetryAt = now + retryDelay(rule);
    nextState = { ...nextState, nextRetryAt };
    return finish({ kind: "skip", reason, nextRetryAt, amount }, [
      skipNotice(
        reason,
        "Auto-off-ramp skipped: anchor unavailable",
        "The anchor did not pass its health check, so no off-ramp was initiated. It will retry after the cooldown.",
        trigger.occurrenceKey
      ),
    ]);
  }

  // 15. Prepare exactly one execution. The idempotency key is stable for
  // this trigger occurrence across retries (threshold occurrences key on
  // the accrual baseline + arm cycle via evaluation count at first fire;
  // the pending record pins it until resolved).
  const idempotencyKey =
    rule.trigger.kind === "threshold"
      ? `${rule.id}:threshold:${state.accrualBaseline.toString()}:${nextState.executions.length}`
      : `${rule.id}:${trigger.occurrenceKey}`;
  nextState = {
    ...nextState,
    nextRetryAt: null,
    pending: {
      idempotencyKey,
      amount,
      preparedAt: now,
      scheduleSlot: trigger.scheduleSlot,
      totalAccruedAtPrepare: observation.totalAccrued,
    },
  };
  return finish(
    { kind: "prepare", reason: "trigger-met", amount, idempotencyKey },
    [
      {
        kind: "offramp-prepare",
        ruleId: rule.id,
        reason: "trigger-met",
        title: "Auto-off-ramp ready to prepare",
        body: `Preparing an off-ramp of ${amount.toString()} smallest units of ${rule.assetCode}. The anchor's hosted KYC/bank step will still need your action.`,
        dedupeKey: idempotencyKey,
        amount: amount.toString(),
      },
    ]
  );
}

/**
 * Resolves a pending execution once the caller knows the outcome.
 * `completed` records the execution for caps/cooldown and advances the
 * trigger (threshold disarms until balance drops below it, schedule slot
 * is consumed, percent baseline advances). `abandoned`/`failed` clears
 * the pending record without consuming the trigger and backs off for the
 * retry delay, so the same occurrence can be prepared again — once.
 */
export function resolvePendingExecution(
  rule: OfframpRule,
  state: OfframpRuleState,
  outcome: "completed" | "abandoned" | "failed",
  now: number
): { nextState: OfframpRuleState; auditEntry: OfframpAuditEntry } {
  const pending = state.pending;
  const auditEntry: OfframpAuditEntry = {
    id: `${rule.id}:resolve:${state.evaluationCount}:${now}`,
    ruleId: rule.id,
    at: now,
    outcome: outcome === "completed" ? "completed" : "abandoned",
    reason: outcome === "completed" ? "completed" : "abandoned",
    available: "0",
    amount: pending?.amount.toString() ?? null,
    idempotencyKey: pending?.idempotencyKey ?? null,
    detail: pending ? null : "no pending execution to resolve",
  };
  if (!pending) return { nextState: state, auditEntry };

  if (outcome !== "completed") {
    return {
      nextState: { ...state, pending: null, nextRetryAt: now + retryDelay(rule) },
      auditEntry,
    };
  }
  return {
    nextState: {
      ...state,
      pending: null,
      nextRetryAt: null,
      lastExecutionAt: now,
      thresholdArmed: rule.trigger.kind === "threshold" ? false : state.thresholdArmed,
      lastScheduleSlot:
        pending.scheduleSlot !== null ? pending.scheduleSlot : state.lastScheduleSlot,
      accrualBaseline: pending.totalAccruedAtPrepare,
      executions: pruneExecutions(
        [...state.executions, { at: now, amount: pending.amount, idempotencyKey: pending.idempotencyKey }],
        now
      ),
    },
    auditEntry,
  };
}

// ---------------------------------------------------------------- preview --

export interface AccrualSample {
  at: number;
  available: bigint;
  totalAccrued: bigint;
  streamStatus?: string;
  fixedFee?: bigint | null;
  anchorHealthy?: boolean | null;
}

export interface OfframpPreview {
  executions: Array<{ at: number; amount: bigint; idempotencyKey: string }>;
  totalAmount: bigint;
  /** Audit entry for every replayed sample, in order. */
  evaluations: OfframpAuditEntry[];
  /** Skip/wait reasons that prevented executions during the replay. */
  warnings: string[];
}

/**
 * Replays recent accrual history through the pure engine so the user sees
 * exactly what a rule *would have done* before enabling it.
 *
 * Simulation assumptions (stated in the UI): each prepared execution
 * completes immediately, its amount is subtracted from later samples'
 * available balance, fees/health default to the sampled values (fee `0`,
 * healthy when a sample omits them), and — because preview runs before
 * authority is granted — a missing authority is assumed granted, with a
 * warning saying so. Nothing is signed, sent, or persisted.
 */
export function previewOfframpRule(
  rule: OfframpRule,
  samples: readonly AccrualSample[],
  options: { killSwitch?: boolean } = {}
): OfframpPreview {
  const ordered = [...samples].sort((a, b) => a.at - b.at);
  const warnings: string[] = [];
  const previewRule: OfframpRule = rule.authority
    ? rule
    : {
        ...rule,
        authority: {
          id: "preview-assumed-authority",
          kind: "signed-claim-intent",
          grantedAt: ordered[0]?.at ?? rule.createdAt,
          expiresAt: null,
          streamId: rule.scope.kind === "stream" ? rule.scope.streamId : null,
          maxAmountPerExecution: null,
        },
      };
  if (!rule.authority) {
    warnings.push(
      "Preview assumes authority will be granted; no execution can be prepared until it is recorded."
    );
  }
  if (options.killSwitch) {
    warnings.push("Global kill switch is on; preview shows it blocking every execution.");
  }

  let state = initialRuleState(
    previewRule,
    ordered[0]?.at ?? rule.createdAt,
    ordered[0]?.totalAccrued ?? 0n
  );
  // A schedule preview should show firings inside the window, so baseline
  // one slot before the first sample rather than at creation time.
  if (previewRule.trigger.kind === "schedule" && ordered.length > 0) {
    state = {
      ...state,
      lastScheduleSlot: scheduleSlot(previewRule.trigger, ordered[0].at) - 1,
    };
  }

  const executions: OfframpPreview["executions"] = [];
  const evaluations: OfframpAuditEntry[] = [];
  let simulatedSpent = 0n;
  let totalAmount = 0n;

  for (const sample of ordered) {
    const available =
      sample.available > simulatedSpent ? sample.available - simulatedSpent : 0n;
    const result = evaluateOfframpRule(
      previewRule,
      state,
      {
        accountAddress: previewRule.ownerAddress,
        streamStatus: sample.streamStatus ?? "Active",
        available,
        totalAccrued: sample.totalAccrued,
        fixedFee: sample.fixedFee ?? 0n,
        anchorHealthy: sample.anchorHealthy ?? true,
      },
      { killSwitch: options.killSwitch ?? false },
      sample.at
    );
    state = result.nextState;
    evaluations.push(result.auditEntry);
    if (result.decision.kind === "prepare" && result.decision.amount !== undefined) {
      const amount = result.decision.amount;
      executions.push({
        at: sample.at,
        amount,
        idempotencyKey: result.decision.idempotencyKey ?? "",
      });
      totalAmount += amount;
      simulatedSpent += amount;
      state = resolvePendingExecution(previewRule, state, "completed", sample.at).nextState;
    }
  }

  return { executions, totalAmount, evaluations, warnings };
}

// --------------------------------------------------------------- prepare --

/**
 * Generic, anchor-agnostic SEP client. Implementations wrap SEP-1
 * discovery + SEP-24 `/info`, interactive withdraw and transaction status
 * (see `anchor-live.ts`); the engine knows no anchor by name and never
 * receives KYC or bank data — those stay on the anchor's hosted page.
 */
export interface SepAnchorClient {
  checkHealth(target: OfframpTarget): Promise<{ healthy: boolean; detail?: string }>;
  initiateWithdrawInteractive(request: {
    target: OfframpTarget;
    amount: bigint;
    assetCode: string;
    accountAddress: string;
    idempotencyKey: string;
  }): Promise<{
    anchorTxId: string;
    /** Hosted KYC/bank page; absent when the anchor needs no interaction. */
    interactiveUrl?: string;
    status: string;
    /** Set when ready for the Stellar payment leg. */
    withdrawAnchorAccount?: string;
    withdrawMemo?: string;
  }>;
}

/**
 * Prepares the claim leg (stream → recipient wallet) under recorded
 * authority. `ready` means existing machinery can complete the claim
 * (e.g. a held signed intent is valid and in-amount); `prompt-required`
 * means the user must sign/grant something first. A preparer must never
 * sign beyond the authority it is handed.
 */
export interface ClaimPreparer {
  prepareClaim(request: {
    rule: OfframpRule;
    amount: bigint;
    authority: OfframpAuthority;
    idempotencyKey: string;
  }): Promise<
    | { kind: "ready"; claimReference: string; automatedSteps: string[] }
    | {
        kind: "prompt-required";
        promptKind: "sign-claim" | "grant-authority" | "confirm";
        message: string;
        automatedSteps: string[];
      }
  >;
}

export type PrepareOfframpResult =
  | {
      kind: "prompt-required";
      stage: "claim-signature" | "anchor-hosted-kyc-bank";
      message: string;
      anchorTxId?: string;
      interactiveUrl?: string;
      automatedSteps: string[];
      manualSteps: string[];
      nextState: OfframpRuleState;
      auditEntry: OfframpAuditEntry;
      notifications: OfframpNotification[];
    }
  | {
      kind: "ready";
      /** Everything automatable is done; the payment leg needs a signature. */
      message: string;
      anchorTxId: string;
      withdrawAnchorAccount?: string;
      withdrawMemo?: string;
      automatedSteps: string[];
      manualSteps: string[];
      nextState: OfframpRuleState;
      auditEntry: OfframpAuditEntry;
      notifications: OfframpNotification[];
    }
  | {
      kind: "aborted";
      reason: OfframpReason;
      message: string;
      nextRetryAt: number | null;
      nextState: OfframpRuleState;
      auditEntry: OfframpAuditEntry;
      notifications: OfframpNotification[];
    };

const MANUAL_ANCHOR_STEPS = [
  "Complete the anchor's hosted KYC and bank-detail steps (StreamPay never sees them)",
  "Confirm the anchor's fee and payout amount on the hosted page",
  "Sign the Stellar payment to the anchor in your wallet",
];

/**
 * Turns a `prepare` decision into a claim + anchor session, honestly:
 * re-checks kill switch, wallet identity, authority and anchor health at
 * initiation time (health can change between evaluation and initiation),
 * asks the claim preparer what it can automate, and only then initiates
 * the SEP-24 interactive session. Returns `prompt-required` whenever the
 * user must act — which, for hosted KYC/bank confirmation and the anchor
 * payment signature, is always.
 *
 * Failure handling: an unhealthy anchor or an initiation error aborts
 * cleanly — pending is cleared, the trigger is not consumed, retry is
 * backed off by the cooldown, and re-evaluation reproduces the same
 * idempotency key so the anchor can dedupe a session that may have been
 * created before an ambiguous failure. Calling prepare again for an
 * already-initiated pending execution returns the existing session
 * without contacting the anchor (no duplicate queue).
 */
export async function prepareOfframpExecution(args: {
  rule: OfframpRule;
  state: OfframpRuleState;
  idempotencyKey: string;
  accountAddress: string | null;
  guardrails: OfframpGuardrails;
  anchor: SepAnchorClient;
  claimPreparer: ClaimPreparer;
  now: number;
}): Promise<PrepareOfframpResult> {
  const { rule, state, now } = args;
  const pending = state.pending;

  const audit = (
    outcome: OfframpAuditEntry["outcome"],
    reason: OfframpReason,
    detail: string | null
  ): OfframpAuditEntry => ({
    id: `${rule.id}:prepare:${state.evaluationCount}:${now}`,
    ruleId: rule.id,
    at: now,
    outcome,
    reason,
    available: "0",
    amount: pending?.amount.toString() ?? null,
    idempotencyKey: args.idempotencyKey,
    detail,
  });

  const abort = (
    reason: OfframpReason,
    message: string,
    clearPending: boolean
  ): PrepareOfframpResult => {
    const nextRetryAt = clearPending ? now + retryDelay(rule) : null;
    return {
      kind: "aborted",
      reason,
      message,
      nextRetryAt,
      nextState: clearPending
        ? { ...state, pending: null, nextRetryAt }
        : state,
      auditEntry: audit("aborted", reason, message),
      notifications: [
        {
          kind: "offramp-skip",
          ruleId: rule.id,
          reason,
          title: "Auto-off-ramp not initiated",
          body: message,
          dedupeKey: `${rule.id}:${reason}:${args.idempotencyKey}`,
          amount: pending?.amount.toString() ?? null,
        },
      ],
    };
  };

  if (!pending || pending.idempotencyKey !== args.idempotencyKey) {
    return abort(
      "pending-execution",
      "No matching pending execution; evaluate the rule again before preparing.",
      false
    );
  }
  // Already initiated: hand back the existing hosted session, never a second.
  if (pending.anchorTxId && pending.interactiveUrl) {
    return {
      kind: "prompt-required",
      stage: "anchor-hosted-kyc-bank",
      message:
        "This off-ramp was already initiated. Complete the anchor's hosted KYC/bank steps to continue.",
      anchorTxId: pending.anchorTxId,
      interactiveUrl: pending.interactiveUrl,
      automatedSteps: ["Reused the existing anchor session (no duplicate initiated)"],
      manualSteps: MANUAL_ANCHOR_STEPS,
      nextState: state,
      auditEntry: audit("prompt-required", "prompt-required", "existing anchor session reused"),
      notifications: [],
    };
  }
  if (args.accountAddress === null || args.accountAddress !== rule.ownerAddress) {
    const reason: OfframpReason =
      args.accountAddress === null ? "wallet-disconnected" : "account-switched";
    const result = abort(reason, "Wallet changed before initiation; nothing was initiated.", true);
    return {
      ...result,
      nextState: { ...result.nextState, suspended: { reason, at: now } },
    };
  }
  if (args.guardrails.killSwitch) {
    return abort("kill-switch", "Global kill switch is on; nothing was initiated.", true);
  }
  const problem = authorityProblem(rule, now);
  if (problem || !rule.authority) {
    return abort(
      problem ?? "no-authority",
      "Recorded authority is missing, expired or out of scope; nothing was initiated.",
      true
    );
  }

  // Health can flip between evaluation and initiation: re-check, abort
  // cleanly, retry per cooldown, never queue a duplicate.
  let health: { healthy: boolean; detail?: string };
  try {
    health = await args.anchor.checkHealth(rule.target);
  } catch (error) {
    return abort(
      "anchor-unhealthy",
      `Anchor health check failed (${error instanceof Error ? error.message : String(error)}); nothing was initiated. Retry after the cooldown.`,
      true
    );
  }
  if (!health.healthy) {
    return abort(
      "anchor-unhealthy",
      `Anchor became unhealthy before initiation${health.detail ? ` (${health.detail})` : ""}; nothing was initiated. Retry after the cooldown.`,
      true
    );
  }

  const claim = await args.claimPreparer.prepareClaim({
    rule,
    amount: pending.amount,
    authority: rule.authority,
    idempotencyKey: pending.idempotencyKey,
  });
  if (claim.kind === "prompt-required") {
    // Keep pending so evaluation cannot queue a duplicate while the user
    // signs; do not create an anchor session that would expire meanwhile.
    return {
      kind: "prompt-required",
      stage: "claim-signature",
      message: claim.message,
      automatedSteps: claim.automatedSteps,
      manualSteps: ["Sign the claim in your wallet", ...MANUAL_ANCHOR_STEPS],
      nextState: state,
      auditEntry: audit("prompt-required", "prompt-required", claim.message),
      notifications: [
        {
          kind: "offramp-prompt",
          ruleId: rule.id,
          reason: "prompt-required",
          title: "Auto-off-ramp needs your signature",
          body: claim.message,
          dedupeKey: `${rule.id}:prompt:${pending.idempotencyKey}`,
          amount: pending.amount.toString(),
        },
      ],
    };
  }

  let session: Awaited<ReturnType<SepAnchorClient["initiateWithdrawInteractive"]>>;
  try {
    session = await args.anchor.initiateWithdrawInteractive({
      target: rule.target,
      amount: pending.amount,
      assetCode: rule.assetCode,
      accountAddress: rule.ownerAddress,
      idempotencyKey: pending.idempotencyKey,
    });
  } catch (error) {
    return abort(
      "anchor-error",
      `Anchor initiation failed (${error instanceof Error ? error.message : String(error)}). Retry after the cooldown with the same idempotency key; do not pay anything yet.`,
      true
    );
  }

  const nextState: OfframpRuleState = {
    ...state,
    pending: {
      ...pending,
      anchorTxId: session.anchorTxId,
      interactiveUrl: session.interactiveUrl,
    },
  };
  const automatedSteps = [
    ...claim.automatedSteps,
    "Checked anchor health and initiated the SEP-24 session",
  ];

  if (session.interactiveUrl) {
    return {
      kind: "prompt-required",
      stage: "anchor-hosted-kyc-bank",
      message:
        "Claim prepared and anchor session initiated. Complete the anchor's hosted KYC/bank confirmation — StreamPay cannot do this step for you.",
      anchorTxId: session.anchorTxId,
      interactiveUrl: session.interactiveUrl,
      automatedSteps,
      manualSteps: MANUAL_ANCHOR_STEPS,
      nextState,
      auditEntry: audit("prompt-required", "prompt-required", "anchor hosted flow required"),
      notifications: [
        {
          kind: "offramp-prompt",
          ruleId: rule.id,
          reason: "prompt-required",
          title: "Off-ramp waiting on anchor verification",
          body: "Complete the anchor's hosted KYC/bank steps to continue your off-ramp.",
          dedupeKey: `${rule.id}:prompt:${pending.idempotencyKey}`,
          amount: pending.amount.toString(),
        },
      ],
    };
  }

  return {
    kind: "ready",
    message:
      "Claim and anchor session are prepared. Signing the Stellar payment to the anchor still requires your wallet — it is never auto-signed.",
    anchorTxId: session.anchorTxId,
    withdrawAnchorAccount: session.withdrawAnchorAccount,
    withdrawMemo: session.withdrawMemo,
    automatedSteps,
    manualSteps: ["Sign the Stellar payment to the anchor in your wallet"],
    nextState,
    auditEntry: audit("ready", "prepared", "payment instructions prepared; signature required"),
    notifications: [
      {
        kind: "offramp-prompt",
        ruleId: rule.id,
        reason: "prepared",
        title: "Off-ramp ready for your signature",
        body: "Review and sign the Stellar payment to the anchor to finish.",
        dedupeKey: `${rule.id}:ready:${pending.idempotencyKey}`,
        amount: pending.amount.toString(),
      },
    ],
  };
}

// --------------------------------------------------------------- storage --

/** Minimal storage surface; injectable for tests. */
export interface OfframpKeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface OfframpStore {
  version: 1;
  killSwitch: boolean;
  rules: OfframpRule[];
  states: Record<string, OfframpRuleState>;
  auditLog: OfframpAuditEntry[];
}

export const EMPTY_OFFRAMP_STORE: OfframpStore = {
  version: 1,
  killSwitch: false,
  rules: [],
  states: {},
  auditLog: [],
};

/**
 * Storage key scoped by network + address, following `storage.ts`
 * (`streampay:<network>:<address>:streamIds`): testnet rules never show
 * up on publicnet, and one wallet never sees another's rules.
 */
export function offrampStorageKey(networkLabel: string, address: string): string {
  return `streampay:${networkLabel}:${address}:offrampRules:v1`;
}

function defaultStorage(): OfframpKeyValueStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const BIGINT_RE = /^-?\d+$/;

function parseBigint(value: unknown): bigint | null {
  return typeof value === "string" && BIGINT_RE.test(value) ? BigInt(value) : null;
}

function serializeRule(rule: OfframpRule): unknown {
  return {
    ...rule,
    trigger:
      rule.trigger.kind === "threshold"
        ? { kind: "threshold", threshold: rule.trigger.threshold.toString() }
        : rule.trigger,
    minPerExecution: rule.minPerExecution.toString(),
    maxPerExecution: rule.maxPerExecution.toString(),
    dailyCap: rule.dailyCap?.toString() ?? null,
    weeklyCap: rule.weeklyCap?.toString() ?? null,
    authority: rule.authority
      ? {
          ...rule.authority,
          maxAmountPerExecution: rule.authority.maxAmountPerExecution?.toString() ?? null,
        }
      : null,
  };
}

function deserializeRule(raw: unknown): OfframpRule | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const min = parseBigint(r.minPerExecution);
  const max = parseBigint(r.maxPerExecution);
  if (min === null || max === null) return null;
  const triggerRaw = r.trigger as Record<string, unknown> | undefined;
  if (!triggerRaw) return null;
  let trigger: OfframpTrigger;
  if (triggerRaw.kind === "threshold") {
    const threshold = parseBigint(triggerRaw.threshold);
    if (threshold === null) return null;
    trigger = { kind: "threshold", threshold };
  } else if (triggerRaw.kind === "schedule") {
    trigger = {
      kind: "schedule",
      intervalSeconds: Number(triggerRaw.intervalSeconds),
      anchorEpochSeconds: Number(triggerRaw.anchorEpochSeconds),
    };
  } else if (triggerRaw.kind === "percent-of-accrual") {
    trigger = { kind: "percent-of-accrual", percentBps: Number(triggerRaw.percentBps) };
  } else {
    return null;
  }
  const authorityRaw = r.authority as Record<string, unknown> | null | undefined;
  let authority: OfframpAuthority | null = null;
  if (authorityRaw) {
    const authorityMax =
      authorityRaw.maxAmountPerExecution === null
        ? null
        : parseBigint(authorityRaw.maxAmountPerExecution);
    if (authorityRaw.maxAmountPerExecution !== null && authorityMax === null) return null;
    authority = {
      id: String(authorityRaw.id ?? ""),
      kind:
        authorityRaw.kind === "delegated-session-key"
          ? "delegated-session-key"
          : "signed-claim-intent",
      grantedAt: Number(authorityRaw.grantedAt),
      expiresAt: authorityRaw.expiresAt === null ? null : Number(authorityRaw.expiresAt),
      streamId: authorityRaw.streamId === null ? null : String(authorityRaw.streamId),
      maxAmountPerExecution: authorityMax,
      reference:
        typeof authorityRaw.reference === "string" ? authorityRaw.reference : undefined,
    };
  }
  const rule: OfframpRule = {
    id: String(r.id ?? ""),
    ownerAddress: String(r.ownerAddress ?? ""),
    scope: r.scope as OfframpRuleScope,
    assetCode: String(r.assetCode ?? ""),
    trigger,
    target: r.target as OfframpTarget,
    minPerExecution: min,
    maxPerExecution: max,
    cooldownSeconds: Number(r.cooldownSeconds),
    expiresAt: r.expiresAt === null ? null : Number(r.expiresAt),
    enabled: r.enabled === true,
    dailyCap: r.dailyCap === null ? null : parseBigint(r.dailyCap),
    weeklyCap: r.weeklyCap === null ? null : parseBigint(r.weeklyCap),
    maxFeeShareBps: Number(r.maxFeeShareBps),
    authority,
    createdAt: Number(r.createdAt),
    updatedAt: Number(r.updatedAt),
  };
  if ((r.dailyCap !== null && rule.dailyCap === null) || (r.weeklyCap !== null && rule.weeklyCap === null)) {
    return null;
  }
  return validateOfframpRule(rule).length === 0 ? rule : null;
}

function serializeState(state: OfframpRuleState): unknown {
  return {
    ...state,
    accrualBaseline: state.accrualBaseline.toString(),
    executions: state.executions.map((execution) => ({
      ...execution,
      amount: execution.amount.toString(),
    })),
    pending: state.pending
      ? {
          ...state.pending,
          amount: state.pending.amount.toString(),
          totalAccruedAtPrepare: state.pending.totalAccruedAtPrepare.toString(),
        }
      : null,
  };
}

function deserializeState(raw: unknown): OfframpRuleState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const s = raw as Record<string, unknown>;
  const baseline = parseBigint(s.accrualBaseline);
  if (baseline === null || typeof s.ruleId !== "string") return null;
  const executions: CompletedExecution[] = [];
  if (Array.isArray(s.executions)) {
    for (const item of s.executions) {
      const e = item as Record<string, unknown>;
      const amount = parseBigint(e.amount);
      if (amount === null) return null;
      executions.push({
        at: Number(e.at),
        amount,
        idempotencyKey: String(e.idempotencyKey ?? ""),
      });
    }
  }
  let pending: PendingExecution | null = null;
  if (s.pending && typeof s.pending === "object") {
    const p = s.pending as Record<string, unknown>;
    const amount = parseBigint(p.amount);
    const totalAccruedAtPrepare = parseBigint(p.totalAccruedAtPrepare);
    if (amount === null || totalAccruedAtPrepare === null) return null;
    pending = {
      idempotencyKey: String(p.idempotencyKey ?? ""),
      amount,
      preparedAt: Number(p.preparedAt),
      scheduleSlot: p.scheduleSlot === null ? null : Number(p.scheduleSlot),
      totalAccruedAtPrepare,
      anchorTxId: typeof p.anchorTxId === "string" ? p.anchorTxId : undefined,
      interactiveUrl: typeof p.interactiveUrl === "string" ? p.interactiveUrl : undefined,
    };
  }
  const suspendedRaw = s.suspended as Record<string, unknown> | null | undefined;
  return {
    ruleId: s.ruleId,
    thresholdArmed: s.thresholdArmed !== false,
    lastScheduleSlot: s.lastScheduleSlot === null ? null : Number(s.lastScheduleSlot),
    accrualBaseline: baseline,
    lastExecutionAt: s.lastExecutionAt === null ? null : Number(s.lastExecutionAt),
    nextRetryAt: s.nextRetryAt === null ? null : Number(s.nextRetryAt),
    executions,
    pending,
    suspended: suspendedRaw
      ? { reason: suspendedRaw.reason as SuspensionReason, at: Number(suspendedRaw.at) }
      : null,
    evaluationCount: Number(s.evaluationCount) || 0,
  };
}

/**
 * Loads the store for one network+address. Corrupt or invalid persisted
 * data fails closed to an empty store (kill switch off, no rules) rather
 * than resurrecting a half-parsed rule that could fire.
 */
export function loadOfframpStore(
  networkLabel: string,
  address: string,
  storage: OfframpKeyValueStorage | null = defaultStorage()
): OfframpStore {
  if (!storage) return { ...EMPTY_OFFRAMP_STORE, states: {}, auditLog: [] };
  try {
    const raw = storage.getItem(offrampStorageKey(networkLabel, address));
    if (!raw) return { ...EMPTY_OFFRAMP_STORE, states: {}, auditLog: [] };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.version !== 1 || !Array.isArray(parsed.rules)) {
      return { ...EMPTY_OFFRAMP_STORE, states: {}, auditLog: [] };
    }
    const rules: OfframpRule[] = [];
    for (const item of parsed.rules) {
      const rule = deserializeRule(item);
      if (!rule || rule.ownerAddress !== address) {
        return { ...EMPTY_OFFRAMP_STORE, states: {}, auditLog: [] };
      }
      rules.push(rule);
    }
    const states: Record<string, OfframpRuleState> = {};
    const rawStates = (parsed.states ?? {}) as Record<string, unknown>;
    for (const rule of rules) {
      if (rawStates[rule.id] !== undefined) {
        const state = deserializeState(rawStates[rule.id]);
        if (!state) return { ...EMPTY_OFFRAMP_STORE, states: {}, auditLog: [] };
        states[rule.id] = state;
      }
    }
    const auditLog = Array.isArray(parsed.auditLog)
      ? (parsed.auditLog as OfframpAuditEntry[]).filter(
          (entry) => typeof entry?.id === "string" && typeof entry?.ruleId === "string"
        )
      : [];
    return {
      version: 1,
      killSwitch: parsed.killSwitch === true,
      rules,
      states,
      auditLog,
    };
  } catch {
    return { ...EMPTY_OFFRAMP_STORE, states: {}, auditLog: [] };
  }
}

/** Persists the store; quota/private-mode failures are non-fatal. */
export function saveOfframpStore(
  networkLabel: string,
  address: string,
  store: OfframpStore,
  storage: OfframpKeyValueStorage | null = defaultStorage()
): void {
  if (!storage) return;
  try {
    const states: Record<string, unknown> = {};
    for (const [ruleId, state] of Object.entries(store.states)) {
      states[ruleId] = serializeState(state);
    }
    storage.setItem(
      offrampStorageKey(networkLabel, address),
      JSON.stringify({
        version: 1,
        killSwitch: store.killSwitch,
        rules: store.rules.map(serializeRule),
        states,
        auditLog: store.auditLog.slice(-OFFRAMP_AUDIT_LOG_CAP),
      })
    );
  } catch {
    // In-memory state keeps working for this session.
  }
}

/** Appends audit entries, pruning oldest beyond the cap. Pure. */
export function appendOfframpAudit(
  store: OfframpStore,
  entries: readonly OfframpAuditEntry[],
  cap: number = OFFRAMP_AUDIT_LOG_CAP
): OfframpStore {
  return { ...store, auditLog: [...store.auditLog, ...entries].slice(-cap) };
}

// --- UI copy ------------------------------------------------------------
//
// Copy lives here rather than in JSX because the i18n extraction gate
// forbids new hardcoded JSX strings and the message catalogs are outside
// this change's file scope; extracting these strings into catalog keys
// is a follow-up, mirroring `GALLERY_COPY` in `template-gallery.ts`.
// Amounts/dates arrive pre-formatted from the panel, which makes no
// decimal-place assumption about the asset (smallest units throughout).

export const OFFRAMP_RULES_COPY = {
  title: "Auto-off-ramp rules",
  introBeforePrepare: "Opt-in rules watch your accrued balance and ",
  introPrepare: "prepare",
  introAfterPrepare:
    " an off-ramp through your chosen anchor when a trigger fires. They never complete one on their own: the anchor's hosted KYC and bank-detail confirmation, and signing the Stellar payment to the anchor, always need your action. StreamPay never holds your fiat, KYC data, bank details, or custody of funds, and no rule runs without authority you explicitly granted.",
  storageNote:
    "Rules are stored only in this browser, scoped to this network and wallet, and only evaluate while the app is open. A trigger crossed while you are away fires once — coalesced, within your caps — when you return.",
  walletDisconnected:
    "Wallet disconnected: all auto-off-ramp rules are suspended until you reconnect and explicitly resume them.",
  killSwitchLabel:
    "Global kill switch — pause all auto-off-ramp rules immediately",
  killSwitchOn: "Kill switch is on: no rule will prepare an off-ramp.",
  noRules:
    "No auto-off-ramp rules yet. Rules are opt-in per stream or per account; nothing is prepared until you create and enable one.",
  ruleHeading: (
    assetCode: string,
    anchorHomeDomain: string,
    scope: string
  ): string => `${assetCode} off-ramp via ${anchorHomeDomain}${scope}`,
  streamScope: (streamId: string): string => ` (stream ${streamId})`,
  accountScope: " (whole account)",
  thresholdTrigger: (threshold: string): string =>
    `when available balance crosses ${threshold} smallest units (once per crossing)`,
  scheduleEveryDays: (days: number): string =>
    `every ${days} day${days === 1 ? "" : "s"}`,
  scheduleEverySeconds: (intervalSeconds: number): string =>
    `every ${intervalSeconds} seconds`,
  scheduleTrigger: (period: string): string =>
    `${period} on a fixed UTC schedule (missed periods coalesce into one execution)`,
  percentTrigger: (percent: string): string =>
    `sweep ${percent}% of new accrual since the last execution`,
  firesCorridor: (
    trigger: string,
    sellAsset: string,
    buyAsset: string,
    countryCode: string | undefined
  ): string =>
    `Fires ${trigger}. Corridor ${sellAsset} → ${buyAsset}${countryCode ? ` (${countryCode})` : ""}.`,
  capNone: "none",
  limits: (
    minPerExecution: string,
    maxPerExecution: string,
    cooldownSeconds: number,
    dailyCap: string,
    weeklyCap: string,
    maxFeeSharePercent: string,
    expiresAtIso: string | null
  ): string =>
    `Per execution ${minPerExecution}–${maxPerExecution} smallest units · cooldown ${cooldownSeconds}s · daily cap ${dailyCap} · weekly cap ${weeklyCap} · skip if fixed fees exceed ${maxFeeSharePercent}% of the amount${expiresAtIso !== null ? ` · expires ${expiresAtIso}` : ""}`,
  authorityRecorded: (kind: string, expiresAtIso: string | null): string =>
    `Authority recorded (${kind}${expiresAtIso !== null ? `, expires ${expiresAtIso}` : ""}). Amounts beyond it are never prepared.`,
  noAuthority:
    "No authority recorded: this rule cannot prepare an execution until you grant authority.",
  suspended: (reason: string, sinceIso: string): string =>
    `Suspended: ${reason} since ${sinceIso}. Rules do not resume on their own.`,
  pending: (amount: string, waitingOnAnchorStep: boolean): string =>
    `Execution of ${amount} smallest units is prepared and waiting${waitingOnAnchorStep ? " on the anchor's hosted KYC/bank step" : ""}. No duplicate will be queued.`,
  enableRule: "Enable this rule",
  previewButton: "Preview over recent accrual",
  resumeButton: "Resume rule",
  previewHeading: "Preview: what this rule would have done",
  previewNote:
    "Replay over recent accrual history. Simulated executions are assumed to complete immediately; nothing was signed or sent.",
  previewEmpty: "No executions would have been prepared in this window.",
  whenUtc: "When (UTC)",
  amountSmallestUnits: "Amount (smallest units)",
  previewTotal: (totalAmount: string, executionCount: number): string =>
    `Total ${totalAmount} smallest units across ${executionCount} execution${executionCount === 1 ? "" : "s"}.`,
  auditHeading: "Audit log",
  auditNote:
    "Every evaluation, execution, skip and prompt is recorded locally with its reason. The log contains no KYC, bank or credential data.",
  auditEmpty: "No evaluations recorded yet.",
  auditRule: "Rule",
  auditOutcome: "Outcome",
  auditReason: "Reason",
  amountMissing: "—",
} as const;
