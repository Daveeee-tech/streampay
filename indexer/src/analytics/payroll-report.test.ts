import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { AnalyticsStore } from "./store.js";
import type { JournalEvent } from "./types.js";

describe("AnalyticsStore.readPayrollReport (#802)", () => {
  it("reconciles 2 assets across 3 UTC monthly periods without summing across assets", () => {
    const db = new Database(":memory:");
    const events: JournalEvent[] = [
      {
        seq: 1,
        ledger: 100,
        event_ms: Date.UTC(2026, 0, 15, 12, 0, 0),
        event_type: "stream_created",
        stream_id: "s1",
        payload: {
          token: "USDC",
          sender: "GA",
          recipient: "GB",
          deposit: "1000",
          start_ms: Date.UTC(2026, 0, 15, 12, 0, 0),
          end_ms: Date.UTC(2026, 1, 15, 12, 0, 0),
        },
      },
      {
        seq: 2,
        ledger: 101,
        event_ms: Date.UTC(2026, 0, 20, 12, 0, 0),
        event_type: "withdrawn",
        stream_id: "s1",
        payload: { amount: "400" },
      },
      {
        seq: 3,
        ledger: 200,
        event_ms: Date.UTC(2026, 1, 10, 12, 0, 0),
        event_type: "stream_created",
        stream_id: "s2",
        payload: {
          token: "XLM",
          sender: "GA",
          recipient: "GC",
          deposit: "5000",
          start_ms: Date.UTC(2026, 1, 10, 12, 0, 0),
          end_ms: Date.UTC(2026, 2, 10, 12, 0, 0),
        },
      },
      {
        seq: 4,
        ledger: 300,
        event_ms: Date.UTC(2026, 2, 5, 12, 0, 0),
        event_type: "stream_cancelled",
        stream_id: "s2",
        payload: { recipient_amount: "1500", sender_amount: "3500" },
      },
    ];

    const store = new AnalyticsStore(db, {
      readFromSeq(afterSeq: number, limit: number) {
        return events.filter((e) => e.seq > afterSeq).slice(0, limit);
      },
      tipSeq() {
        return events.length;
      },
    });
    store.drain();

    const rows = store.readPayrollReport({ period: "month" });
    assert.equal(rows.length, 3);
    assert.equal(rows[0].token, "USDC");
    assert.equal(rows[0].funded, 1000n);
    assert.equal(rows[0].claimed, 400n);
    assert.equal(rows[1].token, "XLM");
    assert.equal(rows[1].funded, 5000n);
    assert.equal(rows[2].token, "XLM");
    assert.equal(rows[2].refunded, 3500n);
    assert.equal(rows[2].timezone, "UTC");
  });
});
