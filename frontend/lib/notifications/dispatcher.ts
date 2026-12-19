import { createHash, randomBytes } from "node:crypto";
import type {
  StreamEvent,
  OutgoingNotification,
  Notifier,
  NotificationChannelType,
  Subscription,
} from "./types.ts";
import { SubscriptionStore, defaultSubscriptionStore, digestScheduleOf } from "./store.ts";
import { digestPeriodKey, previousDigestAt } from "./digest-schedule.ts";
import {
  WebhookNotifier,
  EmailNotifier,
  TelegramNotifier,
  SmsNotifier,
  WebPushNotifier,
} from "./notifiers.ts";
import { isDestinationVerified } from "./destination-verify.ts";
import { isInQuietHours } from "./quiet-hours.ts";
import {
  globalFrontendTracer,
  W3CTraceContextPropagator,
  type Span,
} from "../telemetry.ts";
import {
  sanitizeAddress,
  sanitizeWebhookUrl,
  sanitizeEmail,
  sanitizeTelegramChatId,
  sanitizeError,
} from "../privacy.ts";

export interface RetryConfig {
  baseDelayMs: number;
  maxDelayMs: number;
  maxRetries: number;
  jitterFactor: number;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  baseDelayMs: 1000,  // 1 second base delay
  maxDelayMs: 32000,  // 32 seconds maximum delay
  maxRetries: 5,      // 5 maximum attempts
  jitterFactor: 0.2,  // +/- 20% random jitter
};

/**
 * Calculates exponential backoff with full jitter:
 * delay(n) = min(maxDelay, baseDelay * 2^attempt) * (1 +/- jitter)
 */
export function computeExponentialBackoff(
  attempt: number,
  config: RetryConfig = DEFAULT_RETRY_CONFIG
): number {
  const exponent = Math.max(0, attempt);
  const exponentialDelay = config.baseDelayMs * Math.pow(2, exponent);
  const cappedDelay = Math.min(config.maxDelayMs, exponentialDelay);
  const jitterRange = cappedDelay * config.jitterFactor;
  const randomJitter = (Math.random() * 2 - 1) * jitterRange;
  return Math.max(100, Math.round(cappedDelay + randomJitter));
}

export class NotificationDispatcher {
  private readonly store: SubscriptionStore;
  private readonly retryConfig: RetryConfig;
  private readonly notifiers = new Map<NotificationChannelType, Notifier>();

  constructor(
    store: SubscriptionStore = defaultSubscriptionStore,
    retryConfig: RetryConfig = DEFAULT_RETRY_CONFIG
  ) {
    this.store = store;
    this.retryConfig = retryConfig;
    this.registerNotifier(new WebhookNotifier());
    this.registerNotifier(new EmailNotifier());
    this.registerNotifier(new TelegramNotifier());
    this.registerNotifier(new SmsNotifier());
    this.registerNotifier(new WebPushNotifier());
  }

  registerNotifier(notifier: Notifier): void {
    this.notifiers.set(notifier.channel, notifier);
  }

  /**
   * Main entrypoint: matches a stream event to all active subscriptions
   * and dispatches them with OpenTelemetry push tracing.
   */
  async dispatchStreamEvent(
    event: StreamEvent,
    options: { parentSpan?: Span | null; isTest?: boolean } = {}
  ): Promise<{
    dispatchedCount: number;
    successCount: number;
    failureCount: number;
    deferredCount?: number;
    /** Events buffered for a timezone-scheduled digest instead of sent now. */
    queuedCount: number;
  }> {
    return globalFrontendTracer.withSpan(
      "push.dispatch",
      async (span) => {
        span.setAttributes({
          "notification.event_type": event.type,
          "notification.event_id": event.id,
          "stream.id": event.payload?.streamId || "unknown",
          "recipient.address": sanitizeAddress(event.address),
        });

        const matchingSubscriptions = await this.store.findSubscriptionsForEvent(event);
        let dispatchedCount = 0;
        let successCount = 0;
        let failureCount = 0;
        let deferredCount = 0;
        let queuedCount = 0;

        for (const sub of matchingSubscriptions) {
          if (this.store.isDestinationDisabled(sub.channel, sub.config)) {
            continue;
          }
          if (!options.isTest && !isDestinationVerified(sub)) {
            continue;
          }

          const idempotencyKey = `${event.id}:${sub.id}`;
          if (this.store.hasDeliveredIdempotencyKey(idempotencyKey)) {
            continue;
          }

          // Timezone-scheduled email digests (#875) are buffered for the
          // subscription's next local fire time and sent by flushDueDigests().
          if (!options.isTest && digestScheduleOf(sub)) {
            await this.store.enqueueDigestEvent(sub.id, event, Date.now());
            queuedCount++;
            continue;
          }

          if (
            !options.isTest &&
            (sub.digest !== "instant" || isInQuietHours(sub.quietHours, event.timestamp))
          ) {
            this.store.enqueueDigestItem(sub.id, event);
            deferredCount++;
            continue;
          }

          dispatchedCount++;
          const notification: OutgoingNotification = {
            id: `notif_${randomBytes(12).toString("hex")}`,
            idempotencyKey,
            subscriptionId: sub.id,
            address: sub.address,
            channel: sub.channel,
            event,
            config: { ...sub.config },
            attempt: 0,
            createdAt: Math.floor(Date.now() / 1000),
          };

          const delivered = await this.deliverWithRetry(notification, span);
          if (delivered) {
            successCount++;
            this.store.markIdempotencyKeyDelivered(idempotencyKey);
            await this.store.recordDeliverySuccess(sub.id);
          } else {
            failureCount++;
          }
        }

        span.setAttribute("push.dispatched_count", dispatchedCount);
        span.setAttribute("push.success_count", successCount);
        span.setAttribute("push.failure_count", failureCount);
        span.setAttribute("push.queued_count", queuedCount);

        if (failureCount > 0 && successCount === 0 && dispatchedCount > 0) {
          span.setStatus("ERROR", "All notification deliveries failed");
        } else {
          span.setStatus("OK");
        }

        return {
          dispatchedCount,
          successCount,
          failureCount,
          deferredCount,
          queuedCount,
        };
      },
      { parent: options.parentSpan, kind: "PRODUCER" }
    );
  }

  /**
   * Flushes queued digest events for a subscription, coalescing them into a single
   * notification with a deterministic digest idempotency key.
   */
  async flushDigestForSubscription(
    subscriptionId: string,
    address: string,
    nowSec = Math.floor(Date.now() / 1000)
  ): Promise<boolean> {
    const subs = await this.store.getSubscriptionsForAddress(address);
    const sub = subs.find((s) => s.id === subscriptionId);
    if (!sub || sub.status !== "active") return false;
    if (isInQuietHours(sub.quietHours, nowSec)) return false;
    if (!isDestinationVerified(sub)) return false;

    const events = this.store.drainDigestQueue(subscriptionId);
    if (events.length === 0) return false;

    const first = events[0];
    const windowKey =
      sub.digest === "hourly_digest"
        ? Math.floor(nowSec / 3600)
        : Math.floor(nowSec / 86400);
    const idempotencyKey = `digest:${sub.id}:${windowKey}:${events.map((e) => e.id).join(",")}`;
    if (this.store.hasDeliveredIdempotencyKey(idempotencyKey)) {
      return false;
    }

    const summaryEvent: StreamEvent = {
      id: `digest_${windowKey}_${events.length}`,
      type: first.type,
      address: sub.address,
      timestamp: nowSec,
      payload: {
        ...first.payload,
        reason: `Digest of ${events.length} stream events (${events.map((e) => e.type).join(", ")})`,
      },
    };

    const delivered = await this.deliverWithRetry({
      id: `notif_${randomBytes(12).toString("hex")}`,
      idempotencyKey,
      subscriptionId: sub.id,
      address: sub.address,
      channel: sub.channel,
      event: summaryEvent,
      config: { ...sub.config },
      attempt: 0,
      createdAt: nowSec,
    });
    if (delivered) {
      this.store.markIdempotencyKeyDelivered(idempotencyKey);
      await this.store.recordDeliverySuccess(sub.id);
    }
    return delivered;
  }

  /**
   * Sends every digest that is due at `nowMs`. Production calls it once a
   * minute from the digest ticker (`startDigestTicker`, started by
   * `instrumentation.ts`) and from the authenticated tick route
   * `POST /api/notifications/digests`. Each due subscription receives at most
   * one digest per call, covering everything buffered since its last digest;
   * its schedule then jumps to the next future period. A worker that was down
   * across several periods therefore sends one overdue digest on recovery, not
   * a burst. Periods with nothing buffered are marked served without sending
   * an empty email.
   *
   * No buffered event is lost silently: a failed delivery puts the events back
   * and retries with backoff; events left behind when a schedule is removed
   * are sent at once; and events that still cannot be delivered after
   * `DIGEST_EVENT_MAX_AGE_MS` expire with a drop record
   * (`SubscriptionStore.getDigestDropLog`).
   */
  async flushDueDigests(nowMs: number = Date.now()): Promise<{
    dueCount: number;
    deliveredCount: number;
    failedCount: number;
    emptyCount: number;
    expiredCount: number;
  }> {
    const expired = await this.store.expireStaleDigestEvents(nowMs);
    const expiredCount = expired.reduce((n, r) => n + r.eventIds.length, 0);
    const due = await this.store.findDueDigestSubscriptions(nowMs);
    let deliveredCount = 0;
    let failedCount = 0;
    let emptyCount = 0;

    for (const sub of due) {
      const outcome = await this.flushSubscriptionDigest(sub, nowMs);
      if (outcome === "delivered") deliveredCount++;
      else if (outcome === "failed") failedCount++;
      else if (outcome === "empty") emptyCount++;
    }

    return { dueCount: due.length, deliveredCount, failedCount, emptyCount, expiredCount };
  }

  /**
   * Delivers whatever is buffered for one subscription right now, whatever its
   * schedule. Used when a schedule is removed (switched to instant or its time
   * zone cleared) so the buffered events go out instead of being stranded. A
   * failure keeps the events and schedules a retry for the next tick.
   */
  async flushPendingDigest(
    subscriptionId: string,
    nowMs: number = Date.now()
  ): Promise<"delivered" | "failed" | "empty" | "skipped"> {
    if ((await this.store.pendingDigestCount(subscriptionId)) === 0) return "empty";
    const due = await this.store.findDueDigestSubscriptions(nowMs);
    const sub = due.find((s) => s.id === subscriptionId);
    if (!sub) return "skipped";
    return this.flushSubscriptionDigest(sub, nowMs);
  }

  private async flushSubscriptionDigest(
    sub: Subscription,
    nowMs: number
  ): Promise<"delivered" | "failed" | "empty" | "skipped"> {
    const schedule = digestScheduleOf(sub);
    const scheduleDue =
      schedule !== null && sub.nextDigestAt !== undefined && sub.nextDigestAt * 1000 <= nowMs;

    // Which period this digest belongs to, which fixes its idempotency key.
    let periodAtMs: number | undefined;
    if (scheduleDue && schedule) periodAtMs = previousDigestAt(nowMs, schedule);
    else if (sub.digestRetryPeriodAt !== undefined) periodAtMs = sub.digestRetryPeriodAt * 1000;

    const pending = await this.store.takeDigestEvents(sub.id);
    if (pending.length === 0) {
      if (scheduleDue && periodAtMs !== undefined) {
        await this.store.markDigestServed(sub.id, periodAtMs, nowMs);
      }
      await this.store.clearDigestRetryState(sub.id);
      return scheduleDue ? "empty" : "skipped";
    }

    const events = pending.map((p) => p.event);
    const idempotencyKey =
      schedule && periodAtMs !== undefined
        ? `digest:${sub.id}:${digestPeriodKey(periodAtMs, schedule)}`
        : `digest:${sub.id}:flush:${createHash("sha256")
            .update(events.map((e) => e.id).join("\n"))
            .digest("hex")
            .slice(0, 16)}`;

    const notification: OutgoingNotification = {
      id: `notif_${randomBytes(12).toString("hex")}`,
      idempotencyKey,
      subscriptionId: sub.id,
      address: sub.address,
      channel: sub.channel,
      event: events[events.length - 1],
      digestEvents: events,
      config: { ...sub.config },
      attempt: 0,
      createdAt: Math.floor(nowMs / 1000),
    };

    const delivered = await this.deliverWithRetry(notification);
    if (scheduleDue && periodAtMs !== undefined) {
      await this.store.markDigestServed(sub.id, periodAtMs, nowMs);
    }
    if (delivered) {
      await this.store.recordDeliverySuccess(sub.id);
      await this.store.clearDigestRetryState(sub.id);
      return "delivered";
    }
    // Keep the events and retry with backoff rather than dropping them.
    await this.store.restoreDigestEvents(sub.id, pending);
    await this.store.scheduleDigestRetry(sub.id, schedule ? periodAtMs : undefined, nowMs);
    return "failed";
  }

  /**
   * Executes channel delivery with bounded exponential backoff retries and channel-level OTel tracing.
   */
  async deliverWithRetry(
    notification: OutgoingNotification,
    parentSpan?: Span
  ): Promise<boolean> {
    const destination = notification.config.webhook?.url
      ? sanitizeWebhookUrl(notification.config.webhook.url)
      : notification.config.email?.email
      ? sanitizeEmail(notification.config.email.email)
      : notification.config.telegram?.chatId
      ? sanitizeTelegramChatId(notification.config.telegram.chatId)
      : "unknown";

    return globalFrontendTracer.withSpan(
      `push.deliver_${notification.channel}`,
      async (channelSpan) => {
        channelSpan.setAttributes({
          "notification.channel": notification.channel,
          "notification.id": notification.id,
          "notification.subscription_id": notification.subscriptionId,
          "notification.destination": destination,
          "recipient.address": sanitizeAddress(notification.address),
          "notification.event_type": notification.event.type,
        });

        // Inject traceparent into outgoing webhook request headers for downstream trace continuation
        if (notification.channel === "webhook" && notification.config.webhook) {
          notification.config.webhook = {
            ...notification.config.webhook,
            customHeaders: {
              ...(notification.config.webhook.customHeaders || {}),
              traceparent: W3CTraceContextPropagator.formatTraceParent(channelSpan.context),
            },
          };
        }

        const notifier = this.notifiers.get(notification.channel);
        if (!notifier) {
          const reason = `No registered notifier found for channel: ${notification.channel}`;
          channelSpan.setStatus("ERROR", reason);
          await this.store.recordDeliveryFailure(notification.subscriptionId, {
            reason,
          });
          return false;
        }

        let attempt = 0;
        while (attempt <= this.retryConfig.maxRetries) {
          notification.attempt = attempt;
          channelSpan.setAttribute("notification.attempt", attempt);
          const result = await notifier.deliver(notification);

          if (result.success) {
            channelSpan.setStatus("OK");
            return true;
          }

          if (result.isBounce && result.fatal) {
            channelSpan.setStatus("ERROR", `Unsubscribed: ${sanitizeError(result.statusMessage)}`);
            await this.store.permanentlyDisableDestination(
              notification.subscriptionId,
              result.statusMessage
            );
            return false;
          }

          if (result.isBounce) {
            channelSpan.setStatus("ERROR", `Bounce: ${sanitizeError(result.statusMessage)}`);
            await this.store.recordDeliveryFailure(notification.subscriptionId, {
              isBounce: true,
              reason: result.statusMessage,
            });
            return false;
          }

          if (result.fatal || !result.retryable || attempt >= this.retryConfig.maxRetries) {
            channelSpan.setStatus("ERROR", sanitizeError(result.statusMessage));
            await this.store.recordDeliveryFailure(notification.subscriptionId, {
              reason: result.statusMessage,
            });
            return false;
          }

          const delayMs = computeExponentialBackoff(attempt, this.retryConfig);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          attempt++;
        }

        channelSpan.setStatus("ERROR", "Max delivery retries exceeded");
        return false;
      },
      { parent: parentSpan, kind: "CLIENT" }
    );
  }
}

export const defaultDispatcher = new NotificationDispatcher();
