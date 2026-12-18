import type { WebhookEventEnvelope } from "../webhooks/types.js";

export const AUTOMATION_SCHEMA_VERSION = "1.0.0";

export const CANONICAL_TRIGGER_EVENTS = [
  "stream_created",
  "stream_withdrawn",
  "stream_cancelled",
  "stream_paused",
  "stream_ending_soon",
] as const;

export type CanonicalTriggerEvent = (typeof CANONICAL_TRIGGER_EVENTS)[number];

export interface AutomationPollItem extends WebhookEventEnvelope {
  /** Stable deduplication key across webhook replays and polling overlap. */
  dedupe_key: string;
  schema_version: string;
  cursor: string;
}

export interface AutomationPollResponse {
  schema_version: string;
  items: AutomationPollItem[];
  next_cursor: string | null;
  has_more: boolean;
  resync_required: false;
}

export interface AutomationPollResyncResponse {
  schema_version: string;
  resync_required: true;
  code: "cursor_expired";
  message: string;
  resync_cursor: string;
  oldest_available_timestamp: number;
}

export interface RawIndexedEvent {
  id: string;
  name: string;
  streamId: string | null;
  ledgerClosedAt: string;
  data: Record<string, unknown>;
}

export interface DraftStreamIntentInput {
  recipient: string;
  token: string;
  amount: string;
  duration_seconds: number;
  memo?: string;
  app_base_url?: string;
}

export interface DraftStreamIntentResult {
  schema_version: string;
  custodial: false;
  signing_required_by: "user_wallet";
  draft_url: string;
  params: {
    recipient: string;
    token: string;
    amount: string;
    duration_seconds: number;
    memo?: string;
  };
}

export interface AccrualSnapshot {
  stream_id: string;
  sender: string;
  recipient: string;
  token: string;
  deposit: string;
  withdrawn: string;
  accrued_estimate: string;
  remaining: string;
  status: string;
  computed_at: number;
}

export function encodePollCursor(timestampSec: number, eventId: string): string {
  return Buffer.from(JSON.stringify({ t: timestampSec, id: eventId }), "utf8").toString("base64url");
}

export function decodePollCursor(cursor: string): { t: number; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t === "number" && Number.isFinite(parsed.t) && typeof parsed.id === "string") {
      return { t: parsed.t, id: parsed.id };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Maps an indexed event to the exact canonical webhook envelope shape plus a stable dedupe_key.
 */
export function mapEventToAutomationItem(event: RawIndexedEvent): AutomationPollItem {
  const ts = Math.floor(new Date(event.ledgerClosedAt).getTime() / 1000) || Math.floor(Date.now() / 1000);
  const canonicalName = normalizeTriggerEventName(event.name);
  return {
    event_id: event.id,
    event_type: canonicalName,
    stream_id: event.streamId,
    timestamp: ts,
    payload: event.data,
    dedupe_key: `${event.id}:${canonicalName}`,
    schema_version: AUTOMATION_SCHEMA_VERSION,
    cursor: encodePollCursor(ts, event.id),
  };
}

export function normalizeTriggerEventName(rawName: string): string {
  const lowered = rawName.trim().toLowerCase();
  switch (lowered) {
    case "created":
    case "create":
    case "stream_created":
      return "stream_created";
    case "withdrawn":
    case "withdraw":
    case "stream_withdrawn":
      return "stream_withdrawn";
    case "cancelled":
    case "canceled":
    case "cancel":
    case "stream_cancelled":
      return "stream_cancelled";
    case "paused":
    case "pause":
    case "stream_paused":
      return "stream_paused";
    case "ending_soon":
    case "stream_ending_soon":
      return "stream_ending_soon";
    default:
      return lowered;
  }
}

/** Raw indexed event names that normalize to each canonical trigger event. */
export const RAW_EVENT_NAMES_BY_CANONICAL: Record<string, string[]> = {
  stream_created: ["created", "create", "stream_created"],
  stream_withdrawn: ["withdrawn", "withdraw", "stream_withdrawn"],
  stream_cancelled: ["cancelled", "canceled", "cancel", "stream_cancelled"],
  stream_paused: ["paused", "pause", "stream_paused"],
  stream_ending_soon: ["ending_soon", "stream_ending_soon"],
};

/**
 * Raw `events.name` values matching the requested canonical event types, so
 * the polling route can filter in SQL before paging instead of filtering a
 * fixed-size window in memory (which starved newer events).
 */
export function rawEventNamesForTypes(eventTypes: string[]): string[] {
  const names = new Set<string>();
  for (const type of eventTypes) {
    const canonical = normalizeTriggerEventName(type);
    for (const raw of RAW_EVENT_NAMES_BY_CANONICAL[canonical] ?? [canonical]) names.add(raw);
  }
  return [...names];
}

/**
 * Polls canonical automation events with cursor pagination, dedupe keys, and explicit
 * cursor-expiry resync detection (never silent gaps).
 */
export function pollAutomationEvents(
  events: RawIndexedEvent[],
  options: {
    cursor?: string;
    limit?: number;
    eventTypes?: string[];
    retentionWindowSec?: number;
    nowSec?: number;
  } = {},
): AutomationPollResponse | AutomationPollResyncResponse {
  const limit = Math.min(100, Math.max(1, options.limit ?? 25));
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const retentionWindowSec = options.retentionWindowSec ?? 7 * 24 * 60 * 60; // 7 days
  const oldestAllowedTs = nowSec - retentionWindowSec;

  const mapped = events
    .map(mapEventToAutomationItem)
    .sort((a, b) => (a.timestamp !== b.timestamp ? a.timestamp - b.timestamp : a.event_id.localeCompare(b.event_id)));

  const filterSet =
    options.eventTypes && options.eventTypes.length > 0
      ? new Set(options.eventTypes.map(normalizeTriggerEventName))
      : null;

  let startIndex = 0;
  if (options.cursor) {
    const decoded = decodePollCursor(options.cursor);
    if (!decoded || decoded.t < oldestAllowedTs) {
      const latest = mapped[mapped.length - 1];
      return {
        schema_version: AUTOMATION_SCHEMA_VERSION,
        resync_required: true,
        code: "cursor_expired",
        message:
          "Polling cursor is expired or malformed. Reset your stored cursor to resync_cursor and resume polling.",
        resync_cursor: latest ? latest.cursor : encodePollCursor(nowSec, ""),
        oldest_available_timestamp: oldestAllowedTs,
      };
    }

    startIndex = mapped.findIndex(
      (item) =>
        item.timestamp > decoded.t ||
        (item.timestamp === decoded.t && item.event_id > decoded.id),
    );
    if (startIndex === -1) {
      return {
        schema_version: AUTOMATION_SCHEMA_VERSION,
        items: [],
        next_cursor: options.cursor,
        has_more: false,
        resync_required: false,
      };
    }
  }

  const filtered = mapped
    .slice(startIndex)
    .filter((item) => (!filterSet ? true : filterSet.has(item.event_type)));

  const page = filtered.slice(0, limit);
  const hasMore = filtered.length > limit;
  const nextCursor = page.length > 0 ? page[page.length - 1].cursor : (options.cursor ?? null);

  return {
    schema_version: AUTOMATION_SCHEMA_VERSION,
    items: page,
    next_cursor: nextCursor,
    has_more: hasMore,
    resync_required: false,
  };
}

/**
 * Computes an idempotent read-only accrual snapshot for automation actions.
 */
export function computeAccrualSnapshot(
  stream: {
    id: string;
    sender: string;
    recipient: string;
    token: string;
    deposit: string;
    withdrawn: string;
    start_time: number;
    end_time: number;
    status: string;
  },
  nowSec: number = Math.floor(Date.now() / 1000),
): AccrualSnapshot {
  const deposit = BigInt(stream.deposit || "0");
  const withdrawn = BigInt(stream.withdrawn || "0");
  const duration = BigInt(Math.max(1, stream.end_time - stream.start_time));
  const elapsed = BigInt(
    Math.max(0, Math.min(stream.end_time - stream.start_time, nowSec - stream.start_time)),
  );
  const vested = stream.status === "cancelled" ? withdrawn : (deposit * elapsed) / duration;
  const accrued = vested > withdrawn ? vested - withdrawn : 0n;
  const remaining = deposit > withdrawn ? deposit - withdrawn : 0n;

  return {
    stream_id: stream.id,
    sender: stream.sender,
    recipient: stream.recipient,
    token: stream.token,
    deposit: deposit.toString(),
    withdrawn: withdrawn.toString(),
    accrued_estimate: accrued.toString(),
    remaining: remaining.toString(),
    status: stream.status,
    computed_at: nowSec,
  };
}

/**
 * Safe write-adjacent action: generates a shareable draft stream link/intent.
 * Never performs custodial signing; the user reviews and signs in their own wallet.
 */
export function buildDraftStreamIntent(input: DraftStreamIntentInput): DraftStreamIntentResult {
  if (!input.recipient || !/^G[A-Z2-7]{55}$/.test(input.recipient.trim())) {
    throw new Error("Invalid recipient Stellar address (expected G... public key).");
  }
  if (!input.token || input.token.trim().length === 0) {
    throw new Error("Token identifier is required.");
  }
  if (!input.amount || !/^\d+(\.\d+)?$/.test(input.amount.trim()) || Number(input.amount) <= 0) {
    throw new Error("Amount must be a positive numeric string.");
  }
  if (!Number.isFinite(input.duration_seconds) || input.duration_seconds <= 0) {
    throw new Error("duration_seconds must be a positive number.");
  }

  const baseUrl = (input.app_base_url || "https://app.streampay.io").replace(/\/+$/, "");
  const params = new URLSearchParams({
    recipient: input.recipient.trim(),
    token: input.token.trim(),
    amount: input.amount.trim(),
    duration: String(Math.floor(input.duration_seconds)),
  });
  if (input.memo && input.memo.trim().length > 0) {
    params.set("memo", input.memo.trim().slice(0, 64));
  }

  return {
    schema_version: AUTOMATION_SCHEMA_VERSION,
    custodial: false,
    signing_required_by: "user_wallet",
    draft_url: `${baseUrl}/create?${params.toString()}`,
    params: {
      recipient: input.recipient.trim(),
      token: input.token.trim(),
      amount: input.amount.trim(),
      duration_seconds: Math.floor(input.duration_seconds),
      ...(input.memo?.trim() ? { memo: input.memo.trim().slice(0, 64) } : {}),
    },
  };
}

