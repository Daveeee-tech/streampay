import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { AnalyticsStore } from "./store.js";
import type { JournalEvent, JournalSource } from "./types.js";

const BASE_SEC = 1_767_225_600;

function makeJournal(events: JournalEvent[]): JournalSource {
  return {
    journalAfterSeq(afterSeq: number, limit: number): JournalEvent[] {
      return events.filter((e) => e.seq > afterSeq).slice(0, limit);
    },
    journalTip(): { seq: number; ledger: number } {
      const last = events[events.length - 1];
      return last ? { seq: last.seq, ledger: last.ledger } : { seq: 0, ledger: 0 };
    },
  };
}

function jEvent(
  seq: number,
  name: string,
  ledger: number,
  streamId: string | null,
  payload: Record<string, unknown>,
  closedAtSec = BASE_SEC + ledger
): JournalEvent {
  return {
    seq,
    event_id: `ev-${seq}`,
    name,
    stream_id: streamId,
    ledger,
    ledger_cursor: String(ledger),
    ledger_closed_at: new Date(closedAtSec * 1000).toISOString(),
    payload,
  };
}

test("template analytics: incremental fold == full rebuild, per-token reconciliation, and median duration-to-cancel (#795)", () => {
  const events: JournalEvent[] = [
    jEvent(1, "template_approved", 10, null, { template_id: 1, version: 1, token: "CtokenA", duration: "1000" }),
    // Stream 1: template_instantiated arrives BEFORE stream_created, then topped up and completed
    jEvent(2, "template_instantiated", 11, "1", { template_id: 1, version: 1, stream_id: "1", deposit: "1000" }),
    jEvent(3, "stream_created", 11, "1", {
      sender: "Gsender1",
      recipient: "Grecip1",
      token: "CtokenA",
      deposit: "1000",
      start_time: String(BASE_SEC),
      end_time: String(BASE_SEC + 100),
    }),
    jEvent(4, "stream_topped_up", 12, "1", { sender: "Gsender1", amount: "200" }),
    jEvent(5, "withdrawn", 13, "1", { recipient: "Grecip1", amount: "1200", withdrawn_total: "1200" }),

    // Stream 2: stream_created arrives BEFORE template_instantiated, then cancelled at +40s
    jEvent(6, "stream_created", 14, "2", {
      sender: "Gsender2",
      recipient: "Grecip2",
      token: "CtokenA",
      deposit: "500",
      start_time: String(BASE_SEC),
      end_time: String(BASE_SEC + 100),
    }, BASE_SEC),
    jEvent(7, "template_instantiated", 14, "2", { template_id: 1, version: 1, stream_id: "2", deposit: "500" }, BASE_SEC),
    jEvent(8, "stream_cancelled", 20, "2", { recipient_amount: "200", sender_amount: "300" }, BASE_SEC + 40),

    // Stream 3: cancelled at +80s
    jEvent(9, "template_instantiated", 21, "3", { template_id: 1, version: 1, stream_id: "3", deposit: "600" }),
    jEvent(10, "stream_created", 21, "3", {
      sender: "Gsender3",
      recipient: "Grecip3",
      token: "CtokenA",
      deposit: "600",
      start_time: String(BASE_SEC),
      end_time: String(BASE_SEC + 100),
    }, BASE_SEC),
    jEvent(11, "stream_cancelled", 25, "3", { recipient_amount: "480", sender_amount: "120" }, BASE_SEC + 80),

    // Stream 4: active with partial withdrawal
    jEvent(12, "template_instantiated", 26, "4", { template_id: 1, version: 1, stream_id: "4", deposit: "400" }),
    jEvent(13, "stream_created", 26, "4", {
      sender: "Gsender4",
      recipient: "Grecip4",
      token: "CtokenA",
      deposit: "400",
      start_time: String(BASE_SEC),
      end_time: String(BASE_SEC + 100),
    }),
    jEvent(14, "withdrawn", 27, "4", { recipient: "Grecip4", amount: "100", withdrawn_total: "100" }),

    // Stream 5: active, brings (template 1, v1, CtokenA) to cohort size 5
    jEvent(15, "template_instantiated", 28, "5", { template_id: 1, version: 1, stream_id: "5", deposit: "300" }),
    jEvent(16, "stream_created", 28, "5", {
      sender: "Gsender5",
      recipient: "Grecip5",
      token: "CtokenA",
      deposit: "300",
      start_time: String(BASE_SEC),
      end_time: String(BASE_SEC + 100),
    }),

    // Stream 6: different token (CtokenB), cohort size 1 (< 5 -> suppressed!)
    jEvent(17, "template_instantiated", 29, "6", { template_id: 1, version: 1, stream_id: "6", deposit: "900" }),
    jEvent(18, "stream_created", 29, "6", {
      sender: "Gsender6",
      recipient: "Grecip6",
      token: "CtokenB",
      deposit: "900",
      start_time: String(BASE_SEC),
      end_time: String(BASE_SEC + 100),
    }),
  ];

  const journal = makeJournal(events);
  const incDb = new Database(":memory:");
  const incStore = new AnalyticsStore(incDb, journal, {
    config: { batchSize: 2, cohortMinSize: 5 },
    historyStartLedger: 1,
  });
  while (incStore.refreshOnce() !== null) {
    // fold incrementally 2 events at a time
  }
  const incrementalRows = incStore.readTemplates();

  const rebDb = new Database(":memory:");
  const rebStore = new AnalyticsStore(rebDb, journal, {
    config: { batchSize: 500, cohortMinSize: 5 },
    historyStartLedger: 1,
  });
  rebStore.rebuild("parity_check");
  const rebuiltRows = rebStore.readTemplates();

  assert.deepEqual(incrementalRows, rebuiltRows);
  assert.equal(incrementalRows.length, 2);

  // Cohort 1: (1, 1, CtokenA) — 5 instantiations >= 5
  const rowA = incrementalRows[0]!;
  assert.equal(rowA.suppressed, false);
  if (!rowA.suppressed) {
    assert.equal(rowA.token, "CtokenA");
    assert.equal(rowA.instantiations, 5n);
    assert.equal(rowA.active_streams, 2n); // streams 4 & 5
    assert.equal(rowA.completed_streams, 1n); // stream 1
    assert.equal(rowA.cancelled_streams, 2n); // streams 2 & 3
    // Reconcile per-token totals to stream-level sums:
    // funded: (1000+200) + 500 + 600 + 400 + 300 = 3000
    assert.equal(rowA.funded, 3000n);
    // claimed: 1200 + 100 = 1300
    assert.equal(rowA.claimed, 1300n);
    // settled: 200 + 480 = 680
    assert.equal(rowA.settled, 680n);
    // refunded: 300 + 120 = 420
    assert.equal(rowA.refunded, 420n);
    // cancel durations: [40, 80] -> median = (40 + 80) / 2 = 60
    assert.equal(rowA.median_duration_to_cancel_seconds, 60);
    // Privacy: no sender or recipient dimensions
    assert.equal("sender" in rowA, false);
    assert.equal("recipient" in rowA, false);
  }

  // Cohort 2: (1, 1, CtokenB) — 1 instantiation < 5 -> suppressed marker, NO zeroes
  const rowB = incrementalRows[1]!;
  assert.equal(rowB.suppressed, true);
  if (rowB.suppressed) {
    assert.equal(rowB.token, "CtokenB");
    assert.equal(rowB.suppression_reason, "cohort_below_threshold");
    assert.equal(rowB.min_cohort_size, 5);
    assert.equal("instantiations" in rowB, false);
    assert.equal("funded" in rowB, false);
  }
});
