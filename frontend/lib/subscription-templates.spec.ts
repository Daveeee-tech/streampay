import { describe, expect, it } from "vitest";

import {
  buildRenewalPayload,
  buildSubscriptionInstantiation,
  deriveSubscriptionState,
  exactDaysString,
  SubscriptionTemplateError,
  subscriptionNotificationIntents,
  toStreamTemplateShape,
  validateSubscriptionPreset,
  EXAMPLE_SUBSCRIPTION_PRESETS,
  MIN_SUBSCRIPTION_PERIOD_SECONDS,
  type SubscriptionInstance,
  type SubscriptionTemplatePreset,
} from "./subscription-templates.ts";

// Fixture: period 100s, grace 10s, 1_000 base units per period, anchor 1_000.
// Period 0 = [1000,1100), period 1 due 1100, grace [1100,1110), lapsed 1110+.
const preset: SubscriptionTemplatePreset = {
  id: 7, version: 3, label: "Fixture",
  periodSeconds: 100n, minAmount: 500n, maxAmount: 2_000n,
  graceSeconds: 10n, renewalMode: "manual", cancelable: true, useOracle: false,
};
const autoPreset: SubscriptionTemplatePreset = { ...preset, renewalMode: "auto_top_up_intent" };

function instance(overrides: {
  deposit?: bigint; withdrawn?: bigint; toppedUpTotal?: bigint;
  status?: "Active" | "Cancelled" | "Depleted";
  periodAmount?: bigint; anchorStartTime?: bigint;
} = {}): SubscriptionInstance {
  return {
    periodAmount: overrides.periodAmount ?? 1_000n,
    ...(overrides.anchorStartTime !== undefined
      ? { anchorStartTime: overrides.anchorStartTime } : {}),
    stream: {
      streamId: "42",
      sender: "GSENDER", recipient: "GRECIPIENT", token: "CTOKEN",
      deposit: overrides.deposit ?? 1_000n,
      withdrawn: overrides.withdrawn ?? 0n,
      startTime: 1_000n, endTime: 1_100n,
      status: overrides.status ?? "Active",
      toppedUpTotal: overrides.toppedUpTotal ?? 0n,
    },
  };
}

const senderAuth = {
  kind: "sender_signature", sender: "GSENDER", explicitlyAuthorized: true,
} as const;

describe("state table boundaries", () => {
  it.each([
    [999n, "active"],   // before anchor
    [1_000n, "active"], // period 0 start
    [1_099n, "active"], // last second of period 0
    [1_100n, "grace"],  // renewal due: grace starts exactly at period end
    [1_109n, "grace"],  // last grace second
    [1_110n, "lapsed"], // grace end: lapsed exactly at deadline
    [5_000n, "lapsed"], // stays lapsed, no per-period grace resurrection
  ] as const)("deposit=1000 at ledger %s -> %s", (t, expected) => {
    expect(deriveSubscriptionState(preset, instance(), t).state).toBe(expected);
  });

  it("reports indices, due dates and countdowns at the boundaries", () => {
    const before = deriveSubscriptionState(preset, instance(), 999n);
    expect(before.started).toBe(false);
    expect(before.currentPeriodIndex).toBe(0n);

    const active = deriveSubscriptionState(preset, instance(), 1_050n);
    expect(active.unpaidPeriodIndex).toBe(1n);
    expect(active.renewalDueAt).toBe(1_100n);
    expect(active.secondsUntilRenewalDue).toBe(50n);
    expect(active.amountDue).toBe(1_000n);

    const grace = deriveSubscriptionState(preset, instance(), 1_100n);
    expect(grace.graceSecondsRemaining).toBe(10n);
    expect(grace.graceEndsAt).toBe(1_110n);
    expect(deriveSubscriptionState(preset, instance(), 1_109n).graceSecondsRemaining).toBe(1n);

    const lapsed = deriveSubscriptionState(preset, instance(), 1_110n);
    expect(lapsed.overdueSeconds).toBe(0n);
    expect(deriveSubscriptionState(preset, instance(), 1_200n).overdueSeconds).toBe(90n);
  });

  it("zero grace lapses exactly at the due date", () => {
    const noGrace = { ...preset, graceSeconds: 0n };
    expect(deriveSubscriptionState(noGrace, instance(), 1_099n).state).toBe("active");
    expect(deriveSubscriptionState(noGrace, instance(), 1_100n).state).toBe("lapsed");
  });

  it("underfunded first period enters grace at the anchor", () => {
    const under = instance({ deposit: 500n });
    expect(deriveSubscriptionState(preset, under, 999n).state).toBe("active");
    expect(deriveSubscriptionState(preset, under, 1_000n).state).toBe("grace");
    expect(deriveSubscriptionState(preset, under, 1_009n).state).toBe("grace");
    expect(deriveSubscriptionState(preset, under, 1_010n).state).toBe("lapsed");
    expect(deriveSubscriptionState(preset, under, 1_005n).amountDue).toBe(500n);
  });

  it("prepaying whole periods pushes the due date out", () => {
    const prepaid = instance({ deposit: 3_000n, toppedUpTotal: 2_000n });
    const d = deriveSubscriptionState(preset, prepaid, 1_250n);
    expect(d.state).toBe("active");
    expect(d.periodsFunded).toBe(3n);
    expect(d.renewalDueAt).toBe(1_300n);
    expect(deriveSubscriptionState(preset, prepaid, 1_300n).state).toBe("grace");
    expect(deriveSubscriptionState(preset, prepaid, 1_310n).state).toBe("lapsed");
  });

  it("withdrawals and depletion do not change the state", () => {
    const claimed = instance({ withdrawn: 1_000n, status: "Depleted" });
    expect(deriveSubscriptionState(preset, claimed, 1_050n).state).toBe("active");
    const grace = deriveSubscriptionState(preset, claimed, 1_105n);
    expect(grace.state).toBe("grace");
    expect(grace.canTopUp).toBe(false); // top_up rejects non-Active on-chain
  });

  it("cancel during grace is terminal cancelled at any later time", () => {
    const cancelled = instance({ status: "Cancelled" });
    for (const t of [1_050n, 1_105n, 1_110n, 99_999n]) {
      const d = deriveSubscriptionState(preset, cancelled, t);
      expect(d.state).toBe("cancelled");
      expect(d.amountDue).toBe(0n);
    }
    // Even fully funded, cancellation wins.
    const funded = instance({ status: "Cancelled", deposit: 5_000n, toppedUpTotal: 4_000n });
    expect(deriveSubscriptionState(preset, funded, 1_050n).state).toBe("cancelled");
  });
});

describe("partial top-up during grace", () => {
  it("stays in grace with an unchanged countdown until fully funded", () => {
    const partial = instance({ deposit: 1_500n, toppedUpTotal: 500n });
    const d = deriveSubscriptionState(preset, partial, 1_105n);
    expect(d.state).toBe("grace");
    expect(d.graceEndsAt).toBe(1_110n); // countdown unchanged by partial payment
    expect(d.graceSecondsRemaining).toBe(5n);
    expect(d.partialCredit).toBe(500n);
    expect(d.amountDue).toBe(500n);
    expect(deriveSubscriptionState(preset, partial, 1_110n).state).toBe("lapsed");

    const full = instance({ deposit: 2_000n, toppedUpTotal: 1_000n });
    const renewed = deriveSubscriptionState(preset, full, 1_105n);
    expect(renewed.state).toBe("active");
    expect(renewed.unpaidPeriodIndex).toBe(2n);
    expect(renewed.renewalDueAt).toBe(1_200n);
  });
});

describe("clock skew", () => {
  it("client clock ahead/behind never changes the ledger-time state", () => {
    for (const clientTime of [1_105n - 3_600n, 1_105n - 11n, 1_105n, 1_105n + 11n, 1_105n + 3_600n]) {
      const d = deriveSubscriptionState(preset, instance(), 1_105n, { clientTime });
      expect(d.state).toBe("grace");
      expect(d.clientSkewSeconds).toBe(clientTime - 1_105n);
    }
    const skewed = deriveSubscriptionState(preset, instance(), 1_105n, { clientTime: 9_999n });
    expect(skewed.warnings.join(" ")).toContain("state uses ledger time");
    const within = deriveSubscriptionState(preset, instance(), 1_105n, { clientTime: 1_110n });
    expect(within.warnings).toEqual([]);
  });
});

describe("preset validation", () => {
  it("rejects periods at/below ledger-close variance scale", () => {
    for (const periodSeconds of [5n, 60n, MIN_SUBSCRIPTION_PERIOD_SECONDS - 1n]) {
      const v = validateSubscriptionPreset({ ...preset, periodSeconds, graceSeconds: 0n });
      expect(v.valid).toBe(false);
      expect(v.errors.join(" ")).toContain("ledger-close variance");
    }
    const ok = validateSubscriptionPreset({
      ...preset, periodSeconds: MIN_SUBSCRIPTION_PERIOD_SECONDS, graceSeconds: 600n,
      minAmount: 10_000_000n, maxAmount: 20_000_000n,
    });
    expect(ok.valid).toBe(true);
  });

  it("rejects grace longer than the period and zero-rate bands", () => {
    expect(validateSubscriptionPreset({ ...preset, graceSeconds: 101n }).valid).toBe(false);
    const zeroRate = validateSubscriptionPreset({
      ...preset, periodSeconds: 86_400n, graceSeconds: 0n, minAmount: 100n, maxAmount: 200n,
    });
    expect(zeroRate.errors.join(" ")).toContain("zero accrual rate");
  });

  it("example presets are all valid and map onto the StreamTemplate shape", () => {
    for (const p of EXAMPLE_SUBSCRIPTION_PRESETS)
      expect(validateSubscriptionPreset(p).valid).toBe(true);
    const shape = toStreamTemplateShape(EXAMPLE_SUBSCRIPTION_PRESETS[1], "CTOKEN");
    expect(shape).toEqual({
      id: 2, version: 1, token: "CTOKEN", duration: 2_592_000n,
      cancelable: true, useOracle: false,
      minDeposit: 10_000_000n, maxDeposit: 10_000_000_000n,
    });
  });

  it("instance validation: amount band and topped-up total inside deposit", () => {
    expect(() => deriveSubscriptionState(preset, instance({ periodAmount: 499n }), 1_000n))
      .toThrowError(SubscriptionTemplateError);
    expect(() => deriveSubscriptionState(preset, instance({ toppedUpTotal: 1_001n }), 1_000n))
      .toThrowError(/toppedUpTotal/);
  });
});

describe("instantiation handoff", () => {
  const monthly = EXAMPLE_SUBSCRIPTION_PRESETS[1];
  it("produces StreamForm and BatchStreamForm compatible prefill with lineage", () => {
    const out = buildSubscriptionInstantiation(monthly, {
      sender: "GSENDER", recipient: "GRECIPIENT", token: "CTOKEN",
      amount: 50_000_000n, startTime: 10_000n,
    });
    expect(out.lineage).toEqual({ templateId: 2, templateVersion: 1, periodIndex: 0 });
    expect(out.streamFormArgs).toEqual({
      token: "CTOKEN", recipient: "GRECIPIENT",
      deposit: "50000000", days: "30", cancelable: true,
    });
    expect(out.batchEntry).toEqual({
      recipient: "GRECIPIENT", deposit: "50000000", duration: "2592000",
    });
    expect(out.batchArgs).toEqual({
      token: "CTOKEN", entries: [out.batchEntry], cancelable: true,
    });
    expect(out.scheduledIntentArgs).toBeNull();
  });

  it("auto-intent preset produces escrowed schedule_stream args", () => {
    const out = buildSubscriptionInstantiation(EXAMPLE_SUBSCRIPTION_PRESETS[2], {
      sender: "GSENDER", recipient: "GRECIPIENT", token: "CTOKEN",
      amount: 50_000_000n, startTime: 10_000n, ledgerTime: 9_000n,
      occurrences: 12, feeBudget: 100n,
    });
    expect(out.scheduledIntentArgs).toMatchObject({
      sender: "GSENDER", depositAmount: 50_000_000n,
      startTime: 10_000n, endTime: 10_000n + 2_592_000n,
      interval: 2_592_000n, occurrences: 12, feeBudget: 100n, executeAfter: 9_000n,
    });
    expect(() => buildSubscriptionInstantiation(EXAMPLE_SUBSCRIPTION_PRESETS[2], {
      sender: "GSENDER", recipient: "GRECIPIENT", token: "CTOKEN",
      amount: 50_000_000n, startTime: 9_000n, ledgerTime: 9_000n, occurrences: 2,
    })).toThrowError(/future start/);
  });

  it("non-day-aligned periods fall back to the exact batch entry", () => {
    expect(exactDaysString(86_400n)).toBe("1");
    expect(exactDaysString(43_200n)).toBe("0.5");
    expect(exactDaysString(3_600n)).toBeNull();
    const hourly: SubscriptionTemplatePreset = {
      ...preset, periodSeconds: 3_600n, graceSeconds: 600n,
      minAmount: 10_000n, maxAmount: 20_000n,
    };
    const out = buildSubscriptionInstantiation(hourly, {
      sender: "GSENDER", recipient: "GRECIPIENT", token: "CTOKEN",
      amount: 10_000n, startTime: 10_000n,
    });
    expect(out.streamFormArgs).toBeNull();
    expect(out.batchEntry.duration).toBe("3600");
    expect(out.warnings.join(" ")).toContain("batch entry");
  });

  it("rejects amounts outside the band", () => {
    expect(() => buildSubscriptionInstantiation(monthly, {
      sender: "GSENDER", recipient: "GRECIPIENT", token: "CTOKEN",
      amount: 1n, startTime: 10_000n,
    })).toThrowError(/outside the preset band/);
  });
});

describe("renewal payload", () => {
  it("manual renewal in grace is a sender-signed top_up with lineage + period index", () => {
    const payload = buildRenewalPayload(preset, instance(), {
      ledgerTime: 1_105n, authorization: senderAuth,
    });
    expect(payload.kind).toBe("top_up");
    if (payload.kind !== "top_up") throw new Error("unreachable");
    expect(payload.args).toEqual({ streamId: "42", amount: 1_000n });
    expect(payload.lineage).toEqual({ templateId: 7, templateVersion: 3, periodIndex: 1 });
    expect(payload.stateBefore).toBe("grace");
    // top_up does not extend end_time; the payload must say so.
    expect(payload.warnings.join(" ")).toContain("does not extend");
  });

  it("partial credit reduces the renewal amount to the shortfall", () => {
    const payload = buildRenewalPayload(
      preset, instance({ deposit: 1_500n, toppedUpTotal: 500n }),
      { ledgerTime: 1_105n, authorization: senderAuth }
    );
    if (payload.kind !== "top_up") throw new Error("expected top_up");
    expect(payload.args.amount).toBe(500n);
    expect(payload.lineage.periodIndex).toBe(1);
  });

  it("throws without explicit authorization (no silent debit path)", () => {
    expect(() => buildRenewalPayload(preset, instance(), { ledgerTime: 1_105n }))
      .toThrowError(/explicit sender authorization/);
    expect(() => buildRenewalPayload(preset, instance(), {
      ledgerTime: 1_105n,
      // Runtime callers bypassing the type must still fail closed.
      authorization: { kind: "sender_signature", sender: "GSENDER", explicitlyAuthorized: false } as never,
    })).toThrowError(SubscriptionTemplateError);
    expect(() => buildRenewalPayload(preset, instance(), {
      ledgerTime: 1_105n,
      authorization: { kind: "sender_signature", sender: "GOTHER", explicitlyAuthorized: true },
    })).toThrowError(/does not match/);
  });

  it("lapsed cannot reactivate without new explicit sender re-authorization", () => {
    expect(() => buildRenewalPayload(preset, instance(), {
      ledgerTime: 1_200n, authorization: senderAuth,
    })).toThrowError(/lapsed/);
    expect(() => buildRenewalPayload(preset, instance(), {
      ledgerTime: 1_200n,
      authorization: { kind: "scheduled_intent", intentId: "9", preAuthorized: true, reauthorizesLapsed: true },
    })).toThrowError(/lapsed/);
    const payload = buildRenewalPayload(preset, instance(), {
      ledgerTime: 1_200n,
      authorization: { ...senderAuth, reauthorizesLapsed: true },
    });
    expect(payload.stateBefore).toBe("lapsed");
    expect(payload.lineage.periodIndex).toBe(1);
  });

  it("cancelled subscriptions cannot be renewed", () => {
    expect(() => buildRenewalPayload(preset, instance({ status: "Cancelled" }), {
      ledgerTime: 1_105n, authorization: { ...senderAuth, reauthorizesLapsed: true },
    })).toThrowError(/terminal/);
  });

  it("depleted stream renews by creating the next period stream", () => {
    const payload = buildRenewalPayload(
      preset, instance({ withdrawn: 1_000n, status: "Depleted" }),
      { ledgerTime: 1_105n, authorization: senderAuth }
    );
    expect(payload.kind).toBe("create_stream");
    if (payload.kind !== "create_stream") throw new Error("unreachable");
    expect(payload.window).toEqual({ startTime: 1_105n, endTime: 1_205n });
    expect(payload.batchEntry).toEqual({
      recipient: "GRECIPIENT", deposit: "1000", duration: "100",
    });
    expect(payload.lineage.periodIndex).toBe(1);
  });

  it("auto-intent: existing intent executes from escrow; setup escrows future periods", () => {
    const execute = buildRenewalPayload(autoPreset, instance(), {
      ledgerTime: 1_105n,
      authorization: { kind: "scheduled_intent", intentId: "9", preAuthorized: true },
    });
    expect(execute.kind).toBe("execute_scheduled");
    if (execute.kind !== "execute_scheduled") throw new Error("unreachable");
    expect(execute.args).toEqual({ intentId: "9", keeper: null });
    expect(execute.lineage.periodIndex).toBe(1);
    expect(execute.warnings.join(" ")).toContain("no new sender funds are pulled");

    const setup = buildRenewalPayload(autoPreset, instance(), {
      ledgerTime: 1_050n, authorization: senderAuth, occurrences: 6, feeBudget: 10n,
    });
    expect(setup.kind).toBe("schedule_stream");
    if (setup.kind !== "schedule_stream") throw new Error("unreachable");
    expect(setup.args).toMatchObject({
      depositAmount: 1_000n, startTime: 1_100n, endTime: 1_200n,
      interval: 100n, occurrences: 6, executeAfter: 1_050n,
    });
    expect(setup.lineage.periodIndex).toBe(1);
  });

  it("renewal amount must cover the shortfall within the band", () => {
    expect(() => buildRenewalPayload(preset, instance(), {
      ledgerTime: 1_105n, authorization: senderAuth, amount: 999n,
    })).toThrowError(/shortfall/);
    expect(() => buildRenewalPayload(preset, instance(), {
      ledgerTime: 1_105n, authorization: senderAuth, amount: 2_001n,
    })).toThrowError(/band maximum/);
  });
});

describe("notification intents", () => {
  const at = (t: bigint, inst = instance()) => deriveSubscriptionState(preset, inst, t);

  it("emits grace/lapsed/renewed/cancelled only on transitions, as StreamEvents", () => {
    const grace = subscriptionNotificationIntents(preset, instance(), at(1_050n), at(1_105n));
    expect(grace).toHaveLength(1);
    expect(grace[0].kind).toBe("subscription_grace_started");
    expect(grace[0].event.type).toBe("liveness");
    expect(grace[0].event.payload.reason).toBe(
      "subscription:subscription_grace_started:period:1:template:7v3");
    expect(grace[0].event.payload.amount).toBe("1000");
    expect(grace[0].dedupeKey).toContain("period:1");

    // Same state again: nothing.
    expect(subscriptionNotificationIntents(preset, instance(), at(1_105n), at(1_106n)))
      .toEqual([]);

    const lapsed = subscriptionNotificationIntents(preset, instance(), at(1_105n), at(1_110n));
    expect(lapsed[0].kind).toBe("subscription_lapsed");

    const renewedInst = instance({ deposit: 2_000n, toppedUpTotal: 1_000n });
    const renewed = subscriptionNotificationIntents(
      preset, renewedInst, at(1_105n), at(1_106n, renewedInst));
    expect(renewed[0].kind).toBe("subscription_renewed");
    expect(renewed[0].event.type).toBe("topped_up");

    const cancelledInst = instance({ status: "Cancelled" });
    const cancelled = subscriptionNotificationIntents(
      preset, cancelledInst, at(1_105n), at(1_106n, cancelledInst));
    expect(cancelled[0].kind).toBe("subscription_cancelled");
    expect(cancelled[0].event.type).toBe("cancel");
  });
});
