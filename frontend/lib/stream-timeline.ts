/**
 * Stream detail timeline model (#840).
 *
 * Merges indexer/contract events into one chronological, verifiable
 * timeline: creation, top-ups, pauses, rate changes, withdrawals
 * (including `withdraw_many` batch summaries), transfers, disputes, and
 * terminal events, with running withdrawn/claimable/refundable totals
 * after each event and the accrual segment since the previous event.
 *
 * Data honesty: this module never fabricates entries. When the indexer is
 * unavailable the caller renders {@link buildFallbackTimeline} — a single
 * clearly-labelled contract-read snapshot, not invented history — and
 * {@link assessTimelineFreshness} drives the stale/lagging badge.
 * Unknown/future event types render generically and never crash.
 *
 * Accrual between events uses `streamedAt` (lib/oracle.ts), the
 * vector-tested mirror of the contract formula (floor division, clamp),
 * mirroring the contract exactly: pause freezes accrual at `paused_at`,
 * resume shifts *both* window ends (and every rate segment) by the paused
 * length, and an accepted rate change installs the contract's piecewise
 * segments (head clipped untouched, tail reserved at the new rate) so
 * `owed_at_change` is never re-priced. Authoritative event fields
 * (`withdrawn_total`, `new_deposit`, cancel amounts) win over derived
 * values where present.
 */

import { streamedAt } from "./oracle.ts";
import type { StreamView } from "./stream-types.ts";

/** Raw event as served by the indexer replay/SSE surfaces. */
export interface TimelineSourceEvent {
  seq?: number;
  id?: string;
  event_id?: string;
  /** snake_case event key (`stream_created`, `withdrawn`, …). */
  name?: string;
  eventType?: string;
  ledger: number;
  ledger_closed_at?: string;
  ledgerClosedAt?: string;
  tx_hash?: string | null;
  txHash?: string | null;
  payload?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

export type TimelineKind =
  | "created"
  | "topped_up"
  | "withdrawn"
  | "paused"
  | "resumed"
  | "rate_change_proposed"
  | "rate_change_accepted"
  | "transfer"
  | "dispute"
  | "cancelled"
  | "depleted"
  | "swept"
  | "snapshot"
  | "generic";

export interface TimelineTotals {
  deposit: bigint;
  withdrawn: bigint;
  /**
   * Accrued/claimable/refundable are `null` when they cannot be derived
   * honestly from the available data (the indexer-down snapshot: see
   * {@link buildFallbackTimeline}). Unknown is shown as unknown — never
   * as a guessed number.
   */
  accrued: bigint | null;
  claimable: bigint | null;
  refundable: bigint | null;
}

export interface AccrualSegment {
  fromSeconds: bigint;
  toSeconds: bigint;
  /** Seconds accrual was running (paused time excluded). */
  activeSeconds: bigint;
  accruedDelta: bigint;
  /** deposit / duration at segment start, floor division. */
  ratePerSecond: bigint;
}

export interface TimelineEntry {
  id: string;
  kind: TimelineKind;
  rawType: string;
  ledger: number;
  /** Event time (ISO). `timeKind` says whether it is ledger time or the
   * local time a contract snapshot was read — never conflate the two. */
  ledgerClosedAt: string;
  timeKind: "ledger" | "snapshot";
  timestampSeconds: bigint;
  actor: string | null;
  amount: bigint | null;
  txHash: string | null;
  totalsAfter: TimelineTotals;
  segmentBefore: AccrualSegment | null;
}

const KIND_BY_TYPE: Record<string, TimelineKind> = {
  stream_created: "created",
  template_instantiated: "created",
  streams_created: "created",
  stream_topped_up: "topped_up",
  withdrawn: "withdrawn",
  batch_withdraw_summary: "withdrawn",
  sponsor_claim: "withdrawn",
  stream_paused: "paused",
  stream_resumed: "resumed",
  rate_change_proposed: "rate_change_proposed",
  rate_change_accepted: "rate_change_accepted",
  ownership_proposed: "transfer",
  ownership_accepted: "transfer",
  sender_transfer_proposed: "transfer",
  sender_transferred: "transfer",
  sender_transfer_expired: "transfer",
  stream_refund_target_changed: "transfer",
  dispute_raised: "dispute",
  dispute_resolved: "dispute",
  dispute_expired: "dispute",
  stream_cancelled: "cancelled",
  stream_swept: "swept",
};

function bigintField(data: Record<string, unknown>, ...names: string[]): bigint | null {
  for (const name of names) {
    const value = data[name];
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isFinite(value)) return BigInt(Math.trunc(value));
    if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  }
  return null;
}

function stringField(data: Record<string, unknown>, ...names: string[]): string | null {
  for (const name of names) {
    const value = data[name];
    if (typeof value === "string" && value) return value;
  }
  return null;
}

interface RateSegment {
  startTime: bigint;
  endTime: bigint;
  allocation: bigint;
  basisSeconds: bigint;
}

interface State {
  deposit: bigint;
  withdrawn: bigint;
  startTime: bigint;
  endTime: bigint;
  paused: boolean;
  pauseStartedAt: bigint | null;
  /** Piecewise schedule after a rate change; empty = single window. */
  segments: RateSegment[];
  lastEventAt: bigint | null;
  terminal: boolean;
}

function elapsedIn(now: bigint, start: bigint, end: bigint): bigint {
  if (now <= start) return 0n;
  if (now >= end) return end - start;
  return now - start;
}

function accruedAt(state: State, at: bigint): bigint {
  // Contract `accrual_now`: while paused, accrual is frozen at paused_at.
  const now =
    state.paused && state.pauseStartedAt !== null && at > state.pauseStartedAt
      ? state.pauseStartedAt
      : at;
  try {
    if (state.segments.length === 0) {
      const duration = state.endTime - state.startTime;
      if (duration <= 0n || state.deposit <= 0n) return 0n;
      return streamedAt(
        state.deposit,
        duration,
        elapsedIn(now, state.startTime, state.endTime)
      );
    }
    let total = 0n;
    for (const segment of state.segments) {
      total += streamedAt(
        segment.allocation,
        segment.basisSeconds > 1n ? segment.basisSeconds : 1n,
        elapsedIn(now, segment.startTime, segment.endTime)
      );
    }
    return total;
  } catch {
    return state.deposit;
  }
}

/** Current marginal rate for the segment label (allocation / basis). */
function currentRate(state: State, at: bigint): bigint {
  const segment = state.segments.find(
    (seg) => at >= seg.startTime && at < seg.endTime
  ) ?? state.segments[state.segments.length - 1];
  if (segment) {
    return segment.basisSeconds > 0n
      ? segment.allocation / segment.basisSeconds
      : 0n;
  }
  const duration = state.endTime - state.startTime;
  return duration > 0n ? state.deposit / duration : 0n;
}

function totals(state: State, at: bigint): TimelineTotals {
  const accrued = accruedAt(state, at);
  const claimable = state.terminal
    ? 0n
    : accrued > state.withdrawn
      ? accrued - state.withdrawn
      : 0n;
  const refundable = state.terminal
    ? 0n
    : state.deposit > accrued
      ? state.deposit - accrued
      : 0n;
  return {
    deposit: state.deposit,
    withdrawn: state.withdrawn,
    accrued,
    claimable,
    refundable,
  };
}

/**
 * Build the timeline from raw indexer events (any order; sorted by ledger,
 * then seq, then id — so core + admin events interleave by ledger order).
 * Duplicate ids are dropped (at-least-once replay).
 */
export function buildTimeline(
  events: readonly TimelineSourceEvent[],
  streamId?: string
): TimelineEntry[] {
  const normalized = events
    .map((event) => {
      const rawType = event.name ?? event.eventType ?? "unknown";
      const ledgerClosedAt = event.ledger_closed_at ?? event.ledgerClosedAt ?? "";
      const parsed = Date.parse(ledgerClosedAt);
      return {
        id: event.event_id ?? event.id ?? `${event.ledger}:${rawType}`,
        rawType,
        ledger: event.ledger,
        seq: event.seq ?? 0,
        ledgerClosedAt,
        timestampSeconds: Number.isNaN(parsed) ? 0n : BigInt(Math.floor(parsed / 1000)),
        txHash: event.tx_hash ?? event.txHash ?? null,
        data: event.payload ?? event.data ?? {},
      };
    })
    .sort(
      (a, b) =>
        a.ledger - b.ledger || a.seq - b.seq || a.id.localeCompare(b.id)
    );

  const state: State = {
    deposit: 0n,
    withdrawn: 0n,
    startTime: 0n,
    endTime: 0n,
    paused: false,
    pauseStartedAt: null,
    segments: [],
    lastEventAt: null,
    terminal: false,
  };
  const seen = new Set<string>();
  const entries: TimelineEntry[] = [];

  for (const event of normalized) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    const at = event.timestampSeconds;
    const data = event.data;

    // Accrual segment since the previous event (before applying this one).
    let segmentBefore: AccrualSegment | null = null;
    if (state.lastEventAt !== null && state.deposit > 0n) {
      const before = accruedAt(state, state.lastEventAt);
      const after = accruedAt(state, at);
      segmentBefore = {
        fromSeconds: state.lastEventAt,
        toSeconds: at,
        activeSeconds: state.paused
          ? 0n
          : at > state.lastEventAt
            ? at - state.lastEventAt
            : 0n,
        accruedDelta: after > before ? after - before : 0n,
        ratePerSecond: currentRate(state, state.lastEventAt),
      };
    }

    let actor: string | null = null;
    let amount: bigint | null = null;
    const kind = KIND_BY_TYPE[event.rawType] ?? "generic";

    switch (event.rawType) {
      case "stream_created":
      case "template_instantiated": {
        state.deposit = bigintField(data, "deposit") ?? state.deposit;
        state.startTime = bigintField(data, "start_time", "startTime") ?? at;
        state.endTime =
          bigintField(data, "end_time", "endTime") ??
          state.startTime + (bigintField(data, "duration") ?? 0n);
        state.segments = [];
        actor = stringField(data, "sender");
        amount = state.deposit;
        break;
      }
      case "stream_topped_up": {
        amount = bigintField(data, "amount");
        const newDeposit = bigintField(data, "new_deposit", "newDeposit");
        const added =
          amount ?? (newDeposit !== null ? newDeposit - state.deposit : 0n);
        state.deposit = newDeposit ?? state.deposit + added;
        // Contract `segments_after_topup`: added funds grow the tail segment.
        const tail = state.segments[state.segments.length - 1];
        if (tail && added !== 0n) tail.allocation += added;
        actor = stringField(data, "sender");
        break;
      }
      case "withdrawn":
      case "sponsor_claim": {
        amount = bigintField(data, "amount");
        const total = bigintField(data, "withdrawn_total", "withdrawnTotal");
        state.withdrawn = total ?? state.withdrawn + (amount ?? 0n);
        actor = stringField(data, "recipient", "beneficiary");
        break;
      }
      case "batch_withdraw_summary": {
        // withdraw_many summary from the admin contract: pick this stream.
        const settled = Array.isArray(data.settled) ? data.settled : [];
        for (const item of settled) {
          if (typeof item !== "object" || item === null) continue;
          const record = item as Record<string, unknown>;
          const id = record.stream_id ?? record.streamId;
          if (streamId === undefined || String(id) === streamId) {
            amount = bigintField(record, "amount");
            if (amount !== null) state.withdrawn += amount;
          }
        }
        actor = stringField(data, "recipient");
        break;
      }
      case "stream_paused": {
        state.paused = true;
        state.pauseStartedAt = bigintField(data, "paused_at", "pausedAt") ?? at;
        break;
      }
      case "stream_resumed": {
        // Contract shifts BOTH window ends (and every rate segment) by the
        // paused length inside the window; shifting only the end would
        // dilute the rate and make accrued drop at resume.
        const pausedAt = state.pauseStartedAt;
        const newEnd = bigintField(data, "new_end_time", "newEndTime");
        let shift = 0n;
        if (newEnd !== null && newEnd > state.endTime) {
          shift = newEnd - state.endTime;
        } else if (pausedAt !== null && pausedAt < state.endTime) {
          const from = pausedAt > state.startTime ? pausedAt : state.startTime;
          if (at > from) shift = at - from;
        }
        if (shift > 0n) {
          state.startTime += shift;
          state.endTime += shift;
          for (const segment of state.segments) {
            segment.startTime += shift;
            segment.endTime += shift;
          }
        }
        if (newEnd !== null) state.endTime = newEnd;
        state.paused = false;
        state.pauseStartedAt = null;
        break;
      }
      case "rate_change_proposed": {
        actor = stringField(data, "proposed_by", "proposedBy");
        amount = bigintField(data, "amount_per_second", "amountPerSecond");
        break;
      }
      case "rate_change_accepted": {
        actor = stringField(data, "accepted_by", "acceptedBy");
        amount = bigintField(data, "new_amount_per_second", "newAmountPerSecond");
        const deposit = bigintField(data, "deposit");
        const owed = bigintField(data, "owed_at_change", "owedAtChange");
        const reserved = bigintField(
          data,
          "reserved_at_new_rate",
          "reservedAtNewRate"
        );
        const effectiveFrom =
          bigintField(data, "effective_from", "effectiveFrom") ?? at;
        // Install the contract schedule (`segments_after_change`): prior
        // windows clipped at the boundary with allocation/basis untouched
        // (so owed_at_change is preserved exactly), tail reserved at the
        // new rate. Never re-price the past as newDeposit over full window.
        const boundary =
          effectiveFrom < state.startTime
            ? state.startTime
            : effectiveFrom > state.endTime
              ? state.endTime
              : effectiveFrom;
        const tailAllocation =
          reserved ??
          (amount !== null && state.endTime > boundary
            ? amount * (state.endTime - boundary)
            : deposit !== null && owed !== null
              ? deposit - owed
              : null);
        if (tailAllocation !== null && state.endTime > boundary) {
          const prior: RateSegment[] =
            state.segments.length > 0
              ? state.segments
              : [
                  {
                    startTime: state.startTime,
                    endTime: state.endTime,
                    allocation: state.deposit,
                    basisSeconds: state.endTime - state.startTime,
                  },
                ];
          const kept = prior
            .filter((seg) => seg.startTime < boundary)
            .map((seg) => ({
              ...seg,
              endTime: seg.endTime < boundary ? seg.endTime : boundary,
            }))
            .filter((seg) => seg.endTime > seg.startTime);
          kept.push({
            startTime: boundary,
            endTime: state.endTime,
            allocation: tailAllocation,
            basisSeconds: state.endTime - boundary,
          });
          state.segments = kept;
        }
        if (deposit !== null) state.deposit = deposit;
        else if (owed !== null && reserved !== null)
          state.deposit = owed + reserved;
        break;
      }
      case "dispute_raised":
      case "dispute_resolved":
      case "dispute_expired": {
        actor = stringField(data, "recipient", "sender");
        amount = bigintField(data, "bond", "recipient_share", "sender_share");
        break;
      }
      case "stream_cancelled": {
        actor = stringField(data, "cancelled_by", "cancelledBy");
        const recipientAmount = bigintField(data, "recipient_amount", "recipientAmount");
        amount = recipientAmount;
        if (recipientAmount !== null) state.withdrawn += recipientAmount;
        state.terminal = true;
        break;
      }
      case "stream_swept": {
        actor = stringField(data, "refund_target", "refundTarget");
        state.terminal = true;
        break;
      }
      default: {
        actor = stringField(
          data,
          "sender",
          "recipient",
          "actor",
          "proposed_by",
          "accepted_by",
          "sender_from",
          "current_owner",
          "previous_target"
        );
        amount = bigintField(data, "amount", "deposit", "refund");
        break;
      }
    }

    state.lastEventAt = at;
    entries.push({
      id: event.id,
      kind,
      rawType: event.rawType,
      ledger: event.ledger,
      ledgerClosedAt: event.ledgerClosedAt,
      timeKind: "ledger",
      timestampSeconds: at,
      actor,
      amount,
      txHash: event.txHash,
      totalsAfter: totals(state, at),
      segmentBefore,
    });
  }
  return entries;
}

/**
 * Indexer-down fallback: one labelled contract-read snapshot entry.
 * No history is invented.
 *
 * Only deposit and withdrawn are shown. Accrued/claimable/refundable are
 * `null` (unknown): a `StreamView` carries neither `paused_at` nor the
 * rate segments, so the single-window formula (deposit over
 * [startTime, endTime) up to now) overstates claimable on a paused stream
 * (accrual is frozen at the pause point) and on a rate-changed stream
 * (the past was priced at the old rate). This snapshot is shown exactly
 * when the indexer is down and users cannot check it against history, so
 * it must not present a number the contract may not owe.
 */
export function buildFallbackTimeline(
  stream: StreamView,
  nowSeconds: bigint
): TimelineEntry[] {
  return [
    {
      id: `snapshot:${stream.id}`,
      kind: "snapshot",
      rawType: "contract_snapshot",
      ledger: 0,
      ledgerClosedAt: new Date(Number(nowSeconds) * 1000).toISOString(),
      timeKind: "snapshot",
      timestampSeconds: nowSeconds,
      actor: null,
      amount: null,
      txHash: null,
      totalsAfter: {
        deposit: BigInt(stream.deposit),
        withdrawn: BigInt(stream.withdrawn),
        accrued: null,
        claimable: null,
        refundable: null,
      },
      segmentBefore: null,
    },
  ];
}

export type TimelineFreshness =
  | { state: "live"; lastSyncedLedger: number; tipLedger: number }
  | { state: "lagging"; lastSyncedLedger: number; tipLedger: number; lagLedgers: number }
  | { state: "unknown"; lastSyncedLedger: number | null; tipLedger: number | null }
  | { state: "unavailable"; reason: string };

/** Data-honesty assessment: lagging/unavailable is surfaced, never hidden. */
export function assessTimelineFreshness(input: {
  lastSyncedLedger: number | null;
  tipLedger: number | null;
  lagThresholdLedgers?: number;
  error?: string;
}): TimelineFreshness {
  if (input.error) {
    return { state: "unavailable", reason: input.error };
  }
  // No real synced-vs-tip pair: say freshness is unknown, never "live".
  if (input.lastSyncedLedger === null || input.tipLedger === null) {
    return {
      state: "unknown",
      lastSyncedLedger: input.lastSyncedLedger,
      tipLedger: input.tipLedger,
    };
  }
  const threshold = input.lagThresholdLedgers ?? 12;
  if (input.tipLedger - input.lastSyncedLedger > threshold) {
    return {
      state: "lagging",
      lastSyncedLedger: input.lastSyncedLedger,
      tipLedger: input.tipLedger,
      lagLedgers: input.tipLedger - input.lastSyncedLedger,
    };
  }
  return {
    state: "live",
    lastSyncedLedger: input.lastSyncedLedger,
    tipLedger: input.tipLedger,
  };
}

/** Page slice for long histories (100+ events stay responsive). */
export function paginateTimeline<T>(
  entries: readonly T[],
  page: number,
  pageSize: number
): { items: T[]; page: number; pageCount: number; total: number } {
  const size = Math.max(1, pageSize);
  const pageCount = Math.max(1, Math.ceil(entries.length / size));
  const clamped = Math.min(Math.max(0, page), pageCount - 1);
  return {
    items: entries.slice(clamped * size, clamped * size + size),
    page: clamped,
    pageCount,
    total: entries.length,
  };
}

/**
 * Relative label for a ledger timestamp. Ledger time can be ahead of the
 * local clock (skew): future timestamps clamp to "just now" rather than
 * rendering a negative age. The absolute ledger time is always shown
 * alongside in the UI.
 */
export function relativeLedgerTime(
  ledgerSeconds: bigint,
  nowSeconds: bigint
): { value: number; unit: "second" | "minute" | "hour" | "day" } {
  const diff = nowSeconds > ledgerSeconds ? Number(nowSeconds - ledgerSeconds) : 0;
  if (diff < 60) return { value: diff, unit: "second" };
  if (diff < 3600) return { value: Math.floor(diff / 60), unit: "minute" };
  if (diff < 86400) return { value: Math.floor(diff / 3600), unit: "hour" };
  return { value: Math.floor(diff / 86400), unit: "day" };
}
