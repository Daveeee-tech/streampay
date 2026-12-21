export interface CalendarStream {
  streamId?: string;
  id?: string;
  token?: string | null;
  startTime?: string | number | null;
  endTime?: string | number | null;
  cliffTime?: string | number | null;
  status?: string | null;
}

export interface CalendarOptions {
  address: string;
  reminderDays?: number;
  now?: Date;
  maxEvents?: number;
}

const DAY = 86_400_000;
const EXCLUDED_STATUSES = new Set(["cancelled", "canceled", "completed", "failed"]);

function asDate(value: string | number | null | undefined): Date | null {
  if (value == null || value === "") return null;
  const numeric = typeof value === "number" ? value : /^\d+$/.test(value) ? Number(value) : Number.NaN;
  const date = Number.isFinite(numeric)
    ? new Date(numeric < 1e11 ? numeric * 1000 : numeric)
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toUtc(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/;/g, "\\;").replace(/,/g, "\\,");
}

function foldLine(value: string): string {
  let output = "";
  let line = "";
  let bytes = 0;
  for (const character of value) {
    const size = new TextEncoder().encode(character).length;
    if (bytes + size > 75) {
      output += line + "\r\n";
      line = " ";
      bytes = 1;
    }
    line += character;
    bytes += size;
  }
  return output + line;
}

function makeEvent(uid: string, title: string, description: string, date: Date, reminderDays?: number): string[] {
  const lines = [
    "BEGIN:VEVENT",
    "UID:" + uid,
    "DTSTAMP:" + toUtc(new Date()),
    "DTSTART:" + toUtc(date),
    "SUMMARY:" + escapeText(title),
    "DESCRIPTION:" + escapeText(description),
  ];
  if (reminderDays !== undefined) {
    lines.push("BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:" + escapeText(title),
      "TRIGGER:-P" + reminderDays + "D", "END:VALARM");
  }
  lines.push("END:VEVENT");
  return lines;
}

export function generateCalendar(streams: CalendarStream[], options: CalendarOptions): string {
  const now = options.now ?? new Date();
  const maxEvents = Math.min(Math.max(options.maxEvents ?? 500, 1), 500);
  const upcoming = streams
    .filter((stream) => !EXCLUDED_STATUSES.has((stream.status ?? "").toLowerCase()))
    .map((stream) => ({ stream, end: asDate(stream.endTime), cliff: asDate(stream.cliffTime) }))
    .filter(({ end }) => end !== null && end.getTime() >= now.getTime() - DAY)
    .sort((left, right) => left.end!.getTime() - right.end!.getTime());

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//StreamPay//Payroll Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];
  let eventCount = 0;

  for (const item of upcoming) {
    const id = String(item.stream.streamId || item.stream.id || "");
    if (!id) continue;
    const title = (item.stream.token || "Stream") + " stream";
    const description = "Stream " + id + " for " + options.address +
      ". Times are UTC. Anyone with this calendar URL can view this public on-chain address and schedule.";

    if (item.cliff && item.cliff.getTime() >= now.getTime() - DAY && eventCount < maxEvents) {
      lines.push(...makeEvent("stream-" + id + "-cliff@streampay",
        title + " vesting cliff", description, item.cliff));
      eventCount += 1;
    }
    if (eventCount < maxEvents) {
      lines.push(...makeEvent("stream-" + id + "-end@streampay",
        title + " ends", description, item.end!, options.reminderDays));
      eventCount += 1;
    }
    if (eventCount >= maxEvents) break;
  }

  lines.push("END:VCALENDAR");
  return lines.map(foldLine).join("\r\n") + "\r\n";
}
