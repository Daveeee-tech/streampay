/**
 * Employer payroll cash-flow forecast (issue #786).
 *
 * Pure, deterministic projection of accrual outflow per asset from active
 * streams, scheduled intents, planned roster/run changes, and refill rules,
 * compared against funding balances to derive runway / shortfall dates.
 * Money is always `bigint` smallest units; assets are never summed or
 * converted. Bucket obligation is the accrual delta inside the bucket via
 * `computeAccruedAt` (lib/accrual.ts), matching contract accrual math.
 * This is a labelled projection, not a guarantee of future outflow.
 */
import { computeAccruedAt } from "./accrual";

export const MAX_FORECAST_BUCKETS = 260;
const DAY_SECONDS = 86_400;
export type ForecastGranularity = "daily" | "weekly";

export interface ForecastStream {
  id: string; assetId: string; deposit: bigint; // smallest units
  startTime: number; endTime: number; // unix seconds
  status: string; // only "Active" (case-insensitive) is projected
  department?: string;
}
export interface ScheduledIntent {
  id: string; assetId: string; deposit: bigint;
  startTime: number; durationSeconds: number;
  expiresAt?: number; // unexecuted by then => expired, excluded
  executed?: boolean; // already a stream; excluded to avoid double count
  department?: string;
}
export interface RefillRule {
  assetId: string; amountPerPeriod: bigint; periodSeconds: number;
  capTotal?: bigint; // cap on all refills under the rule, incl. past ones
  startsAt: number; // first refill time; then every periodSeconds
}
export type PlannedChange =
  | { kind: "add"; id: string; assetId: string; deposit: bigint;
      startTime: number; durationSeconds: number; department?: string }
  | { kind: "remove"; streamId: string; effectiveAt: number }
  | { kind: "rate-change"; streamId: string; newDeposit: bigint; effectiveAt: number };

export interface ForecastInput {
  asOf: number; // unix seconds; balances are as of this moment
  horizonDays: number;
  granularity: ForecastGranularity;
  streams?: readonly ForecastStream[];
  intents?: readonly ScheduledIntent[];
  refills?: readonly RefillRule[];
  plannedChanges?: readonly PlannedChange[];
  balances?: Readonly<Record<string, bigint>>;
  alertHorizonDays?: number; // shortfalls within this window alert; default 30
  label?: string;
}
export interface ForecastBucket {
  start: number; end: number;
  obligation: bigint; cumulative: bigint;
  refill: bigint; cumulativeRefill: bigint;
  available: bigint; // balance + cumulativeRefill - cumulative
  shortfall: bigint; // max(0, -available)
}
export interface ShortfallAlert {
  shouldAlert: boolean; horizonDays: number;
  dedupeKey: string | null; shortfallAt: number | null;
}
export interface AssetForecast {
  assetId: string; buckets: ForecastBucket[];
  totalObligation: bigint; totalRefills: bigint;
  /** Null = balance not supplied/read; runway/shortfall are then unknown (null), never assumed 0. */
  balance: bigint | null;
  runwayAt: number | null; // end of first bucket exceeding balance+refills
  shortfallAt: number | null; alert: ShortfallAlert;
}
export interface PayrollForecast {
  label: string; isProjection: true; asOf: number; horizonDays: number;
  granularity: ForecastGranularity;
  bucketSeconds: number; // effective width; larger when aggregated
  aggregated: boolean;
  assumptions: string[]; notes: string[]; byAsset: AssetForecast[];
}
export interface ScenarioAdjustments {
  label?: string;
  removeStreamIds?: readonly string[];
  addStreams?: readonly ForecastStream[];
  addIntents?: readonly ScheduledIntent[];
  rateChanges?: readonly { streamId: string; newDeposit: bigint }[];
  pauseDepartments?: readonly string[]; // their streams/intents/adds removed
}
export interface ScenarioResult {
  label: string; isProjection: true;
  baseline: PayrollForecast; scenario: PayrollForecast;
  deltaByAsset: {
    assetId: string;
    baselineTotalObligation: bigint; scenarioTotalObligation: bigint;
    totalObligationDelta: bigint; // scenario - baseline, per asset only
    baselineRunwayAt: number | null; scenarioRunwayAt: number | null;
    runwayDeltaSeconds: number | null; // null unless both runways exist
  }[];
}

// ---------------------------------------------------------------- helpers --
function assertBigint(value: unknown, field: string): asserts value is bigint {
  if (typeof value !== "bigint") throw new TypeError(`${field} must be a bigint (smallest units)`);
  if (value < 0n) throw new RangeError(`${field} must not be negative`);
}
function assertTime(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0)
    throw new RangeError(`${field} must be a non-negative integer (unix seconds)`);
}
const iso = (t: number) => new Date(t * 1000).toISOString();
const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

/** Refills credited by a rule up to and including `t`, respecting its cap. */
function refillsCreditedBy(rule: RefillRule, t: number): bigint {
  if (t < rule.startsAt) return 0n;
  const count = BigInt(Math.floor((t - rule.startsAt) / rule.periodSeconds) + 1);
  const total = count * rule.amountPerPeriod;
  return rule.capTotal !== undefined && total > rule.capTotal ? rule.capTotal : total;
}

/** Effective stream list after intents + planned changes; input untouched. */
function effectiveStreams(input: ForecastInput, notes: string[]): ForecastStream[] {
  const streams: ForecastStream[] = [];
  for (const s of input.streams ?? []) {
    assertBigint(s.deposit, `stream ${s.id} deposit`);
    assertTime(s.startTime, `stream ${s.id} startTime`);
    assertTime(s.endTime, `stream ${s.id} endTime`);
    if (s.endTime <= s.startTime) throw new RangeError(`stream ${s.id} endTime must exceed startTime`);
    if (s.status.toLowerCase() !== "active") {
      notes.push(`Stream ${s.id} excluded: status is ${s.status}, not Active.`);
      continue;
    }
    streams.push({ ...s });
  }
  for (const intent of input.intents ?? []) {
    assertBigint(intent.deposit, `intent ${intent.id} deposit`);
    assertTime(intent.startTime, `intent ${intent.id} startTime`);
    if (!Number.isInteger(intent.durationSeconds) || intent.durationSeconds <= 0)
      throw new RangeError(`intent ${intent.id} durationSeconds must be a positive integer`);
    if (intent.executed) {
      notes.push(`Scheduled intent ${intent.id} excluded: already executed (counted as its stream).`);
      continue;
    }
    if (intent.expiresAt !== undefined &&
        (intent.expiresAt < intent.startTime || intent.expiresAt <= input.asOf)) {
      notes.push(`Scheduled intent ${intent.id} excluded: expired at ${intent.expiresAt} (${iso(intent.expiresAt)}) before execution.`);
      continue;
    }
    streams.push({ id: intent.id, assetId: intent.assetId, deposit: intent.deposit,
      startTime: intent.startTime, endTime: intent.startTime + intent.durationSeconds,
      status: "Active", department: intent.department });
  }
  for (const change of input.plannedChanges ?? []) {
    if (change.kind === "add") {
      assertBigint(change.deposit, `planned change ${change.id} deposit`);
      if (!Number.isInteger(change.durationSeconds) || change.durationSeconds <= 0)
        throw new RangeError(`planned change ${change.id} durationSeconds must be a positive integer`);
      streams.push({ id: change.id, assetId: change.assetId, deposit: change.deposit,
        startTime: change.startTime, endTime: change.startTime + change.durationSeconds,
        status: "Active", department: change.department });
      continue;
    }
    const idx = streams.findIndex((s) => s.id === change.streamId);
    if (idx === -1) {
      notes.push(`Planned ${change.kind} ignored: stream ${change.streamId} not found among projected streams.`);
      continue;
    }
    const s = streams[idx];
    const at = Math.min(Math.max(change.effectiveAt, s.startTime), s.endTime);
    const earned = computeAccruedAt(s.deposit, s.startTime, s.endTime, BigInt(at));
    // Truncate at the old rate up to effectiveAt; nothing accrues after.
    streams[idx] = { ...s, deposit: earned, endTime: Math.max(at, s.startTime + 1) };
    if (change.kind === "rate-change") {
      assertBigint(change.newDeposit, `planned rate-change ${change.streamId} newDeposit`);
      // newDeposit is the new total; the remainder accrues over the rest.
      const remaining = change.newDeposit > earned ? change.newDeposit - earned : 0n;
      if (at < s.endTime && remaining > 0n)
        streams.push({ ...s, id: `${s.id}#rate-change`, deposit: remaining, startTime: at });
    }
  }
  return streams;
}

// ---------------------------------------------------------------- forecast --
export function forecastPayroll(input: ForecastInput): PayrollForecast {
  assertTime(input.asOf, "asOf");
  if (!Number.isInteger(input.horizonDays) || input.horizonDays <= 0)
    throw new RangeError("horizonDays must be a positive integer");
  if (input.granularity !== "daily" && input.granularity !== "weekly")
    throw new RangeError('granularity must be "daily" or "weekly"');
  const alertHorizonDays = input.alertHorizonDays ?? 30;
  if (!Number.isInteger(alertHorizonDays) || alertHorizonDays < 0)
    throw new RangeError("alertHorizonDays must be a non-negative integer");
  for (const [assetId, balance] of Object.entries(input.balances ?? {}))
    assertBigint(balance, `balance for ${assetId}`);
  for (const rule of input.refills ?? []) {
    assertBigint(rule.amountPerPeriod, `refill for ${rule.assetId} amountPerPeriod`);
    if (rule.capTotal !== undefined) assertBigint(rule.capTotal, `refill for ${rule.assetId} capTotal`);
    if (!Number.isInteger(rule.periodSeconds) || rule.periodSeconds <= 0)
      throw new RangeError(`refill for ${rule.assetId} periodSeconds must be a positive integer`);
    assertTime(rule.startsAt, `refill for ${rule.assetId} startsAt`);
  }

  const notes: string[] = [];
  const streams = effectiveStreams(input, notes);
  const horizonEnd = input.asOf + input.horizonDays * DAY_SECONDS;
  const baseBucket = input.granularity === "daily" ? DAY_SECONDS : 7 * DAY_SECONDS;
  const wanted = Math.ceil((horizonEnd - input.asOf) / baseBucket);
  const multiplier = wanted > MAX_FORECAST_BUCKETS ? Math.ceil(wanted / MAX_FORECAST_BUCKETS) : 1;
  const bucketSeconds = baseBucket * multiplier;
  if (multiplier > 1)
    notes.push(`Horizon aggregated into ${bucketSeconds / DAY_SECONDS}-day buckets to stay within ${MAX_FORECAST_BUCKETS} buckets.`);

  const assetIds = new Set<string>([...streams.map((s) => s.assetId),
    ...(input.refills ?? []).map((r) => r.assetId), ...Object.keys(input.balances ?? {})]);

  const byAsset: AssetForecast[] = [...assetIds].sort().map((assetId) => {
    const assetStreams = streams.filter((s) => s.assetId === assetId);
    const rules = (input.refills ?? []).filter((r) => r.assetId === assetId);
    // Refills after asOf only; balance includes refills up to asOf, and past
    // refills still count against a rule's capTotal.
    const refillCumAt = (t: number) => rules.reduce(
      (sum, r) => sum + refillsCreditedBy(r, t) - refillsCreditedBy(r, input.asOf), 0n);
    const balance = input.balances && Object.hasOwn(input.balances, assetId)
      ? input.balances[assetId] : null;
    if (balance === null)
      notes.push(`No balance supplied for ${assetId}; obligation is projected but funding runway/shortfall is unknown, not zero.`);
    const buckets: ForecastBucket[] = [];
    let cumulative = 0n;
    let shortfallAt: number | null = null;
    for (let start = input.asOf; start < horizonEnd; start += bucketSeconds) {
      const end = Math.min(start + bucketSeconds, horizonEnd);
      let obligation = 0n;
      for (const s of assetStreams)
        obligation += computeAccruedAt(s.deposit, s.startTime, s.endTime, BigInt(end))
                    - computeAccruedAt(s.deposit, s.startTime, s.endTime, BigInt(start));
      cumulative += obligation;
      const cumulativeRefill = refillCumAt(end);
      const available = (balance ?? 0n) + cumulativeRefill - cumulative;
      if (balance !== null && shortfallAt === null && available < 0n) shortfallAt = end;
      buckets.push({ start, end, obligation, cumulative,
        refill: cumulativeRefill - refillCumAt(start), cumulativeRefill,
        available, shortfall: available < 0n ? -available : 0n });
    }
    const shouldAlert = shortfallAt !== null &&
      shortfallAt <= input.asOf + alertHorizonDays * DAY_SECONDS;
    return { assetId, buckets, totalObligation: cumulative,
      totalRefills: buckets.at(-1)?.cumulativeRefill ?? 0n,
      balance, runwayAt: shortfallAt, shortfallAt,
      alert: { shouldAlert, horizonDays: alertHorizonDays, shortfallAt,
        dedupeKey: shouldAlert ? shortfallAlertKey(assetId, shortfallAt, alertHorizonDays) : null } };
  });

  const label = input.label ?? "baseline";
  return { label, isProjection: true, asOf: input.asOf, horizonDays: input.horizonDays,
    granularity: input.granularity, bucketSeconds, aggregated: multiplier > 1,
    assumptions: [
      `Projection only (label: ${label}), as of ${input.asOf} (${iso(input.asOf)}); actual outflow may differ.`,
      "Only Active streams are projected; scheduled intents are assumed to execute at their start time unless expired or already executed.",
      "Planned roster/run changes are assumed to happen exactly as scheduled.",
      "Refills are credited at their scheduled times after asOf, subject to each rule's cap; balances already include refills up to asOf.",
      "Bucket obligation is the accrual delta within the bucket; shortfall/runway is detected at bucket end, so it is granularity-limited.",
      "Amounts are bigint smallest units per asset; assets are never summed or converted.",
    ], notes, byAsset };
}

// ------------------------------------------------------------------ alerts --
export function shortfallAlertKey(assetId: string, shortfallAt: number | null,
  alertHorizonDays: number): string | null {
  return shortfallAt === null ? null
    : `payroll-shortfall:${assetId}:${shortfallAt}:${alertHorizonDays}d`;
}

/** True only for an in-horizon shortfall whose dedupe key has not fired before. */
export function shouldFireAlert(target: AssetForecast | PayrollForecast,
  previousKeys: Iterable<string>): boolean {
  const seen = new Set(previousKeys);
  const assets = "byAsset" in target ? target.byAsset : [target];
  return assets.some((a) => a.alert.shouldAlert && a.alert.dedupeKey !== null &&
    !seen.has(a.alert.dedupeKey));
}

// ---------------------------------------------------------------- scenario --
function cloneInput(input: ForecastInput): ForecastInput {
  return { ...input,
    streams: input.streams?.map((s) => ({ ...s })),
    intents: input.intents?.map((i) => ({ ...i })),
    refills: input.refills?.map((r) => ({ ...r })),
    plannedChanges: input.plannedChanges?.map((c) => ({ ...c })),
    balances: input.balances ? { ...input.balances } : undefined };
}

/** What-if forecast vs baseline. The baseline input is never mutated. */
export function applyScenario(baselineInput: ForecastInput,
  adjustments: ScenarioAdjustments): ScenarioResult {
  const baseline = forecastPayroll(cloneInput(baselineInput));
  const input = cloneInput(baselineInput);
  const label = adjustments.label ?? "scenario";
  input.label = label;
  const notes: string[] = [];
  const paused = new Set(adjustments.pauseDepartments ?? []);
  const removed = new Set(adjustments.removeStreamIds ?? []);
  if (paused.size > 0) {
    input.streams = (input.streams ?? []).filter((s) => !s.department || !paused.has(s.department));
    input.intents = (input.intents ?? []).filter((i) => !i.department || !paused.has(i.department));
    input.plannedChanges = (input.plannedChanges ?? []).filter(
      (c) => c.kind !== "add" || !c.department || !paused.has(c.department));
  }
  if (removed.size > 0) {
    for (const id of removed)
      if (!(input.streams ?? []).some((s) => s.id === id))
        notes.push(`Scenario removal ignored: stream ${id} not found.`);
    input.streams = (input.streams ?? []).filter((s) => !removed.has(s.id));
  }
  for (const { streamId, newDeposit } of adjustments.rateChanges ?? []) {
    assertBigint(newDeposit, `rate change for ${streamId} newDeposit`);
    const stream = (input.streams ?? []).find((s) => s.id === streamId);
    if (!stream) notes.push(`Scenario rate change ignored: stream ${streamId} not found.`);
    else stream.deposit = newDeposit;
  }
  input.streams = [...(input.streams ?? []), ...(adjustments.addStreams ?? []).map((s) => ({ ...s }))];
  input.intents = [...(input.intents ?? []), ...(adjustments.addIntents ?? []).map((i) => ({ ...i }))];

  const scenario = forecastPayroll(input);
  scenario.notes.push(...notes);
  const assetIds = new Set([...baseline.byAsset.map((a) => a.assetId),
    ...scenario.byAsset.map((a) => a.assetId)]);
  return { label, isProjection: true, baseline, scenario,
    deltaByAsset: [...assetIds].sort().map((assetId) => {
      const b = baseline.byAsset.find((a) => a.assetId === assetId);
      const s = scenario.byAsset.find((a) => a.assetId === assetId);
      const baselineTotalObligation = b?.totalObligation ?? 0n;
      const scenarioTotalObligation = s?.totalObligation ?? 0n;
      return { assetId, baselineTotalObligation, scenarioTotalObligation,
        totalObligationDelta: scenarioTotalObligation - baselineTotalObligation,
        baselineRunwayAt: b?.runwayAt ?? null, scenarioRunwayAt: s?.runwayAt ?? null,
        runwayDeltaSeconds: b?.runwayAt != null && s?.runwayAt != null
          ? s.runwayAt - b.runwayAt : null };
    }) };
}

// --------------------------------------------------------------------- CSV --
/** CSV table with assumptions/as-of header. No cross-asset total row. */
export function exportForecastCsv(forecast: PayrollForecast): string {
  const lines = [
    `# Payroll cash-flow forecast (projection, label: ${forecast.label})`,
    `# As of: ${forecast.asOf} (${iso(forecast.asOf)}); horizon: ${forecast.horizonDays} days; granularity: ${forecast.granularity}; bucket seconds: ${forecast.bucketSeconds}`,
    ...forecast.assumptions.map((a) => `# Assumption: ${a}`),
    ...forecast.notes.map((n) => `# Note: ${n}`),
    "asset_id,bucket_start,bucket_end,bucket_start_iso,bucket_end_iso,obligation_smallest_units,cumulative_obligation_smallest_units,refill_smallest_units,cumulative_refill_smallest_units,balance_smallest_units,available_after_bucket_smallest_units,shortfall_smallest_units",
  ];
  for (const asset of forecast.byAsset)
    for (const b of asset.buckets)
      lines.push([csvCell(asset.assetId), b.start, b.end, iso(b.start), iso(b.end),
        b.obligation, b.cumulative, b.refill, b.cumulativeRefill,
        asset.balance ?? "unknown", asset.balance === null ? "unknown" : b.available,
        asset.balance === null ? "unknown" : b.shortfall].join(","));
  return lines.join("\n") + "\n";
}
