import { describe, expect, it } from "vitest";

import fixture from "./__fixtures__/template-preflight.json";
import type { StreamPolicyView } from "./stream-types";
import {
  buildPreflightReport,
  resolvePolicySource,
  simulateTemplate,
  validateTemplatePreflight,
  type PolicyInput,
  type TemplateProposal,
} from "./template-preflight";

interface FixtureCase {
  name: string;
  proposal: Record<string, string>;
  policy?: Partial<StreamPolicyView> | null;
  assetAllowed?: boolean;
  policyUnavailable?: boolean;
  verdict: string;
  failingRules: string[];
}

function proposal(overrides: Record<string, string>): TemplateProposal {
  const base = fixture.baseProposal;
  return {
    token: overrides.token ?? base.token,
    durationSeconds: BigInt(overrides.durationSeconds ?? base.durationSeconds),
    cancelable: true,
    minDeposit: BigInt(overrides.minDeposit ?? base.minDeposit),
    maxDeposit: BigInt(overrides.maxDeposit ?? base.maxDeposit),
    ...(overrides.instantiationDeposit
      ? { instantiationDeposit: BigInt(overrides.instantiationDeposit) }
      : {}),
  };
}

function policyInput(testCase: FixtureCase): PolicyInput {
  if (testCase.policyUnavailable) {
    return { status: "unavailable", reason: "RPC unreachable (fixture)" };
  }
  return {
    status: "loaded",
    policy:
      testCase.policy === null
        ? null
        : { ...fixture.basePolicy, ...testCase.policy },
    assetAllowed: testCase.assetAllowed ?? true,
    source: "token",
    fetchedAt: "2026-01-01T00:00:00Z",
  };
}

describe("template preflight fixture matrix", () => {
  for (const testCase of fixture.cases as FixtureCase[]) {
    it(testCase.name, () => {
      const result = validateTemplatePreflight(
        proposal(testCase.proposal),
        policyInput(testCase)
      );
      expect(result.verdict).toBe(testCase.verdict);
      expect(result.verified).toBe(testCase.verdict === "pass");
      const failing = result.rules
        .filter((r) => r.status === "fail")
        .map((r) => r.id)
        .sort();
      expect(failing).toEqual([...testCase.failingRules].sort());
      // Every failure names the exact bound violated.
      for (const failed of result.rules.filter((r) => r.status === "fail")) {
        expect(failed.bound).not.toBe("");
        expect(failed.message).not.toBe("");
      }
    });
  }

  it("unreachable policy yields explicit unverified, not a pass", () => {
    const result = validateTemplatePreflight(proposal({}), {
      status: "unavailable",
      reason: "RPC timeout",
    });
    expect(result.verdict).toBe("unverified");
    expect(result.verified).toBe(false);
    expect(
      result.rules.filter((r) => r.status === "unverified").length
    ).toBeGreaterThan(0);
    expect(result.rules.every((r) => r.status !== "fail")).toBe(true);
  });

  it("token-specific policy source is carried into the report", () => {
    const report = buildPreflightReport(
      proposal({}),
      policyInput({ name: "", proposal: {}, verdict: "pass", failingRules: [] }),
      [],
      "2026-01-01T00:00:00Z"
    );
    expect(report.policy).toMatchObject({ status: "loaded", source: "token" });
    expect(report.indicative).toBe(true);
    expect(() => JSON.stringify(report)).not.toThrow();
  });

  it("policy source: global default is not mislabelled token-specific", () => {
    const global = { ...fixture.basePolicy };
    // Effective policy identical to the global default: the token fell
    // back to the global policy, so the source is "global".
    expect(resolvePolicySource({ ...global }, global)).toBe("global");
    // Bounds differing from the global default can only be token-specific.
    expect(
      resolvePolicySource({ ...global, minDeposit: "999999" }, global)
    ).toBe("token");
    // A policy with no global default set is token-specific.
    expect(resolvePolicySource({ ...global }, null)).toBe("token");
    // No effective policy at all.
    expect(resolvePolicySource(null, null)).toBe("none");

    const report = buildPreflightReport(
      proposal({}),
      {
        status: "loaded",
        policy: { ...global },
        assetAllowed: true,
        source: resolvePolicySource({ ...global }, global),
        fetchedAt: "2026-01-01T00:00:00Z",
      },
      [],
      "2026-01-01T00:00:00Z"
    );
    expect(report.policy).toMatchObject({ status: "loaded", source: "global" });
  });
});

describe("template simulator contract fixtures", () => {
  it("accrued/withdrawable/refundable match the contract formula", () => {
    const points = simulateTemplate(
      proposal({}),
      BigInt(fixture.simulation.startTime),
      fixture.simulation.points.map((p) => BigInt(p.at)),
      BigInt(fixture.simulation.withdrawn)
    );
    points.forEach((point, i) => {
      const expected = fixture.simulation.points[i]!;
      expect(point.status).toBe("ok");
      expect(String(point.accrued)).toBe(expected.accrued);
      expect(String(point.withdrawable)).toBe(expected.withdrawable);
      expect(String(point.recipientOnCancel)).toBe(expected.withdrawable);
      expect(String(point.refundableOnCancel)).toBe(expected.refundableOnCancel);
      // Conservation: accrued + refund == deposit, and the recipient's
      // cancel share is accrued-minus-withdrawn (floored at zero).
      expect(point.accrued! + point.refundableOnCancel!).toBe(360000n);
    });
  });

  it("floor division: deposit not divisible by duration", () => {
    const [point] = simulateTemplate(
      proposal({ minDeposit: "1000", maxDeposit: "1000", durationSeconds: "3" }),
      0n,
      [1n]
    );
    expect(point!.status).toBe("ok");
    expect(point!.accrued).toBe(333n);
    expect(point!.refundableOnCancel).toBe(667n);
  });

  it("math overflow mid-stream is unverified, never the full deposit", () => {
    // deposit * elapsed overflows u128 well before the stream ends:
    // onchain this is a MathOverflow rejection, not a full payout.
    const deposit = (1n << 127n).toString();
    const overflowProposal = proposal({
      minDeposit: deposit,
      maxDeposit: deposit,
      durationSeconds: "3600",
    });
    const [point] = simulateTemplate(overflowProposal, 1000n, [2800n]);
    expect(point!.elapsedSeconds).toBe(1800n); // mid-stream
    expect(point!.status).toBe("unverified");
    expect(point!.error).toContain("MathOverflow");
    expect(point!.accrued).toBeNull();
    expect(point!.withdrawable).toBeNull();
    expect(point!.recipientOnCancel).toBeNull();
    expect(point!.refundableOnCancel).toBeNull();

    const report = buildPreflightReport(
      overflowProposal,
      { status: "unavailable", reason: "RPC timeout" },
      [point!],
      "2026-01-01T00:00:00Z"
    );
    expect(report.simulation[0]).toMatchObject({
      status: "unverified",
      accrued: null,
      withdrawable: null,
      recipientOnCancel: null,
      refundableOnCancel: null,
    });
    expect(report.simulation[0]!.error).toContain("MathOverflow");
    expect(() => JSON.stringify(report)).not.toThrow();
  });
});
