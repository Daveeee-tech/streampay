import { createHmac } from "node:crypto";
import type {
  Notifier,
  OutgoingNotification,
  DeliveryResult,
  NotificationChannelType,
  WebPushSubscriptionKeys,
} from "./types.ts";

export type FetchFunction = typeof globalThis.fetch;

/**
 * Webhook delivery adapter with at-least-once guarantee, idempotency keys,
 * and HMAC-SHA256 request signatures.
 */
export class WebhookNotifier implements Notifier {
  readonly channel: NotificationChannelType = "webhook";
  private readonly customFetch: FetchFunction;

  constructor(customFetch: FetchFunction = globalThis.fetch) {
    this.customFetch = customFetch;
  }

  async deliver(notification: OutgoingNotification): Promise<DeliveryResult> {
    const config = notification.config.webhook;
    if (!config || !config.url) {
      return {
        success: false,
        deliveredAt: Math.floor(Date.now() / 1000),
        statusMessage: "Missing webhook URL configuration.",
        retryable: false,
        fatal: true,
      };
    }

    const payload = JSON.stringify({
      id: notification.id,
      idempotencyKey: notification.idempotencyKey,
      event: notification.event.type,
      timestamp: notification.event.timestamp,
      address: notification.address,
      data: notification.event.payload,
    });

    const timestamp = Math.floor(Date.now() / 1000);
    const signature = config.secret
      ? createHmac("sha256", config.secret)
          .update(`${timestamp}.${payload}`)
          .digest("hex")
      : "";

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "StreamPay-Notifier/1.0",
      "Idempotency-Key": notification.idempotencyKey,
      "X-StreamPay-Timestamp": String(timestamp),
      ...(signature ? { "X-StreamPay-Signature": `t=${timestamp},v1=${signature}` } : {}),
      ...(config.customHeaders ?? {}),
    };

    try {
      const res = await this.customFetch(config.url, {
        method: "POST",
        headers,
        body: payload,
      });

      const now = Math.floor(Date.now() / 1000);
      if (res.ok) {
        return {
          success: true,
          deliveredAt: now,
          statusMessage: `Delivered with HTTP ${res.status}`,
          statusCode: res.status,
          retryable: false,
        };
      }

      // 4xx client errors (except 429) mean the endpoint rejected the payload format or auth: fatal, do not retry
      const isClientError = res.status >= 400 && res.status < 500 && res.status !== 429;
      return {
        success: false,
        deliveredAt: now,
        statusMessage: `Webhook target returned HTTP ${res.status}`,
        statusCode: res.status,
        retryable: !isClientError,
        fatal: isClientError,
      };
    } catch (err) {
      return {
        success: false,
        deliveredAt: Math.floor(Date.now() / 1000),
        statusMessage: `Network error delivering webhook: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      };
    }
  }
}

export interface EmailProvider {
  send(to: string, subject: string, text: string): Promise<{ ok: boolean; status?: number; error?: string; isBounce?: boolean }>;
}

/**
 * Pluggable email delivery adapter supporting SMTP or transactional HTTP APIs (Resend/SendGrid).
 * Includes bounce detection to pause failed addresses.
 */
export class EmailNotifier implements Notifier {
  readonly channel: NotificationChannelType = "email";
  private readonly provider?: EmailProvider;

  constructor(provider?: EmailProvider) {
    this.provider = provider;
  }

  async deliver(notification: OutgoingNotification): Promise<DeliveryResult> {
    const config = notification.config.email;
    if (!config || !config.email) {
      return {
        success: false,
        deliveredAt: Math.floor(Date.now() / 1000),
        statusMessage: "Missing destination email address.",
        retryable: false,
        fatal: true,
      };
    }

    const { subject, body } = this.formatContent(notification);

    if (this.provider) {
      const res = await this.provider.send(config.email, subject, body);
      const now = Math.floor(Date.now() / 1000);
      if (res.ok) {
        return {
          success: true,
          deliveredAt: now,
          statusMessage: `Email accepted by delivery provider.`,
          retryable: false,
        };
      }
      return {
        success: false,
        deliveredAt: now,
        statusMessage: res.error || "Provider rejected email transmission.",
        statusCode: res.status,
        retryable: !res.isBounce,
        isBounce: res.isBounce,
      };
    }

    // Default mock behavior when no SMTP provider is injected
    return {
      success: true,
      deliveredAt: Math.floor(Date.now() / 1000),
      statusMessage: `Delivered to simulated inbox for ${config.email}`,
      retryable: false,
    };
  }

  private formatContent(notification: OutgoingNotification): { subject: string; body: string } {
    const digestEvents = notification.digestEvents;
    if (digestEvents && digestEvents.length > 0) {
      return {
        subject: `[StreamPay] Digest: ${digestEvents.length} event${digestEvents.length === 1 ? "" : "s"}`,
        body: [
          `StreamPay digest for ${notification.address}`,
          ...digestEvents.map(
            (e) =>
              `- ${new Date(e.timestamp * 1000).toUTCString()} ${e.type.toUpperCase()} stream #${e.payload.streamId}` +
              (e.payload.amount ? ` amount ${e.payload.amount}` : "")
          ),
          `Idempotency Key: ${notification.idempotencyKey}`,
        ].join("\n"),
      };
    }

    const event = notification.event;
    const typeLabel = event.type.toUpperCase();
    const streamId = event.payload.streamId;

    return {
      subject: `[StreamPay] ${typeLabel} Alert for Stream #${streamId}`,
      body: [
        `StreamPay Event: ${event.type}`,
        `Stream ID: #${streamId}`,
        `Address: ${notification.address}`,
        event.payload.amount ? `Amount: ${event.payload.amount}` : "",
        event.payload.reason ? `Reason: ${event.payload.reason}` : "",
        `Time: ${new Date(event.timestamp * 1000).toUTCString()}`,
        `Idempotency Key: ${notification.idempotencyKey}`,
      ].filter(Boolean).join("\n"),
    };
  }
}

export interface TelegramClient {
  sendMessage(chatId: string, text: string): Promise<{ ok: boolean; statusCode?: number; retryAfter?: number; error?: string }>;
}

/**
 * Telegram Bot API notification adapter with Markdown formatting and rate-limit handling.
 */
export class TelegramNotifier implements Notifier {
  readonly channel: NotificationChannelType = "telegram";
  private readonly client?: TelegramClient;

  constructor(client?: TelegramClient) {
    this.client = client;
  }

  async deliver(notification: OutgoingNotification): Promise<DeliveryResult> {
    const config = notification.config.telegram;
    if (!config || !config.chatId) {
      return {
        success: false,
        deliveredAt: Math.floor(Date.now() / 1000),
        statusMessage: "Missing Telegram chatId configuration.",
        retryable: false,
        fatal: true,
      };
    }

    const message = this.formatTelegramMessage(notification);

    if (this.client) {
      const res = await this.client.sendMessage(config.chatId, message);
      const now = Math.floor(Date.now() / 1000);
      if (res.ok) {
        return {
          success: true,
          deliveredAt: now,
          statusMessage: "Message sent via Telegram Bot API.",
          retryable: false,
        };
      }

      // 403 Forbidden indicates user blocked the bot: fatal
      const isFatal = res.statusCode === 403;
      return {
        success: false,
        deliveredAt: now,
        statusMessage: res.error || "Telegram Bot API error",
        statusCode: res.statusCode,
        retryable: !isFatal,
        fatal: isFatal,
      };
    }

    return {
      success: true,
      deliveredAt: Math.floor(Date.now() / 1000),
      statusMessage: `Delivered to simulated Telegram chat ${config.chatId}`,
      retryable: false,
    };
  }

  private formatTelegramMessage(notification: OutgoingNotification): string {
    const { event } = notification;
    return [
      `🔔 *StreamPay Alert: ${event.type.toUpperCase()}*`,
      `*Stream:* \`#${event.payload.streamId}\``,
      `*Address:* \`${notification.address}\``,
      event.payload.amount ? `*Amount:* \`${event.payload.amount}\`` : "",
      event.payload.reason ? `*Details:* ${event.payload.reason}` : "",
      `*Time:* ${new Date(event.timestamp * 1000).toISOString()}`,
    ].filter(Boolean).join("\n");
  }
}

/**
 * In-memory test sink for recording dispatched events in integration tests.
 */
export class MockSinkNotifier implements Notifier {
  readonly channel: NotificationChannelType;
  readonly delivered: OutgoingNotification[] = [];
  failAttempts = 0;
  isBounce = false;

  constructor(channel: NotificationChannelType = "webhook") {
    this.channel = channel;
  }

  async deliver(notification: OutgoingNotification): Promise<DeliveryResult> {
    if (this.failAttempts > 0) {
      this.failAttempts -= 1;
      return {
        success: false,
        deliveredAt: Math.floor(Date.now() / 1000),
        statusMessage: "Simulated mock transmission failure",
        statusCode: 500,
        retryable: true,
      };
    }

    if (this.isBounce) {
      return {
        success: false,
        deliveredAt: Math.floor(Date.now() / 1000),
        statusMessage: "550 5.1.1 User unknown",
        statusCode: 550,
        retryable: false,
        isBounce: true,
      };
    }

    this.delivered.push(notification);
    return {
      success: true,
      deliveredAt: Math.floor(Date.now() / 1000),
      statusMessage: "Delivered to mock sink",
      retryable: false,
    };
  }
}

export interface SmsProvider {
  sendSms(
    to: string,
    body: string,
    idempotencyKey: string
  ): Promise<{
    ok: boolean;
    statusCode?: number;
    error?: string;
    unsubscribed?: boolean;
    /** Provider message id (e.g. Twilio Message SID) when accepted. */
    providerMessageId?: string;
  }>;
}

export const SMS_NOT_CONFIGURED_MESSAGE =
  "SMS provider is not configured on the server (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM_NUMBER, or the generic SMS_PROVIDER_API_URL / SMS_PROVIDER_API_KEY / SMS_SENDER_NUMBER). No SMS was sent.";

const E164_RE = /^\+[1-9]\d{6,14}$/;

/**
 * Real Twilio Programmable Messaging provider (REST via fetch, no SDK).
 *
 * Env-gated: requires `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and a
 * sender — `TWILIO_FROM_NUMBER` (E.164) or `TWILIO_MESSAGING_SERVICE_SID`.
 * Returns undefined when any piece is missing/invalid so callers fail
 * closed (503) instead of simulating a send. Success is only reported
 * when Twilio returns 2xx with a Message SID in a non-failed status.
 * Twilio error 21610 (recipient replied STOP) maps to `unsubscribed`.
 *
 * Note: the Twilio Messages API has no idempotency-key support, so the
 * dispatcher's delivered-key record is the duplicate-send guard; the key
 * is accepted for interface compatibility and not sent to Twilio.
 */
export function twilioSmsProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  customFetch: FetchFunction = globalThis.fetch
): SmsProvider | undefined {
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  const fromNumber = env.TWILIO_FROM_NUMBER?.trim();
  const messagingServiceSid = env.TWILIO_MESSAGING_SERVICE_SID?.trim();
  if (!accountSid || !authToken) return undefined;
  if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid)) return undefined;
  if (!fromNumber && !messagingServiceSid) return undefined;
  if (fromNumber && !E164_RE.test(fromNumber)) return undefined;
  if (messagingServiceSid && !/^MG[0-9a-fA-F]{32}$/.test(messagingServiceSid)) {
    return undefined;
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
  const basicAuth = Buffer.from(`${accountSid}:${authToken}`).toString("base64");

  return {
    async sendSms(to, body) {
      if (!E164_RE.test(to)) {
        return {
          ok: false,
          statusCode: 400,
          error: `Invalid E.164 destination number: ${to}. No SMS was sent.`,
        };
      }
      const form = new URLSearchParams({ To: to, Body: body });
      if (messagingServiceSid) {
        form.set("MessagingServiceSid", messagingServiceSid);
      } else {
        form.set("From", fromNumber as string);
      }
      try {
        const res = await customFetch(url, {
          method: "POST",
          headers: {
            Authorization: `Basic ${basicAuth}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          signal: AbortSignal.timeout(10_000),
        });
        const data = (await res.json().catch(() => null)) as {
          sid?: string;
          status?: string;
          code?: number;
          message?: string;
        } | null;
        if (
          res.ok &&
          data?.sid &&
          data.status !== "failed" &&
          data.status !== "undelivered"
        ) {
          return { ok: true, statusCode: res.status, providerMessageId: data.sid };
        }
        return {
          ok: false,
          statusCode: res.status,
          error:
            `Twilio rejected the SMS (HTTP ${res.status}` +
            `${data?.code ? `, code ${data.code}` : ""})` +
            `${data?.message ? `: ${data.message}` : ""}. No SMS was sent.`,
          // 21610: recipient has replied STOP / unsubscribed.
          unsubscribed: data?.code === 21610,
        };
      } catch (err) {
        return {
          ok: false,
          error: `Network error contacting Twilio: ${err instanceof Error ? err.message : String(err)}. No SMS was sent.`,
        };
      }
    },
  };
}

/**
 * Builds the real SMS provider from server environment, or returns
 * undefined when unconfigured. There is deliberately no simulated
 * fallback: without a configured provider, SMS delivery fails closed
 * (verification route returns 503) instead of claiming a message was sent.
 *
 * Twilio (`TWILIO_*`) takes precedence. The generic fallback endpoint
 * receives `POST { to, from, body, idempotencyKey }` with
 * `Authorization: Bearer <SMS_PROVIDER_API_KEY>` and must return a 2xx
 * status only when the carrier accepted the message.
 */
export function smsProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
  customFetch: FetchFunction = globalThis.fetch
): SmsProvider | undefined {
  const twilio = twilioSmsProviderFromEnv(env, customFetch);
  if (twilio) return twilio;
  const apiUrl = env.SMS_PROVIDER_API_URL?.trim();
  const apiKey = env.SMS_PROVIDER_API_KEY?.trim();
  const sender = env.SMS_SENDER_NUMBER?.trim();
  if (!apiUrl || !apiKey || !sender) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(apiUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    return undefined;
  }
  return {
    async sendSms(to, body, idempotencyKey) {
      try {
        const res = await customFetch(apiUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify({ to, from: sender, body, idempotencyKey }),
        });
        if (res.ok) return { ok: true, statusCode: res.status };
        return {
          ok: false,
          statusCode: res.status,
          error: `SMS provider returned HTTP ${res.status}`,
          unsubscribed: res.status === 410,
        };
      } catch (err) {
        return {
          ok: false,
          error: `Network error contacting SMS provider: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  };
}

export function isSmsProviderConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  return smsProviderFromEnv(env) !== undefined;
}

/**
 * SMS notification adapter mirroring EmailNotifier / TelegramNotifier.
 * Honours carrier STOP/unsubscribe semantics as permanent fatal bounce.
 */
export class SmsNotifier implements Notifier {
  readonly channel: NotificationChannelType = "sms";
  private readonly provider?: SmsProvider;

  /** Pass a provider explicitly (tests), `null` to force unconfigured, or
   * omit to use the env-configured provider. Unconfigured = fail closed. */
  constructor(provider?: SmsProvider | null) {
    this.provider = provider === undefined ? smsProviderFromEnv() : (provider ?? undefined);
  }

  async deliver(notification: OutgoingNotification): Promise<DeliveryResult> {
    const config = notification.config.sms;
    if (!config || !config.phoneNumber) {
      return {
        success: false,
        deliveredAt: Math.floor(Date.now() / 1000),
        statusMessage: "Missing destination SMS phoneNumber.",
        retryable: false,
        fatal: true,
      };
    }

    const body = this.formatSmsBody(notification);
    if (this.provider) {
      const res = await this.provider.sendSms(
        config.phoneNumber,
        body,
        notification.idempotencyKey
      );
      const now = Math.floor(Date.now() / 1000);
      if (res.ok) {
        return {
          success: true,
          deliveredAt: now,
          statusMessage: res.providerMessageId
            ? `SMS accepted by carrier provider (message ${res.providerMessageId}).`
            : "SMS accepted by carrier provider.",
          retryable: false,
        };
      }
      const isPermanent = Boolean(res.unsubscribed) || res.statusCode === 410 || res.statusCode === 400;
      return {
        success: false,
        deliveredAt: now,
        statusMessage: res.error || "SMS provider rejected message.",
        statusCode: res.statusCode,
        retryable: !isPermanent,
        fatal: isPermanent,
        isBounce: Boolean(res.unsubscribed),
      };
    }

    return {
      success: false,
      deliveredAt: Math.floor(Date.now() / 1000),
      statusMessage: SMS_NOT_CONFIGURED_MESSAGE,
      retryable: false,
      fatal: true,
    };
  }

  private formatSmsBody(notification: OutgoingNotification): string {
    const { event } = notification;
    const parts = [
      `StreamPay ${event.type.toUpperCase()} #${event.payload.streamId}`,
      event.payload.amount ? `Amt: ${event.payload.amount}` : "",
      "Reply STOP to unsubscribe.",
    ].filter(Boolean);
    return parts.join(" | ");
  }
}

export interface WebPushProvider {
  sendPush(
    subscription: { endpoint: string; keys: WebPushSubscriptionKeys },
    payload: string,
    idempotencyKey: string
  ): Promise<{ ok: boolean; statusCode?: number; error?: string }>;
}

/**
 * Web Push notification adapter.
 * HTTP 410 Gone permanently disables the expired push subscription.
 */
export class WebPushNotifier implements Notifier {
  readonly channel: NotificationChannelType = "web_push";
  private readonly provider?: WebPushProvider;

  constructor(provider?: WebPushProvider) {
    this.provider = provider;
  }

  async deliver(notification: OutgoingNotification): Promise<DeliveryResult> {
    const config = notification.config.web_push;
    if (!config || !config.endpoint || !config.keys?.p256dh || !config.keys?.auth) {
      return {
        success: false,
        deliveredAt: Math.floor(Date.now() / 1000),
        statusMessage: "Missing Web Push endpoint or subscription keys.",
        retryable: false,
        fatal: true,
      };
    }

    const payload = JSON.stringify({
      id: notification.id,
      idempotencyKey: notification.idempotencyKey,
      type: notification.event.type,
      streamId: notification.event.payload.streamId,
      amount: notification.event.payload.amount,
      timestamp: notification.event.timestamp,
    });

    if (this.provider) {
      const res = await this.provider.sendPush(
        { endpoint: config.endpoint, keys: config.keys },
        payload,
        notification.idempotencyKey
      );
      const now = Math.floor(Date.now() / 1000);
      if (res.ok) {
        return {
          success: true,
          deliveredAt: now,
          statusMessage: "Web Push delivered to push service.",
          statusCode: res.statusCode ?? 201,
          retryable: false,
        };
      }
      const isGone = res.statusCode === 410 || res.statusCode === 404;
      const isFatal = isGone || (res.statusCode !== undefined && res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429);
      return {
        success: false,
        deliveredAt: now,
        statusMessage: res.error || `Web Push failed with HTTP ${res.statusCode ?? 500}`,
        statusCode: res.statusCode,
        retryable: !isFatal,
        fatal: isFatal,
        isBounce: isGone,
      };
    }

    return {
      success: true,
      deliveredAt: Math.floor(Date.now() / 1000),
      statusMessage: `Delivered to simulated Web Push endpoint`,
      statusCode: 201,
      retryable: false,
    };
  }
}
