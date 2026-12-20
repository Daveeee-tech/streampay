/**
 * Timezone-aware digest scheduling (issue #875).
 *
 * Pure functions, built on the platform `Intl` APIs only — no tz database
 * dependency is bundled. All instants are Unix epoch milliseconds; wall-clock
 * ("local") times are interpreted in the subscription's IANA time zone.
 *
 * Semantics
 * ---------
 * - `daily_digest` fires once per local calendar day at `digestHourLocal:00`.
 * - `hourly_digest` fires at the top of every local hour, so zones with a
 *   half-hour (Asia/Kolkata, +05:30) or 45-minute offset fire at :30 / :15 UTC.
 * - DST spring-forward: a local time inside the gap does not exist. The digest
 *   fires at the first valid instant after the gap (the transition instant),
 *   exactly once.
 * - DST fall-back: a local time inside the repeated hour exists twice. The
 *   digest fires once, at the earlier occurrence, never twice.
 * - Every fire belongs to a *period* (local date for daily, local date + hour
 *   for hourly). A period that has already been served never fires again, which
 *   is what keeps a time-zone change mid-window from producing a duplicate.
 */

import type { NotificationDigestOption } from "./types.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Hour used when a subscription opts into a time zone without naming an hour. */
export const DEFAULT_DIGEST_HOUR_LOCAL = 9;

export interface DigestSchedule {
  digest: NotificationDigestOption;
  timeZone: string;
  digestHourLocal: number;
}

interface WallParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Returns the IANA name to store for `value` (case-normalised when the runtime
 * knows it under that exact name), or `null` when it is not a time zone this
 * runtime knows. Raw UTC offsets ("+05:30") are rejected: the
 * field stores a named zone so that DST rules follow the user.
 */
export function canonicalizeTimeZone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;
  if (/^[+-]/.test(trimmed) || /^\d/.test(trimmed)) return null;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions()
      .timeZone;
    if (typeof resolved !== "string" || /^[+-]/.test(resolved)) return null;
    // ICU may map a current name to a legacy alias (Asia/Kolkata -> Asia/Calcutta).
    // Keep the caller's spelling in that case; only normalise letter case.
    return resolved.toLowerCase() === trimmed.toLowerCase() ? resolved : trimmed;
  } catch {
    return null;
  }
}

export function isValidTimeZone(value: unknown): value is string {
  return canonicalizeTimeZone(value) !== null;
}

export function isValidDigestHour(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 23;
}

/** Wall-clock parts of `epochMs` in `timeZone`. */
export function getZonedParts(epochMs: number, timeZone: string): WallParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(epochMs));
  const out: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

/** UTC offset of `timeZone` at `epochMs`, in ms (local = utc + offset). */
export function getTimeZoneOffsetMs(epochMs: number, timeZone: string): number {
  const p = getZonedParts(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncated = Math.floor(epochMs / 1000) * 1000;
  return asUtc - truncated;
}

function wallMs(p: { year: number; month: number; day: number; hour: number; minute?: number }): number {
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute ?? 0, 0);
}

function matchesWall(epochMs: number, timeZone: string, target: number): boolean {
  const p = getZonedParts(epochMs, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) === target;
}

/**
 * Resolves a local wall-clock time (expressed as a UTC-epoch "wall" value) to
 * a real instant, deterministically:
 * - unique local time → that instant;
 * - ambiguous (fall-back) → the earlier instant;
 * - nonexistent (spring-forward gap) → the transition instant, i.e. the first
 *   valid instant after the gap.
 */
export function resolveLocalTime(wall: number, timeZone: string): number {
  const offBefore = getTimeZoneOffsetMs(wall - DAY_MS, timeZone);
  const offAfter = getTimeZoneOffsetMs(wall + DAY_MS, timeZone);
  const candidates = [wall - offBefore, wall - offAfter]
    .filter((t, i, all) => all.indexOf(t) === i)
    .filter((t) => matchesWall(t, timeZone, wall))
    .sort((a, b) => a - b);
  if (candidates.length > 0) return candidates[0];

  // Also try the offset in effect at the wall value itself (covers zones with
  // more than one transition within ±1 day, which is rare but legal).
  const offAt = getTimeZoneOffsetMs(wall, timeZone);
  if (matchesWall(wall - offAt, timeZone, wall)) return wall - offAt;

  // Gap: binary-search the transition between the two interpretations.
  let lo = Math.min(wall - offBefore, wall - offAfter);
  let hi = Math.max(wall - offBefore, wall - offAfter);
  const offLo = getTimeZoneOffsetMs(lo, timeZone);
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (getTimeZoneOffsetMs(mid, timeZone) === offLo) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** Period identity of an instant for a schedule, evaluated in its time zone. */
export function digestPeriodKey(epochMs: number, schedule: DigestSchedule): string {
  const p = getZonedParts(epochMs, schedule.timeZone);
  const date = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  return schedule.digest === "hourly_digest" ? `${date}T${String(p.hour).padStart(2, "0")}` : date;
}

/** Fire instants near `anchorMs`, ascending and de-duplicated. */
function candidatesAround(anchorMs: number, schedule: DigestSchedule, before: number, after: number): number[] {
  const p = getZonedParts(anchorMs, schedule.timeZone);
  const out: number[] = [];
  if (schedule.digest === "hourly_digest") {
    const base = wallMs({ year: p.year, month: p.month, day: p.day, hour: p.hour });
    for (let k = -before; k <= after; k++) {
      out.push(resolveLocalTime(base + k * HOUR_MS, schedule.timeZone));
    }
  } else {
    const base = wallMs({ year: p.year, month: p.month, day: p.day, hour: schedule.digestHourLocal });
    for (let k = -before; k <= after; k++) {
      out.push(resolveLocalTime(base + k * DAY_MS, schedule.timeZone));
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/**
 * The next fire instant strictly after `afterMs`. When `servedPeriodAtMs` is
 * given, any candidate in the same period as that (already served) fire is
 * skipped, so a period is never served twice — including after the schedule's
 * time zone or hour has changed.
 */
export function computeNextDigestAt(
  afterMs: number,
  schedule: DigestSchedule,
  servedPeriodAtMs?: number
): number {
  if (schedule.digest === "instant") {
    throw new Error("computeNextDigestAt: instant subscriptions have no digest schedule");
  }
  const servedKey =
    servedPeriodAtMs === undefined ? null : digestPeriodKey(servedPeriodAtMs, schedule);
  let anchor = afterMs;
  for (let round = 0; round < 8; round++) {
    for (const t of candidatesAround(anchor, schedule, 1, 3)) {
      if (t <= afterMs) continue;
      if (servedKey !== null && digestPeriodKey(t, schedule) === servedKey) continue;
      return t;
    }
    anchor += schedule.digest === "hourly_digest" ? 3 * HOUR_MS : 3 * DAY_MS;
  }
  throw new Error("computeNextDigestAt: no fire time found");
}

/** The latest fire instant at or before `atOrBeforeMs`. */
export function previousDigestAt(atOrBeforeMs: number, schedule: DigestSchedule): number {
  if (schedule.digest === "instant") {
    throw new Error("previousDigestAt: instant subscriptions have no digest schedule");
  }
  const candidates = candidatesAround(atOrBeforeMs, schedule, 3, 1).filter((t) => t <= atOrBeforeMs);
  if (candidates.length === 0) {
    throw new Error("previousDigestAt: no fire time found");
  }
  return candidates[candidates.length - 1];
}
