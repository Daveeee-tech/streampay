/**
 * Core type definitions for StreamPay event notifications.
 */

export type NotificationChannelType = "webhook" | "email" | "telegram" | "sms" | "web_push";

export type StreamEventType =
  | "claim"       // Recipient claimed/withdrew accrued funds
  | "liveness"    // TTL Sentinel warning/critical cliff alert
  | "cancel"      // Stream was cancelled
  | "created"     // New stream created
  | "topped_up"   // Additional funds deposited into stream
  | "paused"      // Stream was paused
  | "resumed";    // Stream was resumed

export type NotificationDigestOption = "instant" | "hourly_digest" | "daily_digest";

export type SubscriptionStatus = "active" | "paused" | "bounced" | "unsubscribed";

export interface WebhookConfig {
  url: string;
  secret: string; // Used for HMAC-SHA256 signature
  customHeaders?: Record<string, string>;
}

export interface EmailConfig {
  email: string;
  digest: NotificationDigestOption;
}

export interface TelegramConfig {
  chatId: string;
  handle?: string;
}

export interface SmsConfig {
  phoneNumber: string; // E.164 format e.g. +15551234567
}

export interface WebPushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface WebPushConfig {
  endpoint: string;
  keys: WebPushSubscriptionKeys;
}

export interface QuietHoursConfig {
  enabled: boolean;
  startHour: number; // 0..23 in `timezone`
  endHour: number;   // 0..23 in `timezone`
  timezone: string;  // IANA timezone e.g. "UTC", "America/New_York"
}

export interface SubscriptionConfig {
  webhook?: WebhookConfig;
  email?: EmailConfig;
  telegram?: TelegramConfig;
  sms?: SmsConfig;
  web_push?: WebPushConfig;
}

export interface StreamEventPayload {
  streamId: string;
  sender: string;
  recipient: string;
  token: string;
  deposit: string;
  withdrawn?: string;
  amount?: string;
  remainingLedgers?: number;
  reason?: string;
  txHash?: string;
}

export interface StreamEvent {
  id: string;
  type: StreamEventType;
  address: string; // The address associated with the event (sender or recipient)
  timestamp: number; // Unix seconds
  payload: StreamEventPayload;
}

export interface Subscription {
  id: string;
  address: string; // Stellar account address
  channel: NotificationChannelType;
  config: SubscriptionConfig;
  eventTypes: StreamEventType[];
  digest: NotificationDigestOption;
  status: SubscriptionStatus;
  verifiedAt: number;
  destinationVerified?: boolean;
  quietHours?: QuietHoursConfig;
  consecutiveFailures: number;
  lastDeliveredAt?: number;
  bounceReason?: string;
  unsubscribedAt?: number;
  unsubscribeReason?: string;
  /**
   * IANA time zone the digest schedule is evaluated in (e.g. "America/New_York").
   * Absent on subscriptions created before #875: those keep their original
   * behaviour exactly (the existing non-timezone digest queue and quiet hours).
   */
  timeZone?: string;
  /** Local hour (0-23) a `daily_digest` fires at. Only set alongside `timeZone`. */
  digestHourLocal?: number;
  /** Unix seconds of the next scheduled digest fire (timezone digests only). */
  nextDigestAt?: number;
  /** Unix seconds of the scheduled fire time of the last served digest period. */
  lastDigestPeriodAt?: number;
  /** Consecutive failed digest deliveries; cleared on success. */
  digestFailures?: number;
  /** Unix seconds when a failed digest is retried. */
  digestRetryAt?: number;
  /** Unix seconds of the period a pending retry belongs to (keeps its idempotency key). */
  digestRetryPeriodAt?: number;
  /** Total buffered digest events discarded (expired or over the buffer cap). */
  droppedDigestEvents?: number;
  /** The most recent discard of buffered digest events. */
  lastDigestDrop?: { reason: string; count: number; at: number };
  createdAt: number;
  updatedAt: number;
}

export interface DeliveryResult {
  success: boolean;
  deliveredAt: number;
  statusMessage: string;
  statusCode?: number;
  retryable: boolean;
  fatal?: boolean;
  isBounce?: boolean;
}

export interface OutgoingNotification {
  id: string;
  idempotencyKey: string;
  subscriptionId: string;
  address: string;
  channel: NotificationChannelType;
  event: StreamEvent;
  config: SubscriptionConfig;
  attempt: number;
  createdAt: number;
  /** Every event batched into this notification when it is a scheduled digest. */
  digestEvents?: StreamEvent[];
}

/**
 * Pluggable interface for channel delivery adapters.
 */
export interface Notifier {
  readonly channel: NotificationChannelType;
  deliver(notification: OutgoingNotification): Promise<DeliveryResult>;
}

export interface ChallengeMessage {
  address: string;
  nonce: string;
  timestamp: number;
  expiresAt: number;
  message: string;
}
