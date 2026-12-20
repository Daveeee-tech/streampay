import { describe, expect, it } from "vitest";
import { generateCalendar } from "./ics";

const stream = {
  streamId: "42",
  token: "USD, Inc.; Payroll",
  startTime: 1_799_000_000,
  endTime: 1_800_086_400,
  cliffTime: 1_800_043_200,
  status: "active",
};

function unfoldCalendar(calendar: string): string[] {
  return calendar.replace(/\r\n[ \t]/g, "").split("\r\n");
}

describe("generateCalendar", () => {
  it("emits UTC cliff and end events with escaped text and reminders", () => {
    const calendar = generateCalendar([stream], {
      address: "GADDRESS",
      reminderDays: 3,
      now: new Date(1_799_000_000_000),
    });

    expect(calendar).toContain("UID:stream-42-cliff@streampay");
    expect(calendar).toContain("UID:stream-42-end@streampay");
    expect(calendar).toContain("TRIGGER:-P3D");
    expect(calendar).toContain("USD\\, Inc.\\; Payroll");
    expect(calendar).toContain("DTSTART:20270115T");
  });

  it("keeps event UIDs stable and excludes completed streams", () => {
    const options = { address: "GADDRESS", now: new Date(1_799_000_000_000) };
    const first = generateCalendar([stream], options);
    const second = generateCalendar([stream], options);

    expect(first.match(/UID:[^\r]+/g)).toEqual(second.match(/UID:[^\r]+/g));
    expect(generateCalendar([{ ...stream, status: "completed" }], options))
      .not.toContain("stream-42");
  });

  it("round-trips generated event fields after unfolding the ICS", () => {
    const calendar = generateCalendar([stream], {
      address: "GADDRESS",
      now: new Date(1_799_000_000_000),
    });
    const lines = unfoldCalendar(calendar);
    const events: Array<Record<string, string>> = [];
    let current: Record<string, string> | undefined;

    for (const line of lines) {
      if (line === "BEGIN:VEVENT") {
        current = {};
      } else if (line === "END:VEVENT" && current) {
        events.push(current);
        current = undefined;
      } else if (current) {
        const separator = line.indexOf(":");
        if (separator > 0) current[line.slice(0, separator)] = line.slice(separator + 1);
      }
    }

    expect(events).toHaveLength(2);
    expect(events.map((event) => event.UID)).toEqual([
      "stream-42-cliff@streampay",
      "stream-42-end@streampay",
    ]);
    expect(events[0].SUMMARY).toBe("USD\\, Inc.\\; Payroll stream vesting cliff");
    expect(events[1].DTSTART).toBe("20270116T080000Z");
  });

  it("returns an empty calendar and folds UTF-8 lines within 75 octets", () => {
    expect(generateCalendar([], { address: "", now: new Date() }))
      .toContain("END:VCALENDAR");

    const calendar = generateCalendar(
      [{ ...stream, token: "é".repeat(100) }],
      { address: "GADDRESS", now: new Date(1_799_000_000_000) },
    );

    for (const line of calendar.split("\r\n")) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    }
  });
});
