import type { QuietHoursConfig } from "./types.ts";

/**
 * Returns the local hour (0..23) for `timestampSec` in the given IANA timezone.
 */
export function getLocalHourInTimezone(timestampSec: number, timezone: string): number {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour: "numeric",
      hour12: false,
    });
    const raw = Number(formatter.format(new Date(timestampSec * 1000)));
    return Number.isFinite(raw) ? raw % 24 : new Date(timestampSec * 1000).getUTCHours();
  } catch {
    return new Date(timestampSec * 1000).getUTCHours();
  }
}

/**
 * Returns true when `timestampSec` falls within the subscription's configured
 * quiet hours window (handling wrap-around windows such as 22:00 -> 07:00).
 */
export function isInQuietHours(
  quietHours: QuietHoursConfig | undefined,
  timestampSec: number
): boolean {
  if (!quietHours || !quietHours.enabled) {
    return false;
  }
  const start = ((quietHours.startHour % 24) + 24) % 24;
  const end = ((quietHours.endHour % 24) + 24) % 24;
  if (start === end) {
    return false;
  }
  const hour = getLocalHourInTimezone(timestampSec, quietHours.timezone || "UTC");
  if (start < end) {
    return hour >= start && hour < end;
  }
  // Wrap-around overnight window (e.g. 22..7)
  return hour >= start || hour < end;
}
