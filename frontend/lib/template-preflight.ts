/**
 * Template validation + dry-run simulator with policy preflight (#793).
 *
 * Pure/offchain and labelled indicative: this mirrors the onchain rules so
 * a proposed template (or instantiation) can be checked against current
 * policy floors/ceilings and the asset allowlist *before* governance
 * approval or signing. It never replaces the contract's own checks.
 *
 * Mirrored rules, with their contract sources (drift risk: if the contract
 * changes a bound, this file and the shared fixture matrix in
 * `lib/__fixtures__/template-preflight.json` must change with it — the
 * fixture test fails on any rule whose verdict/bound drifts):
 *
 * - `templates.rs::approve_template`: duration in `1..=MAX_DURATION_SECONDS`,
 *   `0 < min_deposit <= max_deposit`, `min_deposit / duration > 0`
 *   (floor division), then `policy::validate_stream_args` on the minimum
 *   deposit.
 * - `policy.rs::validate_stream_args`: policy min-deposit / min-duration /
 *   max-duration / min-rate / max-rate, where `rate = deposit / duration`
 *   (floor) and a zero bound disables that check. Token-specific policy
 *   takes precedence over the global default — that resolution happens
 *   onchain in `get_stream_policy(token)`; the caller passes the already
 *   resolved policy plus its source (`resolvePolicySource` derives the
 *   source by also reading `get_stream_policy(None)`, the global default,
 *   so a global-default policy is never mislabelled token-specific).
 * - `policy.rs::check_asset_allowed`: an asset is rejected only when
 *   explicitly removed from the allowlist.
 * - Accrual uses `streamedAt` (`lib/oracle.ts`), the vector-tested mirror
 *   of the contract's `streamed_at` (floor division, clamp to deposit).
 *   Cancellation split mirrors `cancel_amounts`: recipient keeps
 *   accrued-minus-withdrawn, sender is refunded deposit-minus-accrued.
 *
 * Fail-closed: when policy inputs are unavailable (RPC unreachable), every
 * policy-dependent rule is `unverified` and the overall verdict can never
 * be `pass` — it is `unverified` ("cannot verify"), never permissive. A
 * simulation point whose accrual math overflows u128 is likewise
 * `unverified` with null amounts, never the full deposit as accrued.
 */

import { MathOverflowError, streamedAt } from "./oracle.ts";
import { MAX_DURATION_SECONDS } from "./protocol-limits.ts";
import type { StreamPolicyView } from "./stream-types.ts";

export interface TemplateProposal {
  token: string;
  durationSeconds: bigint;
  cancelable: boolean;
  useOracle?: boolean;
  minDeposit: bigint;
  maxDeposit: bigint;
  /** Deposit for a concrete instantiation, when preflighting one. */
  instantiationDeposit?: bigint;
}

export type PolicySource = "token" | "global" | "none";

export type PolicyInput =
  | {
      status: "loaded";
      /** Resolved effective policy; `null` = no policy set onchain. */
      policy: StreamPolicyView | null;
      /** Allowlist status; `null` = could not be read. */
      assetAllowed: boolean | null;
      source: PolicySource;
      fetchedAt: string;
    }
  | { status: "unavailable"; reason: string };

function policiesEqual(
  a: StreamPolicyView | null,
  b: StreamPolicyView | null
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.minDeposit === b.minDeposit &&
    a.minDuration === b.minDuration &&
    a.maxDuration === b.maxDuration &&
    a.minRate === b.minRate &&
    a.maxRate === b.maxRate
  );
}

/**
 * Which policy the effective policy came from, given both onchain reads:
 * `get_stream_policy(token)` (token-specific, falling back to the global
 * default) and `get_stream_policy(None)` (the global default alone).
 *
 * - No effective policy: neither is set (`"none"`).
 * - Effective policy with no global default, or bounds that differ from
 *   the global default: it can only be the token-specific policy
 *   (`"token"`).
 * - Effective bounds identical to the global default: reported as
 *   `"global"`. The contract exposes no view that distinguishes a
 *   token-specific policy set to exactly the global bounds from the
 *   fallback itself, and the bounds checked are identical either way.
 */
export function resolvePolicySource(
  effective: StreamPolicyView | null,
  global: StreamPolicyView | null
): PolicySource {
  if (effective === null) return "none";
  if (global === null || !policiesEqual(effective, global)) return "token";
  return "global";
}

export type RuleStatus = "pass" | "fail" | "unverified";

export interface PreflightRule {
  id: string;
  status: RuleStatus;
  /** Actual value checked, decimal string. */
  actual: string;
  /** Exact bound violated (or satisfied), decimal string. */
  bound: string;
  /** Contract error this rule mirrors, when it has one. */
  contractError?: { code: number; name: string };
  message: string;
}

export type PreflightVerdict = "pass" | "fail" | "unverified";

export interface PreflightResult {
  verdict: PreflightVerdict;
  /** True only for `pass`; `unverified` is explicitly not a pass. */
  verified: boolean;
  rules: PreflightRule[];
  rate: bigint;
}

const U128_MAX = (1n << 128n) - 1n;

function rule(
  id: string,
  status: RuleStatus,
  actual: bigint | string,
  bound: bigint | string,
  message: string,
  contractError?: { code: number; name: string }
): PreflightRule {
  const base: PreflightRule = {
    id,
    status,
    actual: String(actual),
    bound: String(bound),
    message,
  };
  if (contractError) base.contractError = contractError;
  return base;
}

const ERR = {
  templateValidation: { code: 119, name: "TemplateValidationFailed" },
  templateRate: { code: 120, name: "TemplateRateInvalid" },
  assetNotAllowed: { code: 31, name: "PolicyAssetNotAllowed" },
  depositFloor: { code: 46, name: "PolicyDepositBelowFloor" },
  durationFloor: { code: 44, name: "PolicyDurationBelowFloor" },
  durationCeiling: { code: 45, name: "PolicyDurationAboveCeiling" },
  rateFloor: { code: 42, name: "PolicyRateBelowFloor" },
  rateCeiling: { code: 43, name: "PolicyRateAboveCeiling" },
  mathOverflow: { code: 11, name: "MathOverflow" },
} as const;

/** Rule-by-rule validation of a template proposal against policy inputs. */
export function validateTemplatePreflight(
  proposal: TemplateProposal,
  input: PolicyInput
): PreflightResult {
  const rules: PreflightRule[] = [];
  const { durationSeconds: duration, minDeposit, maxDeposit } = proposal;
  const rate = duration > 0n ? minDeposit / duration : 0n;

  rules.push(
    rule(
      "duration_positive",
      duration > 0n ? "pass" : "fail",
      duration,
      "> 0",
      duration > 0n ? "Duration is positive." : "Duration must be at least 1 second.",
      ERR.templateValidation
    )
  );
  rules.push(
    rule(
      "duration_max_protocol",
      duration <= BigInt(MAX_DURATION_SECONDS) ? "pass" : "fail",
      duration,
      BigInt(MAX_DURATION_SECONDS),
      duration <= BigInt(MAX_DURATION_SECONDS)
        ? "Duration within the protocol maximum."
        : `Duration exceeds MAX_DURATION_SECONDS (${MAX_DURATION_SECONDS}).`,
      ERR.templateValidation
    )
  );
  rules.push(
    rule(
      "min_deposit_positive",
      minDeposit > 0n ? "pass" : "fail",
      minDeposit,
      "> 0",
      minDeposit > 0n ? "Minimum deposit is positive." : "Minimum deposit must be > 0.",
      ERR.templateValidation
    )
  );
  rules.push(
    rule(
      "max_deposit_covers_min",
      maxDeposit >= minDeposit ? "pass" : "fail",
      maxDeposit,
      `>= ${minDeposit}`,
      maxDeposit >= minDeposit
        ? "Maximum deposit covers the minimum."
        : "Maximum deposit is below the minimum deposit.",
      ERR.templateValidation
    )
  );
  rules.push(
    rule(
      "rate_positive",
      rate > 0n ? "pass" : "fail",
      rate,
      "> 0",
      rate > 0n
        ? "Derived rate is at least 1 smallest unit/second."
        : "Deposit/duration floors to a zero rate; the stream would never accrue.",
      ERR.templateRate
    )
  );
  if (duration > 0n) {
    const capacity = U128_MAX / duration;
    rules.push(
      rule(
        "capacity_u128",
        maxDeposit <= capacity ? "pass" : "fail",
        maxDeposit,
        `<= ${capacity}`,
        maxDeposit <= capacity
          ? "deposit * duration fits in u128."
          : "deposit * duration overflows u128 capacity.",
        ERR.mathOverflow
      )
    );
  }
  if (proposal.instantiationDeposit !== undefined) {
    const deposit = proposal.instantiationDeposit;
    const inside = deposit >= minDeposit && deposit <= maxDeposit;
    rules.push(
      rule(
        "instantiation_within_template",
        inside ? "pass" : "fail",
        deposit,
        `${minDeposit}..=${maxDeposit}`,
        inside
          ? "Instantiation deposit is within the template range."
          : "Instantiation deposit is outside the template min/max range.",
        ERR.templateValidation
      )
    );
  }

  // Policy-dependent rules: fail closed when inputs are unavailable.
  const policyRules = (
    deposit: bigint,
    depositRate: bigint,
    suffix: string
  ): PreflightRule[] => {
    if (input.status === "unavailable") {
      const unverified = (id: string, actual: bigint, error: { code: number; name: string }) =>
        rule(
          id,
          "unverified",
          actual,
          "unknown",
          `Cannot verify: policy unavailable (${input.reason}).`,
          error
        );
      return [
        unverified(`policy_min_deposit${suffix}`, deposit, ERR.depositFloor),
        unverified(`policy_min_duration${suffix}`, duration, ERR.durationFloor),
        unverified(`policy_max_duration${suffix}`, duration, ERR.durationCeiling),
        unverified(`policy_min_rate${suffix}`, depositRate, ERR.rateFloor),
        unverified(`policy_max_rate${suffix}`, depositRate, ERR.rateCeiling),
      ];
    }
    const policy = input.policy;
    if (policy === null) {
      // No policy set onchain: validate_stream_args is a no-op. Verified.
      return [
        rule(
          `policy_min_deposit${suffix}`,
          "pass",
          deposit,
          "no policy set",
          "No stream policy is set onchain; policy bounds do not bind.",
          ERR.depositFloor
        ),
      ];
    }
    const out: PreflightRule[] = [];
    const minDepositBound = BigInt(policy.minDeposit);
    out.push(
      rule(
        `policy_min_deposit${suffix}`,
        minDepositBound === 0n || deposit >= minDepositBound ? "pass" : "fail",
        deposit,
        `>= ${minDepositBound}`,
        deposit >= minDepositBound
          ? "Deposit meets the policy floor."
          : `Deposit is below the policy floor of ${minDepositBound}.`,
        ERR.depositFloor
      )
    );
    out.push(
      rule(
        `policy_min_duration${suffix}`,
        policy.minDuration === 0 || duration >= BigInt(policy.minDuration) ? "pass" : "fail",
        duration,
        `>= ${policy.minDuration}`,
        duration >= BigInt(policy.minDuration)
          ? "Duration meets the policy floor."
          : `Duration is below the policy floor of ${policy.minDuration}s.`,
        ERR.durationFloor
      )
    );
    out.push(
      rule(
        `policy_max_duration${suffix}`,
        policy.maxDuration === 0 || duration <= BigInt(policy.maxDuration) ? "pass" : "fail",
        duration,
        `<= ${policy.maxDuration}`,
        duration <= BigInt(policy.maxDuration)
          ? "Duration within the policy ceiling."
          : `Duration exceeds the policy ceiling of ${policy.maxDuration}s.`,
        ERR.durationCeiling
      )
    );
    const minRate = BigInt(policy.minRate);
    out.push(
      rule(
        `policy_min_rate${suffix}`,
        minRate === 0n || depositRate >= minRate ? "pass" : "fail",
        depositRate,
        `>= ${minRate}`,
        depositRate >= minRate
          ? "Rate meets the policy floor."
          : `Rate ${depositRate}/s is below the policy floor of ${minRate}/s.`,
        ERR.rateFloor
      )
    );
    const maxRate = BigInt(policy.maxRate);
    out.push(
      rule(
        `policy_max_rate${suffix}`,
        maxRate === 0n || depositRate <= maxRate ? "pass" : "fail",
        depositRate,
        `<= ${maxRate}`,
        depositRate <= maxRate
          ? "Rate within the policy ceiling."
          : `Rate ${depositRate}/s exceeds the policy ceiling of ${maxRate}/s.`,
        ERR.rateCeiling
      )
    );
    return out;
  };

  rules.push(...policyRules(minDeposit, rate, ""));
  if (proposal.instantiationDeposit !== undefined && duration > 0n) {
    const deposit = proposal.instantiationDeposit;
    rules.push(...policyRules(deposit, deposit / duration, "_instantiation"));
  }

  if (input.status === "unavailable" || input.assetAllowed === null) {
    rules.push(
      rule(
        "asset_allowlist",
        "unverified",
        proposal.token,
        "allowed",
        "Cannot verify: asset allowlist status unavailable.",
        ERR.assetNotAllowed
      )
    );
  } else {
    rules.push(
      rule(
        "asset_allowlist",
        input.assetAllowed ? "pass" : "fail",
        proposal.token,
        "allowed",
        input.assetAllowed
          ? "Asset is allowed by the allowlist."
          : "Asset has been explicitly removed from the allowlist.",
        ERR.assetNotAllowed
      )
    );
  }

  const verdict: PreflightVerdict = rules.some((r) => r.status === "fail")
    ? "fail"
    : rules.some((r) => r.status === "unverified")
      ? "unverified"
      : "pass";
  return { verdict, verified: verdict === "pass", rules, rate };
}

export interface SimulationPoint {
  /** Absolute timestamp (seconds) the point is evaluated at. */
  at: bigint;
  elapsedSeconds: bigint;
  /**
   * `"unverified"` when the accrual math overflows u128 (the contract
   * would reject with `MathOverflow`): every amount below is then `null`
   * rather than a fabricated payout number.
   */
  status: "ok" | "unverified";
  /** Why the point is unverified, when it is. */
  error?: string;
  accrued: bigint | null;
  withdrawable: bigint | null;
  /** Recipient keeps this if cancelled at `at` (accrued - withdrawn). */
  recipientOnCancel: bigint | null;
  /** Sender is refunded this if cancelled at `at` (deposit - accrued). */
  refundableOnCancel: bigint | null;
}

/**
 * Dry-run accrual at user-chosen timestamps, contract-identical integer
 * math (floor division, clamp). Indicative only: ledger time, pauses, and
 * oracle clocks can move the onchain result.
 */
export function simulateTemplate(
  proposal: TemplateProposal,
  startTime: bigint,
  timestamps: readonly bigint[],
  withdrawn: bigint = 0n
): SimulationPoint[] {
  const deposit = proposal.instantiationDeposit ?? proposal.minDeposit;
  const duration = proposal.durationSeconds;
  return timestamps.map((at) => {
    const elapsed =
      at <= startTime ? 0n : at - startTime > duration ? duration : at - startTime;
    let accrued: bigint;
    try {
      accrued = streamedAt(deposit, duration, elapsed);
    } catch (error) {
      if (error instanceof MathOverflowError) {
        // Fail closed: onchain this is a MathOverflow rejection, not a
        // full-deposit payout. Never present the deposit as accrued
        // mid-stream; the point is unverified with no amounts.
        return {
          at,
          elapsedSeconds: elapsed,
          status: "unverified" as const,
          error: `MathOverflow: ${error.message}`,
          accrued: null,
          withdrawable: null,
          recipientOnCancel: null,
          refundableOnCancel: null,
        };
      }
      throw error;
    }
    const withdrawable = accrued > withdrawn ? accrued - withdrawn : 0n;
    return {
      at,
      elapsedSeconds: elapsed,
      status: "ok" as const,
      accrued,
      withdrawable,
      recipientOnCancel: withdrawable,
      refundableOnCancel: deposit > accrued ? deposit - accrued : 0n,
    };
  });
}

export interface PreflightReport {
  schemaVersion: 1;
  kind: "template-preflight";
  /** Simulation is pure/offchain; never a guarantee of onchain outcome. */
  indicative: true;
  generatedAt: string;
  proposal: {
    token: string;
    durationSeconds: string;
    cancelable: boolean;
    useOracle: boolean;
    minDeposit: string;
    maxDeposit: string;
    instantiationDeposit: string | null;
    ratePerSecond: string;
  };
  policy:
    | { status: "loaded"; source: string; fetchedAt: string; policy: StreamPolicyView | null; assetAllowed: boolean | null }
    | { status: "unavailable"; reason: string };
  verdict: PreflightVerdict;
  verified: boolean;
  rules: PreflightRule[];
  simulation: Array<{
    at: string;
    elapsedSeconds: string;
    /** `"unverified"` on math overflow; amounts are then `null`. */
    status: "ok" | "unverified";
    error: string | null;
    accrued: string | null;
    withdrawable: string | null;
    recipientOnCancel: string | null;
    refundableOnCancel: string | null;
  }>;
}

/** Exportable JSON report, suitable for attaching to a governance proposal. */
export function buildPreflightReport(
  proposal: TemplateProposal,
  input: PolicyInput,
  simulation: readonly SimulationPoint[] = [],
  generatedAt: string = new Date().toISOString()
): PreflightReport {
  const result = validateTemplatePreflight(proposal, input);
  return {
    schemaVersion: 1,
    kind: "template-preflight",
    indicative: true,
    generatedAt,
    proposal: {
      token: proposal.token,
      durationSeconds: String(proposal.durationSeconds),
      cancelable: proposal.cancelable,
      useOracle: proposal.useOracle ?? false,
      minDeposit: String(proposal.minDeposit),
      maxDeposit: String(proposal.maxDeposit),
      instantiationDeposit:
        proposal.instantiationDeposit === undefined
          ? null
          : String(proposal.instantiationDeposit),
      ratePerSecond: String(result.rate),
    },
    policy:
      input.status === "loaded"
        ? {
            status: "loaded",
            source: input.source,
            fetchedAt: input.fetchedAt,
            policy: input.policy,
            assetAllowed: input.assetAllowed,
          }
        : { status: "unavailable", reason: input.reason },
    verdict: result.verdict,
    verified: result.verified,
    rules: result.rules,
    simulation: simulation.map((point) => ({
      at: String(point.at),
      elapsedSeconds: String(point.elapsedSeconds),
      status: point.status,
      error: point.error ?? null,
      accrued: point.accrued === null ? null : String(point.accrued),
      withdrawable:
        point.withdrawable === null ? null : String(point.withdrawable),
      recipientOnCancel:
        point.recipientOnCancel === null
          ? null
          : String(point.recipientOnCancel),
      refundableOnCancel:
        point.refundableOnCancel === null
          ? null
          : String(point.refundableOnCancel),
    })),
  };
}
