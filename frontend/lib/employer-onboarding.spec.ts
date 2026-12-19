import { describe, expect, it } from "vitest";
import {
  STREAM_PRESETS,
  evaluateEmployerOnboarding,
  type EmployerOnboardingInput,
} from "./employer-onboarding";

const empty: EmployerOnboardingInput = {
  address: "GEMPLOYER",
  loading: false,
  loadError: false,
  outgoingCount: 0,
  incomingCount: 0,
  networkMismatch: false,
  dismissed: false,
  retired: false,
};

describe("evaluateEmployerOnboarding", () => {
  it("shows for a connected wallet with zero streams", () => {
    const result = evaluateEmployerOnboarding(empty);
    expect(result.visible).toBe(true);
    expect(result.checklist).toEqual({
      walletConnected: true,
      networkCorrect: true,
      firstStreamCreated: false,
    });
  });

  it("hides while loading, on RPC error, and when disconnected", () => {
    expect(evaluateEmployerOnboarding({ ...empty, loading: true }).visible).toBe(false);
    expect(evaluateEmployerOnboarding({ ...empty, loadError: true }).visible).toBe(false);
    expect(evaluateEmployerOnboarding({ ...empty, address: null }).visible).toBe(false);
  });

  it("hides once a stream exists and when dismissed or retired", () => {
    expect(evaluateEmployerOnboarding({ ...empty, outgoingCount: 1 }).visible).toBe(false);
    expect(evaluateEmployerOnboarding({ ...empty, dismissed: true }).visible).toBe(false);
    // Dismissed, created, then cancelled the only stream: retired wins.
    expect(
      evaluateEmployerOnboarding({ ...empty, dismissed: true, retired: true }).visible
    ).toBe(false);
  });

  it("does not mislabel a pure recipient as a first-time employer", () => {
    expect(evaluateEmployerOnboarding({ ...empty, incomingCount: 2 }).visible).toBe(false);
  });

  it("checklist tracks the wrong-network case", () => {
    const result = evaluateEmployerOnboarding({ ...empty, networkMismatch: true });
    expect(result.visible).toBe(true);
    expect(result.checklist.networkCorrect).toBe(false);
    expect(result.checklist.walletConnected).toBe(true);
  });
});

describe("STREAM_PRESETS", () => {
  it("prefills only cadence/duration/cancelable — never amount or recipient", () => {
    expect(STREAM_PRESETS.map((p) => p.id)).toEqual([
      "monthly-salary",
      "weekly-contractor",
      "vesting",
    ]);
    for (const preset of STREAM_PRESETS) {
      expect(Object.keys(preset).sort()).toEqual(["cancelable", "days", "id"]);
      expect(Number(preset.days)).toBeGreaterThan(0);
    }
    expect(STREAM_PRESETS.find((p) => p.id === "vesting")?.cancelable).toBe(false);
  });
});
