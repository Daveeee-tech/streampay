import { streamedAmountAt, type RateSegmentSnapshot } from "./accrual.ts";

export type VestingKind = "cliff_linear" | "graded" | "stepped_tranche";

export const VESTING_BPS_DENOMINATOR = 10_000n;
export const MAX_VESTING_SEGMENTS = 32;

export interface VestingScheduleDescriptor {
  kind: VestingKind;
  cliffSeconds: number;
  stepCount: number;
  intervalSeconds: number;
  cliffWeightBps: number;
  trancheWeights: number[];
}

export function validateVestingDescriptor(
  duration: number,
  desc: VestingScheduleDescriptor
): string | null {
  if (!Number.isInteger(duration) || duration <= 0) {
    return "Duration must be a positive integer.";
  }
  if (desc.cliffSeconds < 0 || !Number.isInteger(desc.cliffSeconds)) {
    return "Cliff seconds must be a non-negative integer.";
  }

  switch (desc.kind) {
    case "cliff_linear": {
      if (desc.cliffSeconds <= 0 || desc.cliffSeconds >= duration) {
        return "CliffLinear requires 0 < cliffSeconds < duration.";
      }
      if (
        !Number.isInteger(desc.cliffWeightBps) ||
        desc.cliffWeightBps < 0 ||
        desc.cliffWeightBps > 10_000
      ) {
        return "cliffWeightBps must be between 0 and 10000.";
      }
      return null;
    }
    case "graded": {
      if (
        !Number.isInteger(desc.stepCount) ||
        desc.stepCount < 2 ||
        desc.stepCount > MAX_VESTING_SEGMENTS
      ) {
        return `Graded requires 2 <= stepCount <= ${MAX_VESTING_SEGMENTS}.`;
      }
      if (!Number.isInteger(desc.intervalSeconds) || desc.intervalSeconds <= 0) {
        return "Graded requires intervalSeconds > 0.";
      }
      if (desc.cliffSeconds + desc.stepCount * desc.intervalSeconds !== duration) {
        return "Graded requires cliffSeconds + stepCount * intervalSeconds === duration.";
      }
      return null;
    }
    case "stepped_tranche": {
      const n = desc.trancheWeights.length;
      if (n === 0 || n > MAX_VESTING_SEGMENTS || desc.cliffSeconds >= duration) {
        return `SteppedTranche requires 1 <= tranches <= ${MAX_VESTING_SEGMENTS} and cliffSeconds < duration.`;
      }
      const span = duration - desc.cliffSeconds;
      if (desc.intervalSeconds > 0 && n * desc.intervalSeconds !== span) {
        return "SteppedTranche requires tranches * intervalSeconds === duration - cliffSeconds.";
      }
      if (desc.intervalSeconds === 0 && span < n) {
        return "Duration after cliff is too short for the number of tranches.";
      }
      let sum = 0;
      for (const w of desc.trancheWeights) {
        if (!Number.isInteger(w) || w <= 0) {
          return "All tranche weights must be positive integers.";
        }
        sum += w;
      }
      if (sum !== 10_000) {
        return `Tranche weights must sum to 10000 bps (got ${sum}).`;
      }
      return null;
    }
  }
}

/**
 * Expands a VestingScheduleDescriptor into contract-exact RateSegmentSnapshots
 * in BigInt base units. The last tranche absorbs any integer division remainder.
 */
export function buildVestingSegments(
  deposit: bigint,
  startTime: number,
  duration: number,
  desc: VestingScheduleDescriptor
): RateSegmentSnapshot[] {
  if (deposit <= 0n) {
    throw new Error("Deposit must be positive.");
  }
  const err = validateVestingDescriptor(duration, desc);
  if (err) {
    throw new Error(err);
  }

  const endTime = startTime + duration;
  const segments: RateSegmentSnapshot[] = [];

  if (desc.kind === "cliff_linear") {
    const cliffAt = startTime + desc.cliffSeconds;
    const cliffAlloc = (deposit * BigInt(desc.cliffWeightBps)) / VESTING_BPS_DENOMINATOR;
    const tailAlloc = deposit - cliffAlloc;
    if (cliffAlloc > 0n) {
      segments.push({
        startTime: Math.max(0, cliffAt - 1),
        endTime: cliffAt,
        allocation: cliffAlloc,
        basisSeconds: 1,
      });
    }
    if (tailAlloc > 0n) {
      segments.push({
        startTime: cliffAt,
        endTime,
        allocation: tailAlloc,
        basisSeconds: duration - desc.cliffSeconds,
      });
    }
  } else if (desc.kind === "graded") {
    const n = desc.stepCount;
    const perStep = deposit / BigInt(n);
    let allocated = 0n;
    for (let i = 0; i < n; i++) {
      const alloc = i + 1 === n ? deposit - allocated : perStep;
      allocated += alloc;
      const tEnd = startTime + desc.cliffSeconds + (i + 1) * desc.intervalSeconds;
      segments.push({
        startTime: Math.max(0, tEnd - 1),
        endTime: tEnd,
        allocation: alloc,
        basisSeconds: 1,
      });
    }
  } else {
    const n = desc.trancheWeights.length;
    const span = duration - desc.cliffSeconds;
    const stepDur = desc.intervalSeconds > 0 ? desc.intervalSeconds : Math.floor(span / n);
    let allocated = 0n;
    for (let i = 0; i < n; i++) {
      const w = desc.trancheWeights[i];
      const alloc =
        i + 1 === n
          ? deposit - allocated
          : (deposit * BigInt(w)) / VESTING_BPS_DENOMINATOR;
      allocated += alloc;
      const tEnd =
        i + 1 === n ? endTime : startTime + desc.cliffSeconds + (i + 1) * stepDur;
      segments.push({
        startTime: Math.max(0, tEnd - 1),
        endTime: tEnd,
        allocation: alloc,
        basisSeconds: 1,
      });
    }
  }

  return segments;
}

export function computeVestingReleaseAt(
  deposit: bigint,
  startTime: number,
  duration: number,
  desc: VestingScheduleDescriptor,
  timestamp: number
): bigint {
  const segments = buildVestingSegments(deposit, startTime, duration, desc);
  return streamedAmountAt(
    {
      deposit,
      withdrawn: 0n,
      startTime,
      endTime: startTime + duration,
      status: "Active",
      segments,
    },
    BigInt(timestamp)
  );
}

export const VESTING_PRESETS: Array<{
  id: string;
  label: string;
  duration: number;
  descriptor: VestingScheduleDescriptor;
}> = [
  {
    id: "cliff_linear_25",
    label: "Cliff + Linear (25% cliff)",
    duration: 3600,
    descriptor: {
      kind: "cliff_linear",
      cliffSeconds: 900,
      stepCount: 0,
      intervalSeconds: 0,
      cliffWeightBps: 2500,
      trancheWeights: [],
    },
  },
  {
    id: "graded_4_steps",
    label: "Graded (4 equal steps)",
    duration: 3600,
    descriptor: {
      kind: "graded",
      cliffSeconds: 0,
      stepCount: 4,
      intervalSeconds: 900,
      cliffWeightBps: 0,
      trancheWeights: [],
    },
  },
  {
    id: "stepped_backloaded",
    label: "Stepped Tranche (10/20/30/40%)",
    duration: 3600,
    descriptor: {
      kind: "stepped_tranche",
      cliffSeconds: 0,
      stepCount: 0,
      intervalSeconds: 900,
      cliffWeightBps: 0,
      trancheWeights: [1000, 2000, 3000, 4000],
    },
  },
];
