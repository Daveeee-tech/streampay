import { describe, expect, it } from "vitest";
import {
  buildInstantiationPayload,
  cloneTemplate,
  validateDraftForSubmit,
  withOverrides,
  type ApprovedTemplate,
} from "./template-clone.ts";

const RECIPIENT = `G${"A".repeat(55)}`;
const OTHER_RECIPIENT = `C${"B".repeat(55)}`;
const TOKEN = `C${"T".repeat(55)}`;
const template: ApprovedTemplate = {
  id: 42, version: 3, token: TOKEN, durationSeconds: 86_400n,
  cancelable: false, useOracle: false, minDeposit: 86_400n,
  maxDeposit: 864_000_000n, defaultDeposit: 172_801n,
  defaultRecipient: RECIPIENT, defaultStartTime: 1_800_000_000n,
};

function draftFor(source: ApprovedTemplate, deposit: bigint) {
  return withOverrides(cloneTemplate(source, { mode: "clone" }), { deposit }).draft;
}

function snapshotPayload(draft: ReturnType<typeof cloneTemplate>) {
  const p = buildInstantiationPayload(draft);
  return {
    templateId: p.templateId,
    templateVersion: p.templateVersion,
    token: p.token,
    deposit: p.deposit.toString(),
    recipient: p.recipient,
    startTime: p.startTime?.toString() ?? null,
    endTime: p.endTime?.toString() ?? null,
    durationSeconds: p.durationSeconds.toString(),
    cancelable: p.cancelable,
    useOracle: p.useOracle,
    ratePerSecond: p.ratePerSecond.toString(),
    rateRemainder: p.rateRemainder.toString(),
  };
}

describe("template instantiation argument snapshots", () => {
  it("pins the complete fixed-duration payload with deterministic inputs", () => {
    expect(snapshotPayload(draftFor(template, 172_801n))).toEqual({
      templateId: 42, templateVersion: 3, token: TOKEN, deposit: "172801",
      recipient: RECIPIENT, startTime: "1800000000", endTime: "1800086400",
      durationSeconds: "86400", cancelable: false, useOracle: false,
      ratePerSecond: "2", rateRemainder: "1",
    });
  });

  it("pins oracle-enabled payloads and preserves the selected version", () => {
    const oracle = { ...template, id: 43, version: 2, useOracle: true };
    expect(snapshotPayload(draftFor(oracle, 172_801n))).toEqual({
      templateId: 43, templateVersion: 2, token: TOKEN, deposit: "172801",
      recipient: RECIPIENT, startTime: "1800000000", endTime: "1800086400",
      durationSeconds: "86400", cancelable: false, useOracle: true,
      ratePerSecond: "2", rateRemainder: "1",
    });
  });

  it("pins cancelable and non-cancelable variants", () => {
    const cancelable = snapshotPayload(draftFor({ ...template, cancelable: true }, 172_801n));
    const nonCancelable = snapshotPayload(draftFor({ ...template, cancelable: false }, 172_801n));
    expect(cancelable).toEqual({ ...snapshotPayload(draftFor(template, 172_801n)), cancelable: true });
    expect(nonCancelable).toEqual(snapshotPayload(draftFor(template, 172_801n)));
  });

  it("accepts exact inclusive minimum and maximum deposits", () => {
    expect(snapshotPayload(draftFor(template, template.minDeposit))).toEqual({
      templateId: 42, templateVersion: 3, token: TOKEN, deposit: "86400",
      recipient: RECIPIENT, startTime: "1800000000", endTime: "1800086400",
      durationSeconds: "86400", cancelable: false, useOracle: false,
      ratePerSecond: "1", rateRemainder: "0",
    });
    expect(snapshotPayload(draftFor(template, template.maxDeposit))).toEqual({
      templateId: 42, templateVersion: 3, token: TOKEN, deposit: "864000000",
      recipient: RECIPIENT, startTime: "1800000000", endTime: "1800086400",
      durationSeconds: "86400", cancelable: false, useOracle: false,
      ratePerSecond: "10000", rateRemainder: "0",
    });
  });

  it.each([
    ["one unit below minimum", template.minDeposit - 1n],
    ["one unit above maximum", template.maxDeposit + 1n],
  ])("rejects %s and reports the inclusive bounds", (_name, deposit) => {
    const result = withOverrides(cloneTemplate(template, { mode: "clone" }), { deposit });
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({
      field: "deposit", code: "DEPOSIT_OUT_OF_BOUNDS",
      message: expect.stringContaining("86400..=864000000"),
    })]);
    expect(result.draft.overrides.deposit).toBeUndefined();
  });

  it("preserves deposits above Number.MAX_SAFE_INTEGER without float conversion", () => {
    const large = 9_007_199_254_740_993n;
    const source = { ...template, minDeposit: large, maxDeposit: large, defaultDeposit: large };
    const payload = buildInstantiationPayload(cloneTemplate(source, { mode: "clone" }));
    expect(payload.deposit).toBe(large);
    expect(payload.ratePerSecond).toBe(104_249_991_374n);
    expect(payload.rateRemainder).toBe(27_393n);
    expect(snapshotPayload(cloneTemplate(source, { mode: "clone" })).deposit)
      .toBe("9007199254740993");
  });

  it("rejects zero/negative duration and a minimum deposit that floors to zero", () => {
    expect(() => cloneTemplate({ ...template, durationSeconds: 0n }, { mode: "clone" }))
      .toThrow(/duration must be > 0/);
    expect(() => cloneTemplate({ ...template, durationSeconds: -1n }, { mode: "clone" }))
      .toThrow(/duration must be > 0/);
    const zeroRate = cloneTemplate({
      ...template, durationSeconds: 100n, minDeposit: 1n, maxDeposit: 99n,
      defaultDeposit: 1n,
    }, { mode: "clone" });
    const result = withOverrides(zeroRate, { deposit: 1n });
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({
      field: "deposit", code: "RATE_ZERO",
    })]);
  });

  it("pins recipient and start-time overrides in the complete payload", () => {
    const draft = withOverrides(cloneTemplate(template, { mode: "clone" }), {
      deposit: 200_000n, recipient: OTHER_RECIPIENT, startTime: 1_800_000_123n,
    }).draft;
    expect(snapshotPayload(draft)).toEqual({
      templateId: 42, templateVersion: 3, token: TOKEN, deposit: "200000",
      recipient: OTHER_RECIPIENT, startTime: "1800000123", endTime: "1800086523",
      durationSeconds: "86400", cancelable: false, useOracle: false,
      ratePerSecond: "2", rateRemainder: "27200",
    });
  });
});
