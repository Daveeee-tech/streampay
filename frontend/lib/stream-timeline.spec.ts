import { describe, expect, it } from "vitest";

import {
  assessTimelineFreshness,
  buildFallbackTimeline,
  buildTimeline,
  paginateTimeline,
  relativeLedgerTime,
  type TimelineSourceEvent,
} from "./stream-timeline";
import type { StreamView } from "./stream-types";

const SENDER = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";
const RECIPIENT = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";

function at(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function event(
  seq: number,
  name: string,
  ledger: number,
  seconds: number,
  payload: Record<string, unknown>
): TimelineSourceEvent {
  return {
    seq,
    event_id: `evt-${seq}`,
    name,
    ledger,
    ledger_closed_at: at(seconds),
    tx_hash: `tx${seq}`,
    payload,
  };
}

/** Seeded history: create 360000/3600s, withdraw, top-up, pause/resume, cancel. */
function seededHistory(): TimelineSourceEvent[] {
  return [
    event(1, "stream_created", 100, 1000, {
      sender: SENDER, recipient: RECIPIENT, deposit: "360000",
      start_time: 1000, end_time: 4600, cancelable: true,
    }),
    event(2, "withdrawn", 110, 1900, {
      recipient: RECIPIENT, amount: "90000", withdrawn_total: "90000",
    }),
    event(3, "stream_topped_up", 120, 1900, {
      sender: SENDER, amount: "360000", new_deposit: "720000",
    }),
    event(4, "stream_paused", 130, 2800, { paused_at: 2800 }),
    event(5, "stream_resumed", 140, 3700, { new_end_time: 5500 }),
    event(6, "batch_withdraw_summary", 150, 4600, {
      recipient: RECIPIENT,
      settled: [{ stream_id: 7, amount: "10000" }, { stream_id: 8, amount: "5" }],
      total: "10005",
    }),
    event(7, "stream_cancelled", 160, 4600, {
      cancelled_by: SENDER, recipient_amount: "1000", sender_amount: "2000",
    }),
  ];
}

describe("buildTimeline", () => {
  it("reconstructs a seeded multi-event history exactly", () => {
    const entries = buildTimeline(seededHistory(), "7");
    expect(entries.map((e) => e.kind)).toEqual([
      "created", "withdrawn", "topped_up", "paused", "resumed", "withdrawn", "cancelled",
    ]);
    // After creation: nothing accrued yet.
    expect(entries[0]!.totalsAfter).toMatchObject({
      deposit: 360000n, withdrawn: 0n, accrued: 0n, refundable: 360000n,
    });
    // At t=1900 (900s elapsed): accrued 90000, all withdrawn.
    expect(entries[1]!.totalsAfter.accrued).toBe(90000n);
    expect(entries[1]!.totalsAfter.withdrawn).toBe(90000n);
    expect(entries[1]!.totalsAfter.claimable).toBe(0n);
    expect(entries[1]!.segmentBefore?.accruedDelta).toBe(90000n);
    expect(entries[1]!.segmentBefore?.ratePerSecond).toBe(100n);
    // Top-up doubles the deposit.
    expect(entries[2]!.totalsAfter.deposit).toBe(720000n);
    // Batch summary only counts this stream's settlement.
    expect(entries[5]!.amount).toBe(10000n);
    expect(entries[5]!.totalsAfter.withdrawn).toBe(100000n);
    // Cancel: recipient amount added to withdrawn, terminal totals zeroed.
    const last = entries[6]!;
    expect(last.totalsAfter.withdrawn).toBe(101000n);
    expect(last.totalsAfter.claimable).toBe(0n);
    expect(last.totalsAfter.refundable).toBe(0n);
    expect(last.txHash).toBe("tx7");
    expect(last.actor).toBe(SENDER);
  });

  it("paused intervals do not accrue", () => {
    const entries = buildTimeline(seededHistory(), "7");
    const resumed = entries[4]!;
    // Segment pause->resume is 900s wall time, 0 active seconds.
    expect(resumed.segmentBefore?.activeSeconds).toBe(0n);
    expect(resumed.segmentBefore?.accruedDelta).toBe(0n);
  });

  it("resume shifts both window ends: accrued does not drop", () => {
    const entries = buildTimeline(seededHistory(), "7");
    // Pause at t=2800: deposit 720000 over [1000,4600), 1800s elapsed.
    expect(entries[3]!.totalsAfter.accrued).toBe(360000n);
    // Resume at t=3700 shifts window to [1900,5500): same 1800s elapsed,
    // accrued unchanged (was 288000 when only the end moved).
    expect(entries[4]!.totalsAfter.accrued).toBe(360000n);
    expect(entries[4]!.totalsAfter.claimable).toBe(270000n);
    expect(entries[4]!.totalsAfter.refundable).toBe(360000n);
    // Batch withdraw at t=4600: 2700s elapsed of 3600 -> 540000 accrued.
    expect(entries[5]!.totalsAfter.accrued).toBe(540000n);
    expect(entries[5]!.totalsAfter.claimable).toBe(440000n);
    expect(entries[5]!.totalsAfter.refundable).toBe(180000n);
  });

  it("rate change uses segments/owed_at_change, never re-prices the past", () => {
    const entries = buildTimeline([
      event(1, "stream_created", 100, 1000, {
        sender: SENDER, recipient: RECIPIENT, deposit: "360000",
        start_time: 1000, end_time: 4600,
      }),
      // At t=2800 owed is 180000 (1800s @100/s); new rate 50/s over the
      // remaining 1800s reserves 90000; deposit becomes 270000.
      event(2, "rate_change_accepted", 110, 2800, {
        accepted_by: RECIPIENT, new_amount_per_second: "50",
        effective_from: 2800, owed_at_change: "180000",
        reserved_at_new_rate: "90000", adjustment: "-90000",
        deposit: "270000",
      }),
      event(3, "withdrawn", 120, 3700, {
        recipient: RECIPIENT, amount: "225000", withdrawn_total: "225000",
      }),
      event(4, "stream_swept", 130, 4600, { refund_target: SENDER }),
    ], "7");
    // Accrued at acceptance is exactly owed_at_change, not 270000*1800/3600.
    expect(entries[1]!.totalsAfter).toMatchObject({
      deposit: 270000n, accrued: 180000n, claimable: 180000n, refundable: 90000n,
    });
    // Half the tail elapsed: 180000 + 45000.
    expect(entries[2]!.totalsAfter.accrued).toBe(225000n);
    expect(entries[2]!.totalsAfter.claimable).toBe(0n);
    expect(entries[2]!.segmentBefore?.accruedDelta).toBe(45000n);
    expect(entries[2]!.segmentBefore?.ratePerSecond).toBe(50n);
    // Full deposit accrued by end.
    expect(entries[3]!.totalsAfter.accrued).toBe(270000n);
  });

  it("unknown/future event types render generically, never crash", () => {
    const entries = buildTimeline([
      ...seededHistory().slice(0, 1),
      event(99, "some_future_event", 200, 2000, { amount: "42", sender: SENDER }),
    ], "7");
    expect(entries[1]!.kind).toBe("generic");
    expect(entries[1]!.amount).toBe(42n);
  });

  it("creation-only and terminal-after-depletion histories work", () => {
    const createdOnly = buildTimeline(seededHistory().slice(0, 1), "7");
    expect(createdOnly).toHaveLength(1);
    const swept = buildTimeline([
      ...seededHistory().slice(0, 1),
      event(2, "stream_swept", 300, 4600, { refund_target: SENDER, depleted: true }),
    ], "7");
    expect(swept[1]!.kind).toBe("swept");
    expect(swept[1]!.totalsAfter.claimable).toBe(0n);
  });

  it("dedupe + ledger ordering interleaves core/admin events", () => {
    const history = seededHistory();
    const shuffled = [...history].reverse();
    shuffled.push(history[1]!); // duplicate replay
    const entries = buildTimeline(shuffled, "7");
    expect(entries.map((e) => e.ledger)).toEqual([100, 110, 120, 130, 140, 150, 160]);
  });
});

describe("fallback + freshness (data honesty)", () => {
  const stream: StreamView = {
    id: "7", sender: SENDER, recipient: RECIPIENT, token: "C",
    deposit: "360000", withdrawn: "90000",
    startTime: 1000, endTime: 4600, cancelable: true, status: "Active",
  };

  it("indexer-down fallback is a labelled snapshot, no fabricated history", () => {
    const entries = buildFallbackTimeline(stream, 1900n);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.kind).toBe("snapshot");
    expect(entries[0]!.timeKind).toBe("snapshot");
    // Only deposit/withdrawn are known from a contract read; the rest is
    // unknown, never derived from the deposit-over-window formula.
    expect(entries[0]!.totalsAfter).toEqual({
      deposit: 360000n, withdrawn: 90000n,
      accrued: null, claimable: null, refundable: null,
    });
  });

  it("fallback never overstates claimable on paused/rate-changed streams", () => {
    // A stream paused at t=1900 (900s in, 90000 accrued, all withdrawn) or
    // rate-changed down mid-window: a StreamView carries neither
    // paused_at nor rate segments, so at t=3700 the naive formula
    // (360000 over [1000,4600)) would claim 270000 accrued / 180000
    // claimable — more than the contract owes. The snapshot must not
    // present that number at any point in or after the window.
    for (const now of [1900n, 3700n, 4600n, 999999n]) {
      const entries = buildFallbackTimeline(stream, now);
      expect(entries[0]!.totalsAfter.accrued).toBeNull();
      expect(entries[0]!.totalsAfter.claimable).toBeNull();
      expect(entries[0]!.totalsAfter.refundable).toBeNull();
      expect(entries[0]!.totalsAfter.deposit).toBe(360000n);
      expect(entries[0]!.totalsAfter.withdrawn).toBe(90000n);
    }
  });

  it("lagging and unavailable states are explicit", () => {
    expect(assessTimelineFreshness({ lastSyncedLedger: 100, tipLedger: 200 }))
      .toMatchObject({ state: "lagging", lagLedgers: 100 });
    expect(assessTimelineFreshness({ lastSyncedLedger: 100, tipLedger: 105 }))
      .toMatchObject({ state: "live" });
    expect(assessTimelineFreshness({ lastSyncedLedger: null, tipLedger: null, error: "down" }))
      .toMatchObject({ state: "unavailable" });
    // Missing either side of the synced-vs-tip pair is unknown, not live.
    expect(assessTimelineFreshness({ lastSyncedLedger: 100, tipLedger: null }))
      .toMatchObject({ state: "unknown" });
    expect(assessTimelineFreshness({ lastSyncedLedger: null, tipLedger: 200 }))
      .toMatchObject({ state: "unknown" });
  });
});

describe("pagination + relative time", () => {
  it("100+ events paginate responsively", () => {
    const many = Array.from({ length: 237 }, (_, i) =>
      event(i + 1, "withdrawn", 100 + i, 1000 + i, { amount: "1" })
    );
    const entries = buildTimeline(many, "7");
    expect(entries).toHaveLength(237);
    const page = paginateTimeline(entries, 4, 50);
    expect(page.pageCount).toBe(5);
    expect(page.items).toHaveLength(37);
    expect(paginateTimeline(entries, 99, 50).page).toBe(4);
  });

  it("clock skew clamps future ledger times", () => {
    expect(relativeLedgerTime(2000n, 1000n)).toEqual({ value: 0, unit: "second" });
    expect(relativeLedgerTime(1000n, 4600n)).toEqual({ value: 1, unit: "hour" });
  });
});
