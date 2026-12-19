/**
 * Subscription templates (#791): fixed-period recurring-billing presets with
 * renewal + dunning, layered on the governance stream templates (#566,
 * `contracts/streaming-payments/src/templates.rs`) and the recurring re-fill
 * (`top_up`) path (#198).
 *
 * A preset is a `StreamTemplate` shape (token supplied at instantiation,
 * `duration = periodSeconds`, `min_deposit = minAmount`,
 * `max_deposit = maxAmount`) plus subscription-only terms that never need
 * on-chain state: a grace period and a renewal mode. Subscriber state is
 * derived deterministically off-chain from ledger time + on-chain stream
 * state, so no contract change is required (see
 * `docs/SUBSCRIPTION_TEMPLATES.md` for the rationale).
 *
 * Custody / authorization invariants:
 *  - There is no off-chain custodian and nothing here pulls funds.
 *  - Renewal is only ever a payload for a sender-signed transaction
 *    (`top_up` / `create_stream`), a sender-signed `schedule_stream` setup
 *    that escrows future periods up front, or execution of such a
 *    pre-authorized scheduled intent (which moves no new sender funds).
 *  - {@link buildRenewalPayload} throws without an explicit authorization
 *    object, and a lapsed subscription additionally requires an explicit
 *    re-authorization by sender signature. It can never silently reactivate.
 *
 * State table (anchor = start of period 0; period k is the half-open window
 * `[anchor + k*period, anchor + (k+1)*period)`; the on-chain `deposit` is
 * total funded = initial deposit + all top-ups, so
 * `periodsFunded = floor(deposit / periodAmount)` and the first unpaid
 * period is `periodsFunded`, due at `anchor + periodsFunded*period`):
 *
 *  | Condition (evaluated in order)                    | State     |
 *  |---------------------------------------------------|-----------|
 *  | stream status is `Cancelled`                      | cancelled |
 *  | ledgerTime < renewalDueAt                         | active    |
 *  | renewalDueAt <= ledgerTime < dueAt + grace        | grace     |
 *  | ledgerTime >= renewalDueAt + grace                | lapsed    |
 *
 * Consequences of the table:
 *  - Boundaries are exact: at `renewalDueAt` an unpaid subscription enters
 *    grace; at `dueAt + grace` it lapses. `graceSeconds = 0` lapses at due.
 *  - A partial top-up during grace does not move `renewalDueAt` or the grace
 *    deadline; the state stays `grace` until the unpaid period is fully
 *    funded (`deposit >= (periodsFunded+1) * periodAmount` after funding).
 *  - Prepaying several periods pushes `renewalDueAt` out by whole periods.
 *  - `withdrawn` never changes the state: the recipient claiming accrued
 *    funds is not a missed payment. `Depleted` (fully withdrawn) also does
 *    not cancel the subscription, but `top_up` rejects non-`Active` streams
 *    on-chain, so renewal then takes the create-a-new-stream rail.
 *  - `cancelled` is terminal at any ledger time, whatever the funding.
 *  - Before the anchor the subscription is `active` with `started: false`.
 *
 * Clock skew: state is a function of *ledger* time only. A client clock may
 * be supplied for diagnostics; it is reported as `clientSkewSeconds` and
 * warned about beyond `MAX_SKEW_SECONDS` (see `clock-skew.ts`), but it never
 * changes the derived state.
 *
 * Money is `bigint` base units throughout; times are `bigint` Unix seconds.
 */

import { MAX_SKEW_SECONDS } from "./clock-skew.ts";
import type { StreamEvent, StreamEventType } from "./notifications/types.ts";

/**
 * Shortest billable period. Stellar ledgers close roughly every 5s with
 * variance, and the clock-skew domain is +/-10s (`MAX_SKEW_SECONDS`); a
 * period anywhere near that scale would make period/grace boundaries
 * unobservable. One hour keeps boundaries >> ledger-close variance.
 * Enforced by {@link validateSubscriptionPreset}; the pure derivation below
 * accepts any positive period so fixtures can probe the math directly.
 */
export const MIN_SUBSCRIPTION_PERIOD_SECONDS = 3_600n;

const SECONDS_PER_DAY = 86_400n;

/** Copy the UI must use so renewal never reads as an automatic debit. */
export const RENEWAL_SIGNATURE_COPY =
  "Renewal requires sender signature. Funds are never debited automatically.";

export type RenewalMode = "manual" | "auto_top_up_intent";
export type SubscriptionState = "active" | "grace" | "lapsed" | "cancelled";
export type OnChainStreamStatus = "Active" | "Cancelled" | "Depleted";

// --- UI copy for SubscriptionDunningPanel (i18n extraction follow-up) ---

const SUBSCRIPTION_STATE_LABEL: Record<SubscriptionState, string> = {
  active: "Active",
  grace: "Grace period",
  lapsed: "Lapsed",
  cancelled: "Cancelled",
};

const SUBSCRIPTION_STATE_CONSEQUENCE: Record<SubscriptionState, string> = {
  active: "The current period is funded. No action is needed until the next renewal is due.",
  grace:
    "The renewal is unpaid. Service continues during the grace period; if the period is not fully funded before the grace deadline, the subscription lapses. Partial payments do not extend the deadline.",
  lapsed:
    "The grace period has ended and the subscription has lapsed. Accrued funds already in the stream remain withdrawable by the recipient, but no new period is funded. Reactivating requires a new explicit sender authorization.",
  cancelled:
    "This subscription was cancelled and is terminal. It cannot be renewed or reactivated; a new subscription must be started instead.",
};

/**
 * All user-facing copy for `SubscriptionDunningPanel`, kept here so the
 * panel renders only `{COPY...}` expressions (same pattern as
 * `GALLERY_COPY` in `template-gallery.ts`). Interpolated values (ISO
 * timestamps, amounts, period indices) are formatted by the caller;
 * {@link SUBSCRIPTION_DUNNING_COPY.countdown} formats whole seconds.
 */
export const SUBSCRIPTION_DUNNING_COPY = {
  defaultTitle: "Subscription",
  defaultAmountUnit: "base units",
  renewalSignature: RENEWAL_SIGNATURE_COPY,
  stateLabel: SUBSCRIPTION_STATE_LABEL,
  stateConsequence: SUBSCRIPTION_STATE_CONSEQUENCE,
  ariaLabel: (presetLabel?: string): string =>
    presetLabel ? `Subscription status: ${presetLabel}` : "Subscription status",
  status: (state: SubscriptionState, notYetStarted: boolean): string =>
    `Status: ${SUBSCRIPTION_STATE_LABEL[state]}${notYetStarted ? " (not yet started)" : ""}`,
  recipientVisibleStatus: (state: SubscriptionState, periodIndex: bigint): string =>
    `Recipient-visible status: ${SUBSCRIPTION_STATE_LABEL[state]} — period ${periodIndex}`,
  /** Human countdown from whole seconds, e.g. "6d 23h", "2h 5m", "45s". */
  countdown: (totalSeconds: bigint): string => {
    if (totalSeconds <= 0n) return "0s";
    const days = totalSeconds / 86_400n;
    const hours = (totalSeconds % 86_400n) / 3_600n;
    const minutes = (totalSeconds % 3_600n) / 60n;
    const seconds = totalSeconds % 60n;
    if (days > 0n) return `${days}d ${hours}h`;
    if (hours > 0n) return `${hours}h ${minutes}m`;
    if (minutes > 0n) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  },
  nextRenewal: (input: {
    dueAtIso: string;
    countdown: string;
    amountDue: bigint;
    amountUnit: string;
    periodIndex: bigint;
  }): string =>
    `Next renewal due ${input.dueAtIso} (in ${input.countdown}): ` +
    `${input.amountDue} ${input.amountUnit} for period ${input.periodIndex}.`,
  graceCountdown: (input: {
    countdown: string;
    graceEndsAtIso: string;
    amountDue: bigint;
    amountUnit: string;
    periodIndex: bigint;
    partialCredit: bigint;
  }): string =>
    `Grace period ends in ${input.countdown} (${input.graceEndsAtIso}). ` +
    `${input.amountDue} ${input.amountUnit} still due for period ${input.periodIndex}` +
    (input.partialCredit > 0n
      ? ` (${input.partialCredit} ${input.amountUnit} already paid toward it; partial payments do not extend the deadline)`
      : "") +
    ".",
  lapsedDetail: (input: {
    countdown: string;
    graceEndsAtIso: string;
    amountDue: bigint;
    amountUnit: string;
    periodIndex: bigint;
  }): string =>
    `Lapsed ${input.countdown} ago (grace ended ${input.graceEndsAtIso}). ` +
    `${input.amountDue} ${input.amountUnit} was due for period ${input.periodIndex}.`,
  autoTopUpIntent:
    "This preset renews through a scheduled intent the sender pre-authorized and escrowed at setup; executing it pulls no new funds from the sender.",
  renewButton: (state: SubscriptionState): string =>
    state === "lapsed"
      ? "Reactivate — sender signature required"
      : "Renew — sender signature required",
} as const;

export interface SubscriptionTemplatePreset {
  /** Governance template id (`StreamTemplate.id`); must match the approved template. */
  id: number;
  /** Governance template version (`StreamTemplate.version`), pinned in lineage. */
  version: number;
  label: string;
  /** Fixed billing period; maps to `StreamTemplate.duration`. */
  periodSeconds: bigint;
  /** Per-period amount band; maps to `min_deposit` / `max_deposit`. */
  minAmount: bigint;
  maxAmount: bigint;
  /** Dunning window after a renewal due date before the subscription lapses. */
  graceSeconds: bigint;
  /**
   * `manual`: each renewal is a sender-signed `top_up`/`create_stream`.
   * `auto_top_up_intent`: renewals are pre-authorized via a scheduled intent
   * (`docs/SCHEDULED_INTENTS.md`) whose periods are escrowed by the sender at
   * setup; execution pulls no new funds. Neither mode debits automatically.
   */
  renewalMode: RenewalMode;
  cancelable: boolean;
  useOracle: boolean;
}

export interface SubscriptionLineage {
  templateId: number;
  templateVersion: number;
  /** 0-based billing period this payload funds. */
  periodIndex: number;
}

/** On-chain stream fields the derivation reads (mirrors the `Stream` record). */
export interface SubscriptionStreamState {
  streamId?: string;
  sender: string;
  recipient: string;
  token: string;
  /** Total funded: initial deposit + all top-ups (contract semantics). */
  deposit: bigint;
  withdrawn: bigint;
  startTime: bigint;
  endTime: bigint;
  status: OnChainStreamStatus;
  /** Sum of `StreamToppedUp` amounts; audit input, already inside `deposit`. */
  toppedUpTotal: bigint;
}

export interface SubscriptionInstance {
  /** Chosen per-period amount, within the preset band. */
  periodAmount: bigint;
  /**
   * Start of period 0. Defaults to `stream.startTime`; pass explicitly when
   * renewal created a replacement stream (e.g. after `Depleted`) so period
   * indices keep counting from the original anchor.
   */
  anchorStartTime?: bigint;
  stream: SubscriptionStreamState;
}

export interface SubscriptionDerivation {
  state: SubscriptionState;
  ledgerTime: bigint;
  started: boolean;
  /** Period containing `ledgerTime` (0 before the anchor). */
  currentPeriodIndex: bigint;
  /** First period not fully funded; the period a renewal would fund. */
  unpaidPeriodIndex: bigint;
  periodsFunded: bigint;
  /** Amount already credited toward the unpaid period (partial top-ups). */
  partialCredit: bigint;
  /** Shortfall to fully fund the unpaid period; 0 when cancelled. */
  amountDue: bigint;
  /** When the unpaid period's funding is/was due. */
  renewalDueAt: bigint;
  graceEndsAt: bigint;
  /** Seconds until `renewalDueAt`, clamped at 0. */
  secondsUntilRenewalDue: bigint;
  /** Seconds of grace left; 0 unless state is `grace`. */
  graceSecondsRemaining: bigint;
  /** Seconds past the grace deadline; 0 unless state is `lapsed`. */
  overdueSeconds: bigint;
  /** `top_up` only accepts `Active` streams on-chain. */
  canTopUp: boolean;
  clientSkewSeconds: bigint | null;
  warnings: string[];
}

export type SubscriptionErrorCode =
  | "INVALID_PRESET"
  | "INVALID_INSTANCE"
  | "AMOUNT_OUT_OF_BAND"
  | "AUTHORIZATION_REQUIRED"
  | "LAPSED_REAUTHORIZATION_REQUIRED"
  | "SUBSCRIPTION_CANCELLED"
  | "SENDER_MISMATCH";

export class SubscriptionTemplateError extends Error {
  readonly code: SubscriptionErrorCode;
  constructor(code: SubscriptionErrorCode, message: string) {
    super(message);
    this.name = "SubscriptionTemplateError";
    this.code = code;
  }
}

// ------------------------------------------------------------- validation --

export interface PresetValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export function validateSubscriptionPreset(
  preset: SubscriptionTemplatePreset
): PresetValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!Number.isInteger(preset.id) || preset.id <= 0)
    errors.push("Preset id must be a positive integer (the approved template id).");
  if (!Number.isInteger(preset.version) || preset.version <= 0)
    errors.push("Preset version must be a positive integer.");
  if (preset.periodSeconds <= 0n) errors.push("Period must be > 0 seconds.");
  else if (preset.periodSeconds < MIN_SUBSCRIPTION_PERIOD_SECONDS)
    errors.push(
      `Period ${preset.periodSeconds}s is below the minimum ${MIN_SUBSCRIPTION_PERIOD_SECONDS}s: ` +
        "a period comparable to ledger-close variance (~5s) and clock skew " +
        `(+/-${MAX_SKEW_SECONDS}s) would make period/grace boundaries unobservable.`
    );
  if (preset.minAmount <= 0n || preset.maxAmount < preset.minAmount)
    errors.push("Amount band must satisfy 0 < minAmount <= maxAmount.");
  if (
    preset.periodSeconds > 0n &&
    preset.minAmount > 0n &&
    preset.minAmount / preset.periodSeconds === 0n
  )
    errors.push(
      "minAmount over one period floors to a zero accrual rate; the stream would never accrue."
    );
  if (preset.graceSeconds < 0n) errors.push("Grace period cannot be negative.");
  if (preset.periodSeconds > 0n && preset.graceSeconds > preset.periodSeconds)
    errors.push(
      "Grace period cannot exceed the billing period; the next period would come due before this one lapses."
    );
  if (preset.graceSeconds === 0n)
    warnings.push("Grace period is zero: an unpaid subscription lapses at the due date.");
  if (preset.renewalMode !== "manual" && preset.renewalMode !== "auto_top_up_intent")
    errors.push(`Unknown renewal mode "${String(preset.renewalMode)}".`);
  return { valid: errors.length === 0, errors, warnings };
}

function assertPresetStructural(preset: SubscriptionTemplatePreset): void {
  // Derivation/builders check structural sanity only; the minimum-period
  // policy lives in validateSubscriptionPreset so the math stays testable.
  const bad = (why: string) => {
    throw new SubscriptionTemplateError("INVALID_PRESET", `Invalid subscription preset: ${why}.`);
  };
  if (!Number.isInteger(preset.id) || preset.id <= 0) bad("id must be a positive integer");
  if (!Number.isInteger(preset.version) || preset.version <= 0)
    bad("version must be a positive integer");
  if (preset.periodSeconds <= 0n) bad("period must be > 0");
  if (preset.minAmount <= 0n || preset.maxAmount < preset.minAmount)
    bad("amount band must satisfy 0 < minAmount <= maxAmount");
  if (preset.graceSeconds < 0n || preset.graceSeconds > preset.periodSeconds)
    bad("grace must satisfy 0 <= graceSeconds <= periodSeconds");
}

function assertInstance(
  preset: SubscriptionTemplatePreset,
  instance: SubscriptionInstance
): void {
  const bad = (why: string) => {
    throw new SubscriptionTemplateError("INVALID_INSTANCE", `Invalid subscription instance: ${why}.`);
  };
  if (instance.periodAmount < preset.minAmount || instance.periodAmount > preset.maxAmount)
    throw new SubscriptionTemplateError(
      "AMOUNT_OUT_OF_BAND",
      `Period amount ${instance.periodAmount} is outside the preset band ` +
        `${preset.minAmount}..=${preset.maxAmount} (inclusive).`
    );
  const s = instance.stream;
  if (s.deposit < 0n) bad("deposit cannot be negative");
  if (s.withdrawn < 0n || s.withdrawn > s.deposit) bad("withdrawn must be within 0..=deposit");
  if (s.toppedUpTotal < 0n || s.toppedUpTotal > s.deposit)
    bad("toppedUpTotal is part of deposit and must be within 0..=deposit");
  if (s.endTime <= s.startTime) bad("stream endTime must be after startTime");
  if (s.status !== "Active" && s.status !== "Cancelled" && s.status !== "Depleted")
    bad(`unknown stream status "${String(s.status)}"`);
}

/** The on-chain `StreamTemplate` shape this preset instantiates (#566). */
export function toStreamTemplateShape(preset: SubscriptionTemplatePreset, token: string) {
  assertPresetStructural(preset);
  return {
    id: preset.id,
    version: preset.version,
    token,
    duration: preset.periodSeconds,
    cancelable: preset.cancelable,
    useOracle: preset.useOracle,
    minDeposit: preset.minAmount,
    maxDeposit: preset.maxAmount,
  };
}

/**
 * Example presets. Ids are illustrative: a real preset's id/version must be
 * the governance-approved template it instantiates. Amounts are base units
 * (10_000_000 = 1 token at 7 decimals, the contract's minimum deposit).
 */
export const EXAMPLE_SUBSCRIPTION_PRESETS: readonly SubscriptionTemplatePreset[] = [
  {
    id: 1, version: 1, label: "Weekly subscription (manual renewal)",
    periodSeconds: 7n * SECONDS_PER_DAY, minAmount: 10_000_000n,
    maxAmount: 10_000_000_000n, graceSeconds: 3n * SECONDS_PER_DAY,
    renewalMode: "manual", cancelable: true, useOracle: false,
  },
  {
    id: 2, version: 1, label: "Monthly subscription (manual renewal)",
    periodSeconds: 30n * SECONDS_PER_DAY, minAmount: 10_000_000n,
    maxAmount: 10_000_000_000n, graceSeconds: 7n * SECONDS_PER_DAY,
    renewalMode: "manual", cancelable: true, useOracle: false,
  },
  {
    id: 3, version: 1, label: "Monthly subscription (pre-authorized scheduled intent)",
    periodSeconds: 30n * SECONDS_PER_DAY, minAmount: 10_000_000n,
    maxAmount: 10_000_000_000n, graceSeconds: 7n * SECONDS_PER_DAY,
    renewalMode: "auto_top_up_intent", cancelable: true, useOracle: false,
  },
];

// ------------------------------------------------------------ derivation --

/**
 * Derive subscriber state from ledger time + on-chain stream state.
 * Pure and deterministic; see the state table in the module header.
 * `clientTime` is diagnostic only and never affects the state.
 */
export function deriveSubscriptionState(
  preset: SubscriptionTemplatePreset,
  instance: SubscriptionInstance,
  ledgerTime: bigint,
  options: { clientTime?: bigint } = {}
): SubscriptionDerivation {
  assertPresetStructural(preset);
  assertInstance(preset, instance);
  const { stream } = instance;
  const anchor = instance.anchorStartTime ?? stream.startTime;
  const period = preset.periodSeconds;

  const periodsFunded = stream.deposit / instance.periodAmount;
  const partialCredit = stream.deposit - periodsFunded * instance.periodAmount;
  const renewalDueAt = anchor + periodsFunded * period;
  const graceEndsAt = renewalDueAt + preset.graceSeconds;
  const started = ledgerTime >= anchor;
  const currentPeriodIndex = started ? (ledgerTime - anchor) / period : 0n;

  let state: SubscriptionState;
  if (stream.status === "Cancelled") state = "cancelled";
  else if (ledgerTime < renewalDueAt) state = "active";
  else if (ledgerTime < graceEndsAt) state = "grace";
  else state = "lapsed";

  const warnings: string[] = [];
  if (stream.endTime - stream.startTime !== period)
    warnings.push(
      "Stream window length differs from the preset period; period indices count from the anchor, not the stream window."
    );
  let clientSkewSeconds: bigint | null = null;
  if (options.clientTime !== undefined) {
    clientSkewSeconds = options.clientTime - ledgerTime;
    const abs = clientSkewSeconds < 0n ? -clientSkewSeconds : clientSkewSeconds;
    if (abs > MAX_SKEW_SECONDS)
      warnings.push(
        `Client clock differs from ledger time by ${clientSkewSeconds}s (tolerance +/-${MAX_SKEW_SECONDS}s); state uses ledger time.`
      );
  }

  return {
    state,
    ledgerTime,
    started,
    currentPeriodIndex,
    unpaidPeriodIndex: periodsFunded,
    periodsFunded,
    partialCredit,
    amountDue: state === "cancelled" ? 0n : instance.periodAmount - partialCredit,
    renewalDueAt,
    graceEndsAt,
    secondsUntilRenewalDue: renewalDueAt > ledgerTime ? renewalDueAt - ledgerTime : 0n,
    graceSecondsRemaining: state === "grace" ? graceEndsAt - ledgerTime : 0n,
    overdueSeconds: state === "lapsed" ? ledgerTime - graceEndsAt : 0n,
    canTopUp: stream.status === "Active",
    clientSkewSeconds,
    warnings,
  };
}

// ---------------------------------------------------------- instantiation --

/** `StreamForm` args shape (`StreamArgs` in `lib/stellar.ts`). */
export interface StreamFormPrefill {
  token: string;
  recipient: string;
  /** Smallest token units, as a string. */
  deposit: string;
  /** Stream length in days (decimal string); exact for this preset. */
  days: string;
  cancelable: boolean;
}

/** `BatchStreamForm` row shape (`BatchStreamEntry` in `lib/batch.ts`). */
export interface BatchEntryPrefill {
  recipient: string;
  deposit: string;
  /** Duration in seconds, as a string. */
  duration: string;
}

/** `schedule_stream` args (`docs/SCHEDULED_INTENTS.md` section 6). */
export interface ScheduledIntentArgs {
  sender: string;
  recipient: string;
  token: string;
  depositAmount: bigint;
  startTime: bigint;
  endTime: bigint;
  cancelable: boolean;
  interval: bigint;
  occurrences: number;
  feeBudget: bigint;
  executeAfter: bigint;
  expiresAt: bigint;
}

export interface SubscriptionInstantiation {
  lineage: SubscriptionLineage;
  renewalMode: RenewalMode;
  window: { startTime: bigint; endTime: bigint };
  /** Null when the period has no exact decimal-days form; use `batchEntry`. */
  streamFormArgs: StreamFormPrefill | null;
  batchEntry: BatchEntryPrefill;
  /** `BatchStreamForm.onCreate(token, entries, cancelable)` arguments. */
  batchArgs: { token: string; entries: BatchEntryPrefill[]; cancelable: boolean };
  /** Present for `auto_top_up_intent` presets; sender-signed setup, escrowed. */
  scheduledIntentArgs: ScheduledIntentArgs | null;
  warnings: string[];
}

/**
 * Exact decimal-days string for a period, or null when `period / 86400`
 * has no finite decimal expansion within the form's 18-place limit
 * (`durationSecondsFromDays` would otherwise round the window up).
 */
export function exactDaysString(periodSeconds: bigint): string | null {
  let num = periodSeconds;
  let den = SECONDS_PER_DAY;
  let a = num, b = den;
  while (b !== 0n) [a, b] = [b, a % b];
  num /= a; den /= a;
  let rest = den;
  while (rest % 2n === 0n) rest /= 2n;
  while (rest % 5n === 0n) rest /= 5n;
  if (rest !== 1n) return null;
  // Scale to a power of ten.
  let places = 0;
  let scaledDen = den;
  while (scaledDen !== 1n && places <= 18) {
    if (scaledDen % 2n === 0n) scaledDen /= 2n;
    else if (scaledDen % 5n === 0n) scaledDen /= 5n;
    else return null;
    places += 1;
  }
  if (places > 18) return null;
  const scaled = (num * 10n ** BigInt(places)) / den;
  const digits = scaled.toString().padStart(places + 1, "0");
  if (places === 0) return digits;
  const whole = digits.slice(0, -places);
  const fraction = digits.slice(-places).replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}

function scheduledIntentArgs(input: {
  preset: SubscriptionTemplatePreset;
  sender: string;
  recipient: string;
  token: string;
  amount: bigint;
  firstStartTime: bigint;
  occurrences: number;
  feeBudget: bigint;
  executeAfter: bigint;
}): ScheduledIntentArgs {
  const { preset } = input;
  if (!Number.isInteger(input.occurrences) || input.occurrences < 1)
    throw new SubscriptionTemplateError(
      "INVALID_INSTANCE", "Scheduled intent occurrences must be a positive integer.");
  if (input.feeBudget < 0n)
    throw new SubscriptionTemplateError("INVALID_INSTANCE", "Keeper fee budget cannot be negative.");
  const lastEnd =
    input.firstStartTime + BigInt(input.occurrences) * preset.periodSeconds;
  return {
    sender: input.sender,
    recipient: input.recipient,
    token: input.token,
    depositAmount: input.amount,
    startTime: input.firstStartTime,
    endTime: input.firstStartTime + preset.periodSeconds,
    cancelable: preset.cancelable,
    interval: input.occurrences === 1 ? 0n : preset.periodSeconds,
    occurrences: input.occurrences,
    feeBudget: input.feeBudget,
    executeAfter: input.executeAfter,
    // Keepers may catch up until the last period plus its grace window ends.
    expiresAt: lastEnd + preset.graceSeconds,
  };
}

export interface InstantiationInput {
  sender: string;
  recipient: string;
  token: string;
  /** Per-period amount within the preset band. */
  amount: bigint;
  startTime: bigint;
  /** Ledger time at build, for scheduled-intent timing validation. */
  ledgerTime?: bigint;
  /** Required in spirit for `auto_top_up_intent`; defaults to 1 with a warning. */
  occurrences?: number;
  feeBudget?: bigint;
}

/**
 * Build the period-0 instantiation handoff: prefill payloads compatible
 * with `StreamForm` (`StreamArgs`) and `BatchStreamForm`
 * (`BatchStreamEntry`), plus `schedule_stream` args for auto-intent presets.
 * Nothing is submitted; the sender signs whichever rail they choose.
 */
export function buildSubscriptionInstantiation(
  preset: SubscriptionTemplatePreset,
  input: InstantiationInput
): SubscriptionInstantiation {
  assertPresetStructural(preset);
  if (input.amount < preset.minAmount || input.amount > preset.maxAmount)
    throw new SubscriptionTemplateError(
      "AMOUNT_OUT_OF_BAND",
      `Amount ${input.amount} is outside the preset band ${preset.minAmount}..=${preset.maxAmount} (inclusive).`
    );
  if (!input.sender || !input.recipient || !input.token)
    throw new SubscriptionTemplateError(
      "INVALID_INSTANCE", "Sender, recipient, and token are required.");
  const warnings: string[] = [];
  const days = exactDaysString(preset.periodSeconds);
  if (days === null)
    warnings.push(
      "Period has no exact decimal-days form, so StreamForm prefill is unavailable; use the batch entry (duration in seconds) instead of a rounded window."
    );
  const batchEntry: BatchEntryPrefill = {
    recipient: input.recipient,
    deposit: input.amount.toString(),
    duration: preset.periodSeconds.toString(),
  };

  let intent: ScheduledIntentArgs | null = null;
  if (preset.renewalMode === "auto_top_up_intent") {
    const occurrences = input.occurrences ?? 1;
    if (input.occurrences === undefined)
      warnings.push(
        "Auto-top-up intent built with a single occurrence; pass occurrences to escrow future periods."
      );
    if (input.ledgerTime !== undefined && input.startTime <= input.ledgerTime)
      throw new SubscriptionTemplateError(
        "INVALID_INSTANCE",
        "Scheduled intent startTime must be after ledger time (schedule_stream requires a future start)."
      );
    intent = scheduledIntentArgs({
      preset, sender: input.sender, recipient: input.recipient, token: input.token,
      amount: input.amount, firstStartTime: input.startTime, occurrences,
      feeBudget: input.feeBudget ?? 0n,
      executeAfter: input.ledgerTime ?? input.startTime,
    });
  }

  return {
    lineage: { templateId: preset.id, templateVersion: preset.version, periodIndex: 0 },
    renewalMode: preset.renewalMode,
    window: { startTime: input.startTime, endTime: input.startTime + preset.periodSeconds },
    streamFormArgs: days === null ? null : {
      token: input.token, recipient: input.recipient,
      deposit: input.amount.toString(), days, cancelable: preset.cancelable,
    },
    batchEntry,
    batchArgs: { token: input.token, entries: [batchEntry], cancelable: preset.cancelable },
    scheduledIntentArgs: intent,
    warnings,
  };
}

// ---------------------------------------------------------------- renewal --

/**
 * Explicit renewal authorization. There is deliberately no default and no
 * boolean shorthand: the caller must state whose signature (or which
 * pre-authorized, escrowed intent) funds this renewal.
 */
export type RenewalAuthorization =
  | {
      kind: "sender_signature";
      sender: string;
      explicitlyAuthorized: true;
      /** Required to reactivate a lapsed subscription. */
      reauthorizesLapsed?: boolean;
    }
  | {
      kind: "scheduled_intent";
      intentId: string;
      /** The intent was sender-signed and escrowed at setup time. */
      preAuthorized: true;
      reauthorizesLapsed?: boolean;
    };

export type RenewalPayload =
  | {
      kind: "top_up";
      contractFunction: "top_up";
      args: { streamId: string; amount: bigint };
      lineage: SubscriptionLineage;
      stateBefore: SubscriptionState;
      authorization: RenewalAuthorization;
      warnings: string[];
    }
  | {
      kind: "create_stream";
      contractFunction: "create_stream";
      window: { startTime: bigint; endTime: bigint };
      streamFormArgs: StreamFormPrefill | null;
      batchEntry: BatchEntryPrefill;
      lineage: SubscriptionLineage;
      stateBefore: SubscriptionState;
      authorization: RenewalAuthorization;
      warnings: string[];
    }
  | {
      kind: "schedule_stream";
      contractFunction: "schedule_stream";
      args: ScheduledIntentArgs;
      lineage: SubscriptionLineage;
      stateBefore: SubscriptionState;
      authorization: RenewalAuthorization;
      warnings: string[];
    }
  | {
      kind: "execute_scheduled";
      contractFunction: "execute_scheduled";
      /** Keeper is any address; execution spends escrow, never sender funds. */
      args: { intentId: string; keeper: null };
      lineage: SubscriptionLineage;
      stateBefore: SubscriptionState;
      authorization: RenewalAuthorization;
      warnings: string[];
    };

export interface RenewalInput {
  ledgerTime: bigint;
  authorization?: RenewalAuthorization;
  /** Defaults to the exact shortfall (`amountDue`); may prepay more. */
  amount?: bigint;
  /** For `auto_top_up_intent` setup via sender signature. */
  occurrences?: number;
  feeBudget?: bigint;
}

function lineageFor(preset: SubscriptionTemplatePreset, periodIndex: bigint): SubscriptionLineage {
  if (periodIndex > BigInt(Number.MAX_SAFE_INTEGER))
    throw new SubscriptionTemplateError("INVALID_INSTANCE", "Period index exceeds safe integer range.");
  return { templateId: preset.id, templateVersion: preset.version, periodIndex: Number(periodIndex) };
}

/**
 * Build the renewal transaction payload for the first unpaid period.
 *
 * Rails:
 *  - existing pre-authorized scheduled intent -> `execute_scheduled`
 *    (escrow-funded; no sender funds move at execution);
 *  - auto-intent preset + sender signature -> `schedule_stream` setup
 *    escrowing this and future periods;
 *  - manual + stream `Active` -> `top_up(streamId, amount)` re-fill;
 *  - manual + stream `Depleted` (or no stream id) -> `create_stream`
 *    handoff for a fresh period window, since `top_up` rejects
 *    non-`Active` streams.
 *
 * Throws without explicit authorization, on sender mismatch, for a
 * cancelled subscription, and for a lapsed subscription unless the sender
 * explicitly re-authorizes by signature (a scheduled intent cannot
 * reactivate a lapsed subscription).
 */
export function buildRenewalPayload(
  preset: SubscriptionTemplatePreset,
  instance: SubscriptionInstance,
  input: RenewalInput
): RenewalPayload {
  const derivation = deriveSubscriptionState(preset, instance, input.ledgerTime);
  const auth = input.authorization;
  if (
    !auth ||
    (auth.kind === "sender_signature" && auth.explicitlyAuthorized !== true) ||
    (auth.kind === "scheduled_intent" && auth.preAuthorized !== true) ||
    (auth.kind !== "sender_signature" && auth.kind !== "scheduled_intent")
  )
    throw new SubscriptionTemplateError(
      "AUTHORIZATION_REQUIRED",
      `Renewal requires explicit sender authorization. ${RENEWAL_SIGNATURE_COPY}`
    );
  if (derivation.state === "cancelled")
    throw new SubscriptionTemplateError(
      "SUBSCRIPTION_CANCELLED",
      "A cancelled subscription is terminal and cannot be renewed; start a new subscription instead."
    );
  if (derivation.state === "lapsed" && (auth.kind !== "sender_signature" || auth.reauthorizesLapsed !== true))
    throw new SubscriptionTemplateError(
      "LAPSED_REAUTHORIZATION_REQUIRED",
      "This subscription has lapsed. Reactivating it requires a new explicit sender authorization " +
        "(sender signature with reauthorizesLapsed); it cannot reactivate silently or via a scheduled intent."
    );
  if (auth.kind === "sender_signature" && auth.sender !== instance.stream.sender)
    throw new SubscriptionTemplateError(
      "SENDER_MISMATCH",
      "Renewal authorization sender does not match the subscription sender."
    );

  const lineage = lineageFor(preset, derivation.unpaidPeriodIndex);
  const warnings: string[] = [...derivation.warnings];

  if (auth.kind === "scheduled_intent") {
    if (!auth.intentId)
      throw new SubscriptionTemplateError("AUTHORIZATION_REQUIRED", "Scheduled intent id is required.");
    return {
      kind: "execute_scheduled", contractFunction: "execute_scheduled",
      args: { intentId: auth.intentId, keeper: null },
      lineage, stateBefore: derivation.state, authorization: auth,
      warnings: [
        ...warnings,
        "Execution spends funds the sender escrowed at schedule_stream setup; no new sender funds are pulled.",
      ],
    };
  }

  if (preset.renewalMode === "auto_top_up_intent") {
    const firstStart =
      derivation.renewalDueAt > input.ledgerTime
        ? derivation.renewalDueAt
        : input.ledgerTime + 1n;
    if (firstStart !== derivation.renewalDueAt)
      warnings.push(
        "First scheduled period starts after ledger time rather than at the original due date; the lapsed/grace gap is not back-billed."
      );
    return {
      kind: "schedule_stream", contractFunction: "schedule_stream",
      args: scheduledIntentArgs({
        preset, sender: instance.stream.sender, recipient: instance.stream.recipient,
        token: instance.stream.token, amount: instance.periodAmount,
        firstStartTime: firstStart, occurrences: input.occurrences ?? 1,
        feeBudget: input.feeBudget ?? 0n, executeAfter: input.ledgerTime,
      }),
      lineage, stateBefore: derivation.state, authorization: auth, warnings,
    };
  }

  const amount = input.amount ?? derivation.amountDue;
  if (amount < derivation.amountDue || amount > preset.maxAmount)
    throw new SubscriptionTemplateError(
      "AMOUNT_OUT_OF_BAND",
      `Renewal amount ${amount} must cover the shortfall ${derivation.amountDue} and stay within the preset band maximum ${preset.maxAmount}.`
    );

  if (instance.stream.status === "Active" && instance.stream.streamId) {
    if (input.ledgerTime >= instance.stream.endTime)
      warnings.push(
        "top_up does not extend the stream end_time: topped-up funds accrue against the original window, so after the period end the recipient may withdraw them immediately. Use a scheduled intent or a new stream for a strict next-period window."
      );
    return {
      kind: "top_up", contractFunction: "top_up",
      args: { streamId: instance.stream.streamId, amount },
      lineage, stateBefore: derivation.state, authorization: auth, warnings,
    };
  }

  // Depleted (or unknown id): top_up would revert StreamNotActive.
  const startTime =
    derivation.renewalDueAt > input.ledgerTime ? derivation.renewalDueAt : input.ledgerTime;
  if (derivation.partialCredit > 0n)
    warnings.push(
      `Partial credit ${derivation.partialCredit} already funded into the previous stream does not transfer; the new stream is funded at the full period amount.`
    );
  const days = exactDaysString(preset.periodSeconds);
  if (days === null)
    warnings.push("Period has no exact decimal-days form; use the batch entry for renewal creation.");
  return {
    kind: "create_stream", contractFunction: "create_stream",
    window: { startTime, endTime: startTime + preset.periodSeconds },
    streamFormArgs: days === null ? null : {
      token: instance.stream.token, recipient: instance.stream.recipient,
      deposit: instance.periodAmount.toString(), days, cancelable: preset.cancelable,
    },
    batchEntry: {
      recipient: instance.stream.recipient,
      deposit: instance.periodAmount.toString(),
      duration: preset.periodSeconds.toString(),
    },
    lineage, stateBefore: derivation.state, authorization: auth, warnings,
  };
}

// ------------------------------------------------------------ notifications --

export type SubscriptionNotificationKind =
  | "subscription_grace_started"
  | "subscription_lapsed"
  | "subscription_renewed"
  | "subscription_cancelled";

/**
 * Adapter onto the existing notification pipeline
 * (`frontend/lib/notifications/types.ts`): the intent carries a plain
 * `StreamEvent`, so existing subscriptions/dispatchers deliver it with no
 * new destinations and no new PII fields. Dunning warnings map to the
 * existing `liveness` warning type; the precise kind rides in
 * `payload.reason` as `subscription:<kind>:period:<n>:template:<id>v<version>`.
 */
export interface SubscriptionNotificationIntent {
  kind: SubscriptionNotificationKind;
  audience: "sender" | "recipient" | "both";
  /** Deterministic; safe to use as the dispatch idempotency key. */
  dedupeKey: string;
  event: StreamEvent;
}

const NOTIFICATION_EVENT_TYPE: Record<SubscriptionNotificationKind, StreamEventType> = {
  subscription_grace_started: "liveness",
  subscription_lapsed: "liveness",
  subscription_renewed: "topped_up",
  subscription_cancelled: "cancel",
};

/**
 * Notification intents for a state transition. Emits only on an actual
 * change into grace/lapsed/cancelled, or back to active from grace/lapsed
 * (a renewal landing). Repeated derivations of the same state emit nothing.
 */
export function subscriptionNotificationIntents(
  preset: SubscriptionTemplatePreset,
  instance: SubscriptionInstance,
  previous: SubscriptionDerivation | null,
  next: SubscriptionDerivation
): SubscriptionNotificationIntent[] {
  if (previous && previous.state === next.state) return [];
  let kind: SubscriptionNotificationKind | null = null;
  if (next.state === "grace") kind = "subscription_grace_started";
  else if (next.state === "lapsed") kind = "subscription_lapsed";
  else if (next.state === "cancelled") kind = "subscription_cancelled";
  else if (previous && (previous.state === "grace" || previous.state === "lapsed"))
    kind = "subscription_renewed";
  if (!kind) return [];

  const periodIndex = next.unpaidPeriodIndex.toString();
  const dedupeKey =
    `${kind}:${instance.stream.streamId ?? "unknown"}:` +
    `template:${preset.id}v${preset.version}:period:${periodIndex}:at:${next.ledgerTime}`;
  const { stream } = instance;
  return [
    {
      kind,
      audience: "both",
      dedupeKey,
      event: {
        id: dedupeKey,
        type: NOTIFICATION_EVENT_TYPE[kind],
        address: stream.sender,
        timestamp: Number(next.ledgerTime),
        payload: {
          streamId: stream.streamId ?? "",
          sender: stream.sender,
          recipient: stream.recipient,
          token: stream.token,
          deposit: stream.deposit.toString(),
          withdrawn: stream.withdrawn.toString(),
          amount: next.amountDue.toString(),
          reason:
            `subscription:${kind}:period:${periodIndex}:` +
            `template:${preset.id}v${preset.version}`,
        },
      },
    },
  ];
}
