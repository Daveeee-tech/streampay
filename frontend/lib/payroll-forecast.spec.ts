import { describe, expect, it } from "vitest";
import {
  MAX_FORECAST_BUCKETS, applyScenario, exportForecastCsv, forecastPayroll,
  shortfallAlertKey, shouldFireAlert,
  type ForecastInput, type ForecastStream,
} from "./payroll-forecast";

const DAY = 86_400;
const T0 = 20_000 * DAY; // 1_728_000_000
const stream = (over: Partial<ForecastStream> = {}): ForecastStream => ({
  id: "s1", assetId: "XLM", deposit: 700n, // 100/day over 7 days
  startTime: T0, endTime: T0 + 7 * DAY, status: "Active", department: "eng", ...over,
});

describe("forecastPayroll", () => {
  it("projects hand-verified daily buckets, cumulative, runway and shortfall", () => {
    // s1: 100/day x7. Intent: 300 over days 3-5 => 100/day in buckets 2,3,4.
    // Planned add: 200 over days 6-7 => 100/day in buckets 5,6.
    // Buckets: 100,100,200,200,200,200,200 (total 1200). Balance 550, refill
    // 100 weekly from T0 (next at T0+7d, last bucket): cumulative
    // 100,200,400,600 -> first exceeds 550 at bucket 3 end (T0+4d).
    const forecast = forecastPayroll({
      asOf: T0, horizonDays: 7, granularity: "daily", streams: [stream()],
      intents: [{ id: "i1", assetId: "XLM", deposit: 300n, startTime: T0 + 2 * DAY, durationSeconds: 3 * DAY }],
      plannedChanges: [{ kind: "add", id: "p1", assetId: "XLM", deposit: 200n, startTime: T0 + 5 * DAY, durationSeconds: 2 * DAY }],
      refills: [{ assetId: "XLM", amountPerPeriod: 100n, periodSeconds: 7 * DAY, startsAt: T0 }],
      balances: { XLM: 550n }, alertHorizonDays: 7,
    });
    expect(forecast.isProjection).toBe(true);
    expect(forecast.label).toBe("baseline");
    expect(forecast.assumptions.join(" ")).toContain(`as of ${T0}`);
    const xlm = forecast.byAsset[0];
    expect(xlm.buckets.map((b) => b.obligation)).toEqual([100n, 100n, 200n, 200n, 200n, 200n, 200n]);
    expect(xlm.buckets.map((b) => b.cumulative)).toEqual([100n, 200n, 400n, 600n, 800n, 1000n, 1200n]);
    expect(xlm.totalObligation).toBe(1200n);
    expect(xlm.totalRefills).toBe(100n);
    expect(xlm.runwayAt).toBe(T0 + 4 * DAY);
    expect(xlm.shortfallAt).toBe(T0 + 4 * DAY);
    expect(xlm.buckets[3].available).toBe(-50n);
    expect(xlm.buckets[3].shortfall).toBe(50n);
    expect(xlm.alert.shouldAlert).toBe(true);
  });

  it("keeps assets separate and never sums them (incl. CSV)", () => {
    const forecast = forecastPayroll({
      asOf: T0, horizonDays: 7, granularity: "weekly",
      streams: [stream(), stream({ id: "s2", assetId: "USDC", deposit: 70n })],
      balances: { XLM: 700n, USDC: 1000n },
    });
    expect(forecast.byAsset.map((a) => [a.assetId, a.totalObligation, a.runwayAt])).toEqual([
      ["USDC", 70n, null], ["XLM", 700n, null],
    ]);
    const csv = exportForecastCsv(forecast);
    expect(csv).toContain("# Payroll cash-flow forecast (projection");
    expect(csv).toContain(`# As of: ${T0} (`);
    expect(csv).toContain("# Assumption:");
    expect(csv).toContain(`USDC,${T0},${T0 + 7 * DAY},`);
    expect(csv).toContain(",70,70,0,0,1000,930,0");
    expect(csv).toContain(",700,700,0,0,700,0,0");
    expect(csv).not.toContain("770"); // no cross-asset total anywhere
    expect(csv.trim().split("\n").filter((l) => !l.startsWith("#"))).toHaveLength(3);
  });

  it("excludes expired and executed intents with notes, and non-active streams", () => {
    const forecast = forecastPayroll({
      asOf: T0, horizonDays: 7, granularity: "daily",
      streams: [stream(), stream({ id: "dead", deposit: 9999n, status: "Cancelled" })],
      intents: [
        { id: "stale", assetId: "XLM", deposit: 999n, startTime: T0 + DAY, durationSeconds: DAY, expiresAt: T0 },
        { id: "done", assetId: "XLM", deposit: 999n, startTime: T0 + DAY, durationSeconds: DAY, executed: true },
        { id: "live", assetId: "XLM", deposit: 70n, startTime: T0, durationSeconds: 7 * DAY, expiresAt: T0 + DAY },
      ],
      balances: { XLM: 10_000n },
    });
    expect(forecast.byAsset[0].totalObligation).toBe(770n); // 700 + 70 only
    expect(forecast.notes.join("\n")).toContain("Scheduled intent stale excluded: expired");
    expect(forecast.notes.join("\n")).toContain("Scheduled intent done excluded: already executed");
    expect(forecast.notes.join("\n")).toContain("Stream dead excluded");
  });

  it("respects refill caps (cap binding mid-horizon)", () => {
    // 100/day outflow, balance 0, refill 100/day from T0+1d capped at 250:
    // refills 100,100,50,0,0,0,0; cumulative passes refills in bucket 2
    // (300 > 250) -> shortfall at T0+3d.
    const forecast = forecastPayroll({
      asOf: T0, horizonDays: 7, granularity: "daily", streams: [stream()],
      refills: [{ assetId: "XLM", amountPerPeriod: 100n, periodSeconds: DAY, capTotal: 250n, startsAt: T0 + DAY }],
      balances: { XLM: 0n },
    });
    const xlm = forecast.byAsset[0];
    expect(xlm.buckets.map((b) => b.refill)).toEqual([100n, 100n, 50n, 0n, 0n, 0n, 0n]);
    expect(xlm.totalRefills).toBe(250n);
    expect(xlm.shortfallAt).toBe(T0 + 3 * DAY);
  });

  it("applies planned remove and rate-change at their effective times", () => {
    const base = { asOf: T0, horizonDays: 7, granularity: "daily" as const,
      streams: [stream()], balances: { XLM: 10_000n } };
    const removed = forecastPayroll({ ...base,
      plannedChanges: [{ kind: "remove", streamId: "s1", effectiveAt: T0 + 3 * DAY }] });
    expect(removed.byAsset[0].buckets.map((b) => b.obligation))
      .toEqual([100n, 100n, 100n, 0n, 0n, 0n, 0n]);
    // Rate change at T0+2d: 200 earned at old rate, remaining 1200 of the new
    // 1400 total over 5 days => 240/day in buckets 2..6, total 1400.
    const raised = forecastPayroll({ ...base,
      plannedChanges: [{ kind: "rate-change", streamId: "s1", newDeposit: 1400n, effectiveAt: T0 + 2 * DAY }] });
    expect(raised.byAsset[0].buckets.map((b) => b.obligation))
      .toEqual([100n, 100n, 240n, 240n, 240n, 240n, 240n]);
    expect(raised.byAsset[0].totalObligation).toBe(1400n);
  });

  it("bounds long horizons by aggregating buckets", () => {
    const forecast = forecastPayroll({ asOf: T0, horizonDays: 3650, granularity: "daily",
      streams: [stream()], balances: { XLM: 700n } });
    expect(forecast.aggregated).toBe(true);
    expect(forecast.bucketSeconds).toBe(15 * DAY); // ceil(3650/260) = 15
    expect(forecast.byAsset[0].buckets.length).toBeLessThanOrEqual(MAX_FORECAST_BUCKETS);
    expect(forecast.byAsset[0].totalObligation).toBe(700n);
    expect(forecast.notes.join(" ")).toContain("aggregated");
  });

  it("rejects JS-number money and invalid horizons", () => {
    expect(() => forecastPayroll({ asOf: T0, horizonDays: 7, granularity: "daily",
      balances: { XLM: 100 as unknown as bigint } })).toThrow(TypeError);
    expect(() => forecastPayroll({ asOf: T0, horizonDays: 0, granularity: "daily" }))
      .toThrow(RangeError);
  });
});

describe("shortfall alerts", () => {
  const input = (alertHorizonDays: number): ForecastInput => ({
    asOf: T0, horizonDays: 7, granularity: "daily",
    streams: [stream()], balances: { XLM: 550n }, alertHorizonDays,
  }); // shortfall at T0+6d (cumulative 600 > 550 in bucket 5)

  it("fires only inside the configured horizon and dedupes by key", () => {
    const near = forecastPayroll(input(7)).byAsset[0];
    expect(near.shortfallAt).toBe(T0 + 6 * DAY);
    expect(near.alert.dedupeKey).toBe(shortfallAlertKey("XLM", T0 + 6 * DAY, 7));
    expect(shouldFireAlert(near, [])).toBe(true);
    expect(shouldFireAlert(near, [near.alert.dedupeKey!])).toBe(false);
    expect(shouldFireAlert(forecastPayroll(input(7)), [near.alert.dedupeKey!])).toBe(false);
    const far = forecastPayroll(input(3)).byAsset[0];
    expect(far.shortfallAt).toBe(T0 + 6 * DAY);
    expect(far.alert.shouldAlert).toBe(false);
    expect(far.alert.dedupeKey).toBeNull();
    expect(shouldFireAlert(far, [])).toBe(false);
    expect(shortfallAlertKey("XLM", null, 7)).toBeNull();
  });
});

describe("applyScenario", () => {
  it("deltas pause-department + rate change + add vs baseline, input unmutated", () => {
    // Baseline: eng 700 + ops 350 = 1050. Scenario: pause ops (-350),
    // s1 rate 700 -> 1400 (+700), add s3 70 => 1470. Delta +420.
    const input: ForecastInput = {
      asOf: T0, horizonDays: 7, granularity: "daily",
      streams: [stream(), stream({ id: "s2", deposit: 350n, department: "ops" })],
      balances: { XLM: 1000n },
    };
    const snapshot = JSON.stringify(input, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
    Object.freeze(input);
    input.streams!.forEach((s) => Object.freeze(s));
    Object.freeze(input.streams);
    Object.freeze(input.balances);
    const result = applyScenario(input, {
      label: "what-if: pause ops, raise eng", pauseDepartments: ["ops"],
      rateChanges: [{ streamId: "s1", newDeposit: 1400n }],
      addStreams: [stream({ id: "s3", deposit: 70n })],
    });
    expect(result.isProjection).toBe(true);
    expect(result.scenario.label).toBe("what-if: pause ops, raise eng");
    expect(result.baseline.byAsset[0].totalObligation).toBe(1050n);
    expect(result.scenario.byAsset[0].totalObligation).toBe(1470n);
    expect(result.deltaByAsset).toEqual([{
      assetId: "XLM", baselineTotalObligation: 1050n, scenarioTotalObligation: 1470n,
      totalObligationDelta: 420n,
      baselineRunwayAt: T0 + 7 * DAY, // 1050 > 1000 only in final bucket
      scenarioRunwayAt: T0 + 5 * DAY, // 210/day: cumulative 1050 > 1000 in bucket 4
      runwayDeltaSeconds: -2 * DAY,
    }]);
    expect(JSON.stringify(input, (_, v) => (typeof v === "bigint" ? `${v}n` : v))).toBe(snapshot);
  });

  it("removing headcount lowers the projection; unknown ids are noted", () => {
    const result = applyScenario(
      { asOf: T0, horizonDays: 7, granularity: "weekly",
        streams: [stream(), stream({ id: "s2", deposit: 350n })],
        balances: { XLM: 10_000n } },
      { removeStreamIds: ["s2", "ghost"] },
    );
    expect(result.deltaByAsset[0].totalObligationDelta).toBe(-350n);
    expect(result.deltaByAsset[0].runwayDeltaSeconds).toBeNull();
    expect(result.scenario.notes.join(" ")).toContain("stream ghost not found");
  });
});

describe("unknown balance", () => {
  it("projects obligation but claims no runway without a balance", () => {
    const f = forecastPayroll({ asOf: T0, horizonDays: 7, granularity: "daily", streams: [stream()] });
    expect(f.byAsset[0].balance).toBeNull();
    expect(f.byAsset[0].runwayAt).toBeNull();
    expect(f.byAsset[0].totalObligation).toBe(700n);
    expect(exportForecastCsv(f)).toContain("unknown");
  });
});
