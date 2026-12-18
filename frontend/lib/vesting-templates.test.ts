import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildVestingSegments,
  computeVestingReleaseAt,
  validateVestingDescriptor,
} from "./vesting-templates.ts";

describe("vesting-templates", () => {
  it("computes cliff-then-linear release in exact base units", () => {
    const desc = {
      kind: "cliff_linear" as const,
      cliffSeconds: 20,
      stepCount: 0,
      intervalSeconds: 0,
      cliffWeightBps: 2500,
      trancheWeights: [],
    };
    assert.equal(computeVestingReleaseAt(1000n, 1000, 100, desc, 1019), 0n);
    assert.equal(computeVestingReleaseAt(1000n, 1000, 100, desc, 1020), 250n);
    assert.equal(computeVestingReleaseAt(1000n, 1000, 100, desc, 1060), 625n);
    assert.equal(computeVestingReleaseAt(1000n, 1000, 100, desc, 1100), 1000n);
  });

  it("absorbs integer remainder in the last tranche for graded vesting", () => {
    const desc = {
      kind: "graded" as const,
      cliffSeconds: 0,
      stepCount: 3,
      intervalSeconds: 10,
      cliffWeightBps: 0,
      trancheWeights: [],
    };
    const segs = buildVestingSegments(100n, 1000, 30, desc);
    assert.deepEqual(
      segs.map((s) => s.allocation),
      [33n, 33n, 34n]
    );
    assert.equal(computeVestingReleaseAt(100n, 1000, 30, desc, 1030), 100n);
  });

  it("rejects stepped tranche weights not summing to 10000 bps", () => {
    const err = validateVestingDescriptor(30, {
      kind: "stepped_tranche",
      cliffSeconds: 0,
      stepCount: 0,
      intervalSeconds: 10,
      cliffWeightBps: 0,
      trancheWeights: [3000, 3000, 3000],
    });
    assert.ok(err !== null);
  });
});
