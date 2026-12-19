import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { defaultDispatcher } from "@/lib/notifications";

/**
 * Cron entry point for scheduled email digests (#875): flushes every digest
 * that is due. The in-process ticker started by `instrumentation.ts` already
 * calls the same flush every minute; this route lets a platform cron drive it
 * where a long-lived process is not available. Flushing is idempotent per
 * period, so both can run.
 *
 * Requires `Authorization: Bearer <STREAMPAY_DIGEST_CRON_SECRET>`; without the
 * secret configured the route is disabled (503).
 */
export async function POST(req: Request) {
  const secret = process.env.STREAMPAY_DIGEST_CRON_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Digest cron is not configured." }, { status: 503 });
  }

  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const expected = Buffer.from(secret, "utf8");
  const given = Buffer.from(token, "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const result = await defaultDispatcher.flushDueDigests(Date.now());
  return NextResponse.json({ result });
}
