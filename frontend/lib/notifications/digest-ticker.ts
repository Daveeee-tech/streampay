/**
 * Production driver for timezone-aware email digests (#875).
 *
 * `NotificationDispatcher.flushDueDigests` only sends what is due when it is
 * called, so something has to call it on a clock. `startDigestTicker` does that
 * in-process every minute; `instrumentation.ts` starts it when the Next.js
 * Node.js server boots. Deployments that cannot keep a long-lived process can
 * call the authenticated `POST /api/notifications/digests` route from a cron
 * instead (or as well: a tick is idempotent per period).
 */
import type { NotificationDispatcher } from "./dispatcher.ts";

/** One minute: well inside the hourly digest's finest period. */
export const DIGEST_TICK_INTERVAL_MS = 60_000;

type FlushResult = Awaited<ReturnType<NotificationDispatcher["flushDueDigests"]>>;

export interface DigestTickerOptions {
  intervalMs?: number;
  now?: () => number;
  onError?: (err: unknown) => void;
  onTick?: (result: FlushResult) => void;
}

export interface DigestTicker {
  /** Runs one flush now (skipped while another is still running). */
  tick(): Promise<FlushResult | null>;
  stop(): void;
}

const TICKER_KEY = Symbol.for("streampay.notifications.digestTicker");
type TickerGlobal = typeof globalThis & { [TICKER_KEY]?: DigestTicker };

/**
 * Starts the periodic digest flush. Only one ticker runs per process: a second
 * call (e.g. a hot reload re-running `register()`) returns the running one.
 */
export function startDigestTicker(
  dispatcher: Pick<NotificationDispatcher, "flushDueDigests">,
  options: DigestTickerOptions = {}
): DigestTicker {
  const g = globalThis as TickerGlobal;
  const existing = g[TICKER_KEY];
  if (existing) return existing;

  const intervalMs = options.intervalMs ?? DIGEST_TICK_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const onError =
    options.onError ??
    ((err: unknown) => console.error("[notifications] digest tick failed:", err));
  let running = false;

  const tick = async (): Promise<FlushResult | null> => {
    if (running) return null;
    running = true;
    try {
      const result = await dispatcher.flushDueDigests(now());
      options.onTick?.(result);
      return result;
    } catch (err) {
      onError(err);
      return null;
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  // Never keep the process alive just for the ticker.
  if (typeof timer === "object" && timer && "unref" in timer) timer.unref();

  const ticker: DigestTicker = {
    tick,
    stop() {
      clearInterval(timer);
      if (g[TICKER_KEY] === ticker) delete g[TICKER_KEY];
    },
  };
  g[TICKER_KEY] = ticker;
  return ticker;
}
