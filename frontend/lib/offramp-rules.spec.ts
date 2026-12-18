import { describe, expect, it, vi } from "vitest";

import {
  appendOfframpAudit,
  evaluateOfframpRule,
  initialRuleState,
  loadOfframpStore,
  offrampStorageKey,
  prepareOfframpExecution,
  previewOfframpRule,
  resolvePendingExecution,
  resumeRuleState,
  saveOfframpStore,
  scheduleSlot,
  suspendAllRules,
  validateOfframpRule,
  type AccrualSample,
  type ClaimPreparer,
  type OfframpKeyValueStorage,
  type OfframpObservation,
  type OfframpRule,
  type OfframpRuleState,
  type SepAnchorClient,
} from "./offramp-rules";

const OWNER = "GOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "GOTHERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const T0 = 1_800_000_000; // fixed fake-clock epoch
const HOUR = 3600;
const DAY = 86_400;

function rule(overrides: Partial<OfframpRule> = {}): OfframpRule {
  return {
    id: "rule-1",
    ownerAddress: OWNER,
    scope: { kind: "stream", streamId: "42" },
    assetCode: "USDC",
    trigger: { kind: "threshold", threshold: 1000n },
    target: {
      anchorHomeDomain: "anchor.example.com",
      sellAsset: "stellar:USDC:GISSUER",
      buyAsset: "iso4217:NGN",
      countryCode: "NG",
    },
    minPerExecution: 100n,
    maxPerExecution: 600n,
    cooldownSeconds: HOUR,
    expiresAt: null,
    enabled: true,
    dailyCap: null,
    weeklyCap: null,
    maxFeeShareBps: 500, // 5%
    authority: {
      id: "auth-1",
      kind: "signed-claim-intent",
      grantedAt: T0 - DAY,
      expiresAt: null,
      streamId: "42",
      maxAmountPerExecution: null,
      reference: "queued-claim-1",
    },
    createdAt: T0 - DAY,
    updatedAt: T0 - DAY,
    ...overrides,
  };
}

function observation(overrides: Partial<OfframpObservation> = {}): OfframpObservation {
  return {
    accountAddress: OWNER,
    streamStatus: "Active",
    available: 0n,
    totalAccrued: 0n,
    fixedFee: 10n,
    anchorHealthy: true,
    ...overrides,
  };
}

const NO_KILL = { killSwitch: false };

function evaluate(
  r: OfframpRule,
  state: OfframpRuleState,
  obs: Partial<OfframpObservation>,
  now: number,
  guardrails = NO_KILL
) {
  return evaluateOfframpRule(r, state, observation(obs), guardrails, now);
}

/** Evaluate and immediately complete a prepared execution, if any. */
function evaluateAndComplete(
  r: OfframpRule,
  state: OfframpRuleState,
  obs: Partial<OfframpObservation>,
  now: number
) {
  const result = evaluate(r, state, obs, now);
  const nextState =
    result.decision.kind === "prepare"
      ? resolvePendingExecution(r, result.nextState, "completed", now).nextState
      : result.nextState;
  return { ...result, nextState };
}

describe("threshold trigger", () => {
  it("fires once per crossing and does not repeat while above threshold", () => {
    const r = rule();
    let state = initialRuleState(r, T0);

    let result = evaluate(r, state, { available: 400n, totalAccrued: 400n }, T0);
    expect(result.decision).toMatchObject({ kind: "wait", reason: "below-threshold" });
    state = result.nextState;

    // Crossing: available 2000, capped to maxPerExecution 600.
    result = evaluateAndComplete(r, state, { available: 2000n, totalAccrued: 2000n }, T0 + HOUR);
    expect(result.decision).toMatchObject({ kind: "prepare", amount: 600n });
    state = result.nextState;

    // Still above threshold (1400 left) after cooldown: no repeat.
    result = evaluate(r, state, { available: 1400n, totalAccrued: 2000n }, T0 + 3 * HOUR);
    expect(result.decision).toMatchObject({ kind: "wait", reason: "threshold-not-rearmed" });
    state = result.nextState;

    // Drop below threshold re-arms; next crossing fires again.
    result = evaluate(r, state, { available: 500n, totalAccrued: 2000n }, T0 + 5 * HOUR);
    expect(result.decision.reason).toBe("below-threshold");
    expect(result.nextState.thresholdArmed).toBe(true);
    result = evaluateAndComplete(
      r,
      result.nextState,
      { available: 1100n, totalAccrued: 2600n },
      T0 + 6 * HOUR
    );
    expect(result.decision).toMatchObject({ kind: "prepare", amount: 600n });
  });

  it("coalesces a downtime jump past multiple thresholds into ONE execution within caps", () => {
    // Threshold 1000, balance jumps 0 -> 5000 while the tab is closed.
    // One execution only, bounded by maxPerExecution and the daily cap.
    const r = rule({ dailyCap: 450n });
    const state = initialRuleState(r, T0);
    const result = evaluate(r, state, { available: 5000n, totalAccrued: 5000n }, T0 + 7 * DAY);
    expect(result.decision).toMatchObject({ kind: "prepare", amount: 450n });
    expect(result.nextState.pending?.amount).toBe(450n);
    // A second evaluation while pending queues no duplicate.
    const again = evaluate(
      r,
      result.nextState,
      { available: 5000n, totalAccrued: 5000n },
      T0 + 7 * DAY + 60
    );
    expect(again.decision).toMatchObject({ kind: "wait", reason: "pending-execution" });
  });
});

describe("guardrails: fee ceiling and caps skip with reason + notification", () => {
  it("skips when fixed fees exceed the fee-share ceiling, retries after cooldown", () => {
    const r = rule({ maxFeeShareBps: 100 }); // 1% of 600 = 6 < fee 10
    const state = initialRuleState(r, T0);
    const skipped = evaluate(r, state, { available: 1200n, totalAccrued: 1200n }, T0);
    expect(skipped.decision).toMatchObject({ kind: "skip", reason: "fee-ceiling" });
    expect(skipped.notifications).toHaveLength(1);
    expect(skipped.notifications[0]).toMatchObject({ kind: "offramp-skip", reason: "fee-ceiling" });
    expect(skipped.auditEntry).toMatchObject({ outcome: "skip", reason: "fee-ceiling" });
    expect(skipped.nextState.pending).toBeNull();

    // Inside the retry backoff: wait, no duplicate notification.
    const waiting = evaluate(
      r,
      skipped.nextState,
      { available: 1200n, totalAccrued: 1200n, fixedFee: 1n },
      T0 + 60
    );
    expect(waiting.decision).toMatchObject({ kind: "wait", reason: "cooldown" });
    expect(waiting.notifications).toHaveLength(0);

    // After cooldown with an acceptable fee, the same crossing prepares.
    const fired = evaluate(
      r,
      skipped.nextState,
      { available: 1200n, totalAccrued: 1200n, fixedFee: 1n },
      T0 + HOUR + 1
    );
    expect(fired.decision).toMatchObject({ kind: "prepare", amount: 600n });
  });

  it("skips with daily-cap / weekly-cap reasons when caps are exhausted", () => {
    const daily = rule({ dailyCap: 600n, cooldownSeconds: 0 });
    let state = initialRuleState(daily, T0);
    let result = evaluateAndComplete(daily, state, { available: 1200n, totalAccrued: 1200n }, T0);
    expect(result.decision.amount).toBe(600n);
    state = result.nextState;
    // Re-arm and cross again inside the same rolling 24h.
    state = evaluate(daily, state, { available: 100n, totalAccrued: 1200n }, T0 + HOUR).nextState;
    result = evaluate(daily, state, { available: 1200n, totalAccrued: 2300n }, T0 + 2 * HOUR);
    expect(result.decision).toMatchObject({ kind: "skip", reason: "daily-cap" });
    expect(result.notifications[0]?.reason).toBe("daily-cap");

    const weekly = rule({ weeklyCap: 600n, cooldownSeconds: 0 });
    state = initialRuleState(weekly, T0);
    state = evaluateAndComplete(weekly, state, { available: 1200n, totalAccrued: 1200n }, T0).nextState;
    state = evaluate(weekly, state, { available: 100n, totalAccrued: 1200n }, T0 + DAY).nextState;
    result = evaluate(weekly, state, { available: 1200n, totalAccrued: 2300n }, T0 + 2 * DAY);
    expect(result.decision).toMatchObject({ kind: "skip", reason: "weekly-cap" });
    expect(result.notifications[0]?.reason).toBe("weekly-cap");
  });

  it("caps down to remaining daily allowance instead of skipping when possible", () => {
    const r = rule({ dailyCap: 800n, cooldownSeconds: 0 });
    let state = initialRuleState(r, T0);
    state = evaluateAndComplete(r, state, { available: 1200n, totalAccrued: 1200n }, T0).nextState;
    state = evaluate(r, state, { available: 100n, totalAccrued: 1200n }, T0 + HOUR).nextState;
    const result = evaluate(r, state, { available: 1200n, totalAccrued: 2300n }, T0 + 2 * HOUR);
    expect(result.decision).toMatchObject({ kind: "prepare", amount: 200n }); // 800 - 600
  });

  it("fails closed on unknown fee or unknown anchor health", () => {
    const r = rule();
    const state = initialRuleState(r, T0);
    expect(
      evaluate(r, state, { available: 1200n, totalAccrued: 1200n, fixedFee: null }, T0).decision
    ).toMatchObject({ kind: "skip", reason: "fee-unknown" });
    expect(
      evaluate(r, state, { available: 1200n, totalAccrued: 1200n, anchorHealthy: null }, T0).decision
    ).toMatchObject({ kind: "skip", reason: "anchor-health-unknown" });
    const unhealthy = evaluate(
      r,
      state,
      { available: 1200n, totalAccrued: 1200n, anchorHealthy: false },
      T0
    );
    expect(unhealthy.decision).toMatchObject({ kind: "skip", reason: "anchor-unhealthy" });
    expect(unhealthy.notifications[0]?.reason).toBe("anchor-unhealthy");
    expect(unhealthy.nextState.nextRetryAt).toBe(T0 + HOUR);
  });
});

describe("kill switch, disconnect and account switch suspend immediately", () => {
  it("kill switch blocks preparation even when the trigger is met", () => {
    const r = rule();
    const state = initialRuleState(r, T0);
    const result = evaluate(
      r,
      state,
      { available: 5000n, totalAccrued: 5000n },
      T0,
      { killSwitch: true }
    );
    expect(result.decision).toMatchObject({ kind: "skip", reason: "kill-switch" });
    expect(result.nextState.pending).toBeNull();
    expect(result.notifications[0]?.reason).toBe("kill-switch");
  });

  it("wallet disconnect suspends stickily until explicit resume", () => {
    const r = rule();
    let state = initialRuleState(r, T0);
    let result = evaluate(r, state, { accountAddress: null, available: 5000n, totalAccrued: 5000n }, T0);
    expect(result.decision).toMatchObject({ kind: "skip", reason: "wallet-disconnected" });
    expect(result.nextState.suspended).toMatchObject({ reason: "wallet-disconnected" });
    state = result.nextState;

    // Reconnecting the same wallet does NOT auto-resume.
    result = evaluate(r, state, { available: 5000n, totalAccrued: 5000n }, T0 + 60);
    expect(result.decision).toMatchObject({ kind: "skip", reason: "suspended", detail: "wallet-disconnected" });

    state = resumeRuleState(result.nextState);
    result = evaluate(r, state, { available: 5000n, totalAccrued: 5000n }, T0 + 120);
    expect(result.decision.kind).toBe("prepare");
  });

  it("account switch suspends; suspendAllRules covers every rule at once", () => {
    const r = rule();
    const state = initialRuleState(r, T0);
    const result = evaluate(
      r,
      state,
      { accountAddress: OTHER, available: 5000n, totalAccrued: 5000n },
      T0
    );
    expect(result.decision).toMatchObject({ kind: "skip", reason: "account-switched" });
    expect(result.nextState.suspended?.reason).toBe("account-switched");

    const suspended = suspendAllRules([state, { ...state, ruleId: "rule-2" }], "wallet-disconnected", T0);
    expect(suspended.every((s) => s.suspended?.reason === "wallet-disconnected")).toBe(true);
  });
});

describe("authority", () => {
  it("never prepares without recorded authority", () => {
    const r = rule({ authority: null });
    const result = evaluate(r, initialRuleState(r, T0), { available: 5000n, totalAccrued: 5000n }, T0);
    expect(result.decision).toMatchObject({ kind: "skip", reason: "no-authority" });
    expect(result.nextState.pending).toBeNull();
    expect(result.notifications[0]?.reason).toBe("no-authority");
  });

  it("rejects expired and out-of-scope authority, caps amount to authority max", () => {
    const expired = rule({
      authority: { ...rule().authority!, expiresAt: T0 },
    });
    expect(
      evaluate(expired, initialRuleState(expired, T0), { available: 5000n, totalAccrued: 5000n }, T0)
        .decision
    ).toMatchObject({ kind: "skip", reason: "authority-expired" });

    const wrongStream = rule({
      authority: { ...rule().authority!, streamId: "99" },
    });
    expect(
      evaluate(wrongStream, initialRuleState(wrongStream, T0), { available: 5000n, totalAccrued: 5000n }, T0)
        .decision
    ).toMatchObject({ kind: "skip", reason: "authority-scope-mismatch" });

    const accountRule = rule({ scope: { kind: "account" } }); // authority bound to stream 42
    expect(
      evaluate(accountRule, initialRuleState(accountRule, T0), { available: 5000n, totalAccrued: 5000n }, T0)
        .decision
    ).toMatchObject({ kind: "skip", reason: "authority-scope-mismatch" });

    const capped = rule({
      authority: { ...rule().authority!, maxAmountPerExecution: 250n },
    });
    const result = evaluate(
      capped,
      initialRuleState(capped, T0),
      { available: 5000n, totalAccrued: 5000n },
      T0
    );
    expect(result.decision).toMatchObject({ kind: "prepare", amount: 250n });
  });
});

describe("schedule and percent triggers (fake clock, UTC epoch math)", () => {
  it("schedule fires on epoch slots, coalesces missed slots, ignores timezone/DST", () => {
    // Weekly, anchored Monday 2026-03-02T09:00:00Z — spans the US DST
    // change (2026-03-08). Epoch math: slots stay exactly 604800s apart
    // in UTC whatever the local timezone does.
    const anchor = Math.floor(Date.UTC(2026, 2, 2, 9, 0, 0) / 1000);
    const trigger = { kind: "schedule" as const, intervalSeconds: 7 * DAY, anchorEpochSeconds: anchor };
    expect(scheduleSlot(trigger, anchor)).toBe(0);
    expect(scheduleSlot(trigger, anchor + 7 * DAY - 1)).toBe(0);
    expect(scheduleSlot(trigger, anchor + 7 * DAY)).toBe(1);
    expect(new Date((anchor + 7 * DAY) * 1000).toISOString()).toBe("2026-03-09T09:00:00.000Z");

    const r = rule({ trigger, cooldownSeconds: 0 });
    let state = initialRuleState(r, anchor); // baselines slot 0; no immediate fire
    let result = evaluate(r, state, { available: 5000n, totalAccrued: 5000n }, anchor + HOUR);
    expect(result.decision).toMatchObject({ kind: "wait", reason: "schedule-not-due" });
    state = result.nextState;

    // Tab closed for three weeks: slots 1..3 missed -> ONE execution.
    result = evaluateAndComplete(
      r,
      state,
      { available: 5000n, totalAccrued: 5000n },
      anchor + 3 * 7 * DAY + HOUR
    );
    expect(result.decision).toMatchObject({ kind: "prepare", amount: 600n });
    expect(result.decision.idempotencyKey).toBe("rule-1:slot:3");
    state = result.nextState;
    expect(state.lastScheduleSlot).toBe(3);

    result = evaluate(r, state, { available: 5000n, totalAccrued: 5000n }, anchor + 3 * 7 * DAY + 2 * HOUR);
    expect(result.decision).toMatchObject({ kind: "wait", reason: "schedule-not-due" });
  });

  it("percent-of-accrual sweeps a share of new accrual only", () => {
    const r = rule({
      trigger: { kind: "percent-of-accrual", percentBps: 2500 }, // 25%
      cooldownSeconds: 0,
      maxPerExecution: 10_000n,
      maxFeeShareBps: 2000, // fee 10 is 10% of the first 100-unit sweep
    });
    let state = initialRuleState(r, T0, 1000n); // baseline cumulative 1000
    // New accrual 400 -> candidate 100 = min -> fires.
    let result = evaluateAndComplete(r, state, { available: 1400n, totalAccrued: 1400n }, T0 + HOUR);
    expect(result.decision).toMatchObject({ kind: "prepare", amount: 100n });
    state = result.nextState;
    expect(state.accrualBaseline).toBe(1400n);
    // No new accrual: the unswept remainder is not re-swept.
    result = evaluate(r, state, { available: 1300n, totalAccrued: 1400n }, T0 + 2 * HOUR);
    expect(result.decision).toMatchObject({ kind: "wait", reason: "accrual-below-minimum" });
    // New accrual 2000 -> 25% = 500.
    result = evaluateAndComplete(
      r,
      result.nextState,
      { available: 3300n, totalAccrued: 3400n },
      T0 + 3 * HOUR
    );
    expect(result.decision).toMatchObject({ kind: "prepare", amount: 500n });
  });
});

describe("stream lifecycle, expiry, opt-in, validation", () => {
  it("stream paused/cancelled suspends with reason", () => {
    const r = rule();
    for (const [status, reason] of [
      ["Paused", "stream-paused"],
      ["Cancelled", "stream-cancelled"],
    ] as const) {
      const result = evaluate(
        r,
        initialRuleState(r, T0),
        { streamStatus: status, available: 5000n, totalAccrued: 5000n },
        T0
      );
      expect(result.decision).toMatchObject({ kind: "skip", reason });
      expect(result.nextState.suspended?.reason).toBe(reason);
      expect(result.auditEntry.detail).toContain("suspended");
    }
  });

  it("expired and opted-out rules never fire; invalid rules fail closed", () => {
    const expiring = rule({ expiresAt: T0 + HOUR });
    const expired = evaluate(
      expiring,
      initialRuleState(expiring, T0),
      { available: 5000n, totalAccrued: 5000n },
      T0 + HOUR
    );
    expect(expired.decision).toMatchObject({ kind: "skip", reason: "rule-expired" });

    const off = rule({ enabled: false });
    expect(
      evaluate(off, initialRuleState(off, T0), { available: 5000n, totalAccrued: 5000n }, T0).decision
    ).toMatchObject({ kind: "wait", reason: "opted-out" });

    const invalid = rule({ minPerExecution: 700n, maxPerExecution: 600n });
    expect(validateOfframpRule(invalid).length).toBeGreaterThan(0);
    expect(
      evaluate(invalid, initialRuleState(invalid, T0), { available: 5000n, totalAccrued: 5000n }, T0)
        .decision
    ).toMatchObject({ kind: "skip", reason: "invalid-rule" });
  });

  it("waits below minimum per execution instead of preparing dust", () => {
    const r = rule({
      trigger: { kind: "schedule", intervalSeconds: DAY, anchorEpochSeconds: T0 },
      minPerExecution: 500n,
      cooldownSeconds: 0,
    });
    const state = initialRuleState(r, T0);
    const result = evaluate(r, state, { available: 300n, totalAccrued: 300n }, T0 + DAY);
    expect(result.decision).toMatchObject({ kind: "wait", reason: "below-minimum" });
    expect(result.nextState.lastScheduleSlot).toBe(0); // slot not consumed
  });
});

describe("audit log", () => {
  it("records every evaluation outcome with string amounts", () => {
    const r = rule({ cooldownSeconds: 0 });
    let state = initialRuleState(r, T0);
    const entries = [];
    const steps: Array<[Partial<OfframpObservation>, number]> = [
      [{ available: 100n, totalAccrued: 100n }, T0], // wait below-threshold
      [{ available: 1200n, totalAccrued: 1200n, anchorHealthy: false }, T0 + HOUR], // skip anchor
      [{ available: 1200n, totalAccrued: 1200n }, T0 + 2 * HOUR], // prepare (retry delay 60s passed)
    ];
    for (const [obs, now] of steps) {
      const result = evaluate(r, state, obs, now);
      entries.push(result.auditEntry);
      state = result.nextState;
    }
    expect(entries.map((e) => [e.outcome, e.reason])).toEqual([
      ["wait", "below-threshold"],
      ["skip", "anchor-unhealthy"],
      ["prepare", "trigger-met"],
    ]);
    expect(entries[2].amount).toBe("600");
    expect(new Set(entries.map((e) => e.id)).size).toBe(3);
  });
});

describe("preview over fixture accrual", () => {
  it("matches hand-computed executions", () => {
    // Rule: threshold 1000, min 100, max 600, cooldown 1h, daily cap 1000,
    // fee defaults to 0 in preview samples. Samples hourly; simulated executions are
    // subtracted from later available balances.
    //  t0 avail 0    -> wait
    //  t1 avail 400  -> wait below threshold
    //  t2 avail 1200 -> PREPARE 600 (max cap); spent=600, disarmed
    //  t3 avail 1300 -> effective 700, below threshold, re-arms... wait:
    //                   700 < 1000 so re-arm happens here
    //  t4 avail 500  -> effective 0, wait
    //  t5 avail 1700 -> effective 1100, crossing: min(1100,600)=600 but
    //                   daily cap leaves 1000-600=400 -> PREPARE 400
    // Total 1000 across two executions.
    const r = rule({ dailyCap: 1000n });
    const samples: AccrualSample[] = [
      { at: T0, available: 0n, totalAccrued: 0n },
      { at: T0 + HOUR, available: 400n, totalAccrued: 400n },
      { at: T0 + 2 * HOUR, available: 1200n, totalAccrued: 1200n },
      { at: T0 + 3 * HOUR, available: 1300n, totalAccrued: 1300n },
      { at: T0 + 4 * HOUR, available: 500n, totalAccrued: 1300n },
      { at: T0 + 5 * HOUR, available: 1700n, totalAccrued: 2500n },
    ];
    const preview = previewOfframpRule(r, samples);
    expect(preview.executions.map((e) => [e.at, e.amount])).toEqual([
      [T0 + 2 * HOUR, 600n],
      [T0 + 5 * HOUR, 400n],
    ]);
    expect(preview.totalAmount).toBe(1000n);
    expect(preview.evaluations).toHaveLength(6);
  });

  it("warns when authority is assumed, and kill switch blocks the replay", () => {
    const r = rule({ authority: null });
    const samples: AccrualSample[] = [
      { at: T0, available: 0n, totalAccrued: 0n },
      { at: T0 + HOUR, available: 2000n, totalAccrued: 2000n },
    ];
    const preview = previewOfframpRule(r, samples);
    expect(preview.executions).toHaveLength(1);
    expect(preview.warnings.join(" ")).toContain("assumes authority");

    const blocked = previewOfframpRule(rule(), samples, { killSwitch: true });
    expect(blocked.executions).toHaveLength(0);
    expect(blocked.evaluations.every((e) => e.reason === "kill-switch")).toBe(true);
  });
});

describe("prepare/prompt integration with a mock anchor", () => {
  function mockAnchor(overrides: Partial<SepAnchorClient> = {}): SepAnchorClient {
    return {
      checkHealth: vi.fn(async () => ({ healthy: true })),
      initiateWithdrawInteractive: vi.fn(async () => ({
        anchorTxId: "anchor-tx-1",
        interactiveUrl: "https://anchor.example.com/sep24/interactive?id=anchor-tx-1",
        status: "incomplete",
      })),
      ...overrides,
    };
  }
  const readyClaim: ClaimPreparer = {
    prepareClaim: vi.fn(async () => ({
      kind: "ready" as const,
      claimReference: "claim-1",
      automatedSteps: ["Submitted held signed withdraw_max intent"],
    })),
  };

  function preparedState(r: OfframpRule) {
    const result = evaluate(r, initialRuleState(r, T0), { available: 1200n, totalAccrued: 1200n }, T0);
    expect(result.decision.kind).toBe("prepare");
    return { state: result.nextState, key: result.decision.idempotencyKey! };
  }

  it("prepares claim, initiates SEP-24, and prompts for hosted KYC/bank", async () => {
    const r = rule();
    const { state, key } = preparedState(r);
    const anchor = mockAnchor();
    const result = await prepareOfframpExecution({
      rule: r,
      state,
      idempotencyKey: key,
      accountAddress: OWNER,
      guardrails: NO_KILL,
      anchor,
      claimPreparer: readyClaim,
      now: T0 + 60,
    });
    expect(result.kind).toBe("prompt-required");
    if (result.kind !== "prompt-required") throw new Error("unreachable");
    expect(result.stage).toBe("anchor-hosted-kyc-bank");
    expect(result.interactiveUrl).toContain("anchor.example.com");
    expect(result.manualSteps.join(" ")).toContain("KYC");
    expect(result.nextState.pending?.anchorTxId).toBe("anchor-tx-1");
    expect(anchor.initiateWithdrawInteractive).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 600n, idempotencyKey: key })
    );

    // Repeating prepare returns the existing session; no duplicate queue.
    const again = await prepareOfframpExecution({
      rule: r,
      state: result.nextState,
      idempotencyKey: key,
      accountAddress: OWNER,
      guardrails: NO_KILL,
      anchor,
      claimPreparer: readyClaim,
      now: T0 + 120,
    });
    expect(again.kind).toBe("prompt-required");
    expect(anchor.initiateWithdrawInteractive).toHaveBeenCalledTimes(1);
  });

  it("anchor unhealthy between evaluation and initiation aborts cleanly and retries per cooldown", async () => {
    const r = rule();
    const { state, key } = preparedState(r);
    const anchor = mockAnchor({
      checkHealth: vi.fn(async () => ({ healthy: false, detail: "maintenance" })),
    });
    const aborted = await prepareOfframpExecution({
      rule: r,
      state,
      idempotencyKey: key,
      accountAddress: OWNER,
      guardrails: NO_KILL,
      anchor,
      claimPreparer: readyClaim,
      now: T0 + 60,
    });
    expect(aborted).toMatchObject({ kind: "aborted", reason: "anchor-unhealthy" });
    expect(anchor.initiateWithdrawInteractive).not.toHaveBeenCalled();
    if (aborted.kind !== "aborted") throw new Error("unreachable");
    expect(aborted.nextState.pending).toBeNull(); // no duplicate queue left behind
    expect(aborted.nextRetryAt).toBe(T0 + 60 + HOUR);

    // Before cooldown: evaluation waits. After: same occurrence, same
    // idempotency key, prepares exactly once.
    const waiting = evaluate(
      r,
      aborted.nextState,
      { available: 1200n, totalAccrued: 1200n },
      T0 + 120
    );
    expect(waiting.decision).toMatchObject({ kind: "wait", reason: "cooldown" });
    const retry = evaluate(
      r,
      aborted.nextState,
      { available: 1200n, totalAccrued: 1200n },
      T0 + 60 + HOUR + 1
    );
    expect(retry.decision).toMatchObject({ kind: "prepare", amount: 600n, idempotencyKey: key });
  });

  it("claim prompt-required keeps pending and never initiates the anchor session", async () => {
    const r = rule();
    const { state, key } = preparedState(r);
    const anchor = mockAnchor();
    const signingClaim: ClaimPreparer = {
      prepareClaim: vi.fn(async () => ({
        kind: "prompt-required" as const,
        promptKind: "sign-claim" as const,
        message: "Sign the claim to continue.",
        automatedSteps: [],
      })),
    };
    const result = await prepareOfframpExecution({
      rule: r,
      state,
      idempotencyKey: key,
      accountAddress: OWNER,
      guardrails: NO_KILL,
      anchor,
      claimPreparer: signingClaim,
      now: T0 + 60,
    });
    expect(result).toMatchObject({ kind: "prompt-required", stage: "claim-signature" });
    expect(anchor.initiateWithdrawInteractive).not.toHaveBeenCalled();
    expect(result.nextState.pending?.idempotencyKey).toBe(key);
  });

  it("ready path still requires the user to sign the anchor payment", async () => {
    const r = rule();
    const { state, key } = preparedState(r);
    const anchor = mockAnchor({
      initiateWithdrawInteractive: vi.fn(async () => ({
        anchorTxId: "anchor-tx-2",
        status: "pending_user_transfer_start",
        withdrawAnchorAccount: "GANCHOR",
        withdrawMemo: "anchor-tx-2",
      })),
    });
    const result = await prepareOfframpExecution({
      rule: r,
      state,
      idempotencyKey: key,
      accountAddress: OWNER,
      guardrails: NO_KILL,
      anchor,
      claimPreparer: readyClaim,
      now: T0 + 60,
    });
    expect(result.kind).toBe("ready");
    if (result.kind !== "ready") throw new Error("unreachable");
    expect(result.manualSteps.join(" ")).toContain("Sign the Stellar payment");
    expect(result.message).toContain("never auto-signed");
  });

  it("kill switch / disconnect at initiation abort without touching the anchor", async () => {
    const r = rule();
    const { state, key } = preparedState(r);
    const anchor = mockAnchor();
    const killed = await prepareOfframpExecution({
      rule: r,
      state,
      idempotencyKey: key,
      accountAddress: OWNER,
      guardrails: { killSwitch: true },
      anchor,
      claimPreparer: readyClaim,
      now: T0 + 60,
    });
    expect(killed).toMatchObject({ kind: "aborted", reason: "kill-switch" });

    const disconnected = await prepareOfframpExecution({
      rule: r,
      state,
      idempotencyKey: key,
      accountAddress: null,
      guardrails: NO_KILL,
      anchor,
      claimPreparer: readyClaim,
      now: T0 + 60,
    });
    expect(disconnected).toMatchObject({ kind: "aborted", reason: "wallet-disconnected" });
    expect(disconnected.nextState.suspended?.reason).toBe("wallet-disconnected");
    expect(anchor.checkHealth).not.toHaveBeenCalled();
  });

  it("abandoned pending execution backs off and does not consume the trigger", () => {
    const r = rule();
    const { state } = preparedState(r);
    const resolved = resolvePendingExecution(r, state, "abandoned", T0 + 60);
    expect(resolved.nextState.pending).toBeNull();
    expect(resolved.nextState.thresholdArmed).toBe(true);
    expect(resolved.nextState.executions).toHaveLength(0);
    expect(resolved.auditEntry.outcome).toBe("abandoned");
  });
});

describe("client-side persistence", () => {
  function memoryStorage(): OfframpKeyValueStorage & { map: Map<string, string> } {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => void map.set(key, value),
      removeItem: (key) => void map.delete(key),
    };
  }

  it("round-trips rules/state/audit with bigint amounts as strings, scoped by network+address", () => {
    const storage = memoryStorage();
    const r = rule({ dailyCap: 1000n });
    const state: OfframpRuleState = {
      ...initialRuleState(r, T0),
      executions: [{ at: T0, amount: 600n, idempotencyKey: "k1" }],
      accrualBaseline: 1200n,
    };
    const store = appendOfframpAudit(
      { version: 1 as const, killSwitch: true, rules: [r], states: { [r.id]: state }, auditLog: [] },
      [
        {
          id: "a1",
          ruleId: r.id,
          at: T0,
          outcome: "prepare",
          reason: "trigger-met",
          available: "1200",
          amount: "600",
          idempotencyKey: "k1",
          detail: null,
        },
      ]
    );
    saveOfframpStore("testnet", OWNER, store, storage);

    const raw = storage.map.get(offrampStorageKey("testnet", OWNER))!;
    expect(raw).toContain('"threshold":"1000"');
    expect(raw).toContain('"amount":"600"');

    const loaded = loadOfframpStore("testnet", OWNER, storage);
    expect(loaded.killSwitch).toBe(true);
    expect(loaded.rules[0].trigger).toEqual({ kind: "threshold", threshold: 1000n });
    expect(loaded.rules[0].dailyCap).toBe(1000n);
    expect(loaded.rules[0].authority?.reference).toBe("queued-claim-1");
    expect(loaded.states[r.id].executions[0].amount).toBe(600n);
    expect(loaded.auditLog).toHaveLength(1);

    // Scoped: another network or wallet sees nothing.
    expect(loadOfframpStore("public", OWNER, storage).rules).toHaveLength(0);
    expect(loadOfframpStore("testnet", OTHER, storage).rules).toHaveLength(0);
  });

  it("corrupt persisted data fails closed to an empty store", () => {
    const storage = memoryStorage();
    storage.setItem(offrampStorageKey("testnet", OWNER), "{not json");
    expect(loadOfframpStore("testnet", OWNER, storage)).toMatchObject({
      killSwitch: false,
      rules: [],
    });
    storage.setItem(
      offrampStorageKey("testnet", OWNER),
      JSON.stringify({ version: 1, rules: [{ id: "x" }] })
    );
    expect(loadOfframpStore("testnet", OWNER, storage).rules).toHaveLength(0);
  });

  it("audit append prunes oldest beyond the cap", () => {
    const entry = (id: string) => ({
      id,
      ruleId: "rule-1",
      at: T0,
      outcome: "wait" as const,
      reason: "below-threshold" as const,
      available: "0",
      amount: null,
      idempotencyKey: null,
      detail: null,
    });
    const store = appendOfframpAudit(
      { version: 1 as const, killSwitch: false, rules: [], states: {}, auditLog: [entry("a"), entry("b")] },
      [entry("c")],
      2
    );
    expect(store.auditLog.map((e) => e.id)).toEqual(["b", "c"]);
  });
});
