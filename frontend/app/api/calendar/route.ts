import { NextResponse } from "next/server";
import { generateCalendar, type CalendarStream } from "../../../lib/calendar/ics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ADDRESS = /^[GCB][A-Z2-7]{55}$/;
const INDEXER = process.env.INDEXER_URL || "http://localhost:8787";

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const address = params.get("address") || "";
  const rawReminderDays = params.get("reminderDays");

  if (!ADDRESS.test(address)) {
    return NextResponse.json({ error: "Invalid Stellar address" }, { status: 400 });
  }

  let reminderDays: number | undefined;
  if (rawReminderDays !== null) {
    if (!/^\d+$/.test(rawReminderDays) || Number(rawReminderDays) < 1 || Number(rawReminderDays) > 30) {
      return NextResponse.json(
        { error: "reminderDays must be an integer from 1 to 30" },
        { status: 400 },
      );
    }
    reminderDays = Number(rawReminderDays);
  }

  try {
    const url = new URL(`/address/${encodeURIComponent(address)}/streams`, INDEXER);
    const response = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      return NextResponse.json(
        { error: "Stream indexer is temporarily unavailable" },
        { status: 503 },
      );
    }

    const payload: unknown = await response.json();
    if (
      typeof payload !== "object" ||
      payload === null ||
      !("streams" in payload) ||
      !Array.isArray(payload.streams)
    ) {
      return NextResponse.json({ error: "Invalid stream indexer response" }, { status: 502 });
    }

    const streams = payload.streams as CalendarStream[];
    const body = generateCalendar(streams, { address, reminderDays });

    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return NextResponse.json(
      { error: "Unable to load streams from the indexer" },
      { status: 503 },
    );
  }
}
