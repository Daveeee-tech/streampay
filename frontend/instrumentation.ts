/**
 * Next.js instrumentation hook: runs once when the server starts.
 *
 * Starts the email digest ticker (#875) so scheduled digests are actually
 * flushed in production. It runs only in the Node.js runtime (the notification
 * dispatcher uses `node:crypto`) and can be switched off with
 * `STREAMPAY_DIGEST_TICKER=off`, e.g. when an external cron calls
 * `POST /api/notifications/digests` instead.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.STREAMPAY_DIGEST_TICKER === "off") return;

  const { defaultDispatcher } = await import("./lib/notifications/dispatcher");
  const { startDigestTicker } = await import("./lib/notifications/digest-ticker");
  startDigestTicker(defaultDispatcher);
}
