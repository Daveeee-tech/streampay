import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { AnalyticsStore } from "./store.js";
import type { JournalEvent } from "./types.js";

function journalEvent(
  seq: number,
  ledger: number,
  atMs: number,
  name: string,
  streamId: string,
  payload: Record<string, unknown>
): JournalEvent {
  return {
    seq,
    event_id: `event-${seq}`,
    name,
    stream_id: streamId,
    ledger,
    ledger_cursor: String(ledger),
    ledger_closed_at: new Date(atMs).toISOString(),
    payload,
  };
}

describe("AnalyticsStore.readPayrollReport (#802)", () => {
  it("reconciles 2 assets across 3 UTC monthly periods without summing across assets", () => {
    const db = new Database(":memory:");
    const jan15 = Date.UTC(2026, 0, 15, 12, 0, 0);
    const feb15 = Date.UTC(2026, 1, 15, 12, 0, 0);
    const feb10 = Date.UTC(2026, 1, 10, 12, 0, 0);
    const mar10 = Date.UTC(2026, 2, 10, 12, 0, 0);
    const events: JournalEvent[] = [
      journalEvent(1, 100, jan15, "stream_created", "s1", {
        token: "USDC",
        sender: "GA",
        recipient: "GB",
        deposit: "1000",
        start_time: String(jan15 / 1000),
        end_time: String(feb15 / 1000),
      }),
      journalEvent(2, 101, Date.UTC(2026, 0, 20, 12, 0, 0), "withdrawn", "s1", {
        amount: "400",
        withdrawn_total: "400",
      }),
      journalEvent(3, 200, feb10, "stream_created", "s2", {
        token: "XLM",
        sender: "GA",
        recipient: "GC",
        deposit: "5000",
        start_time: String(feb10 / 1000),
        end_time: String(mar10 / 1000),
      }),
      journalEvent(4, 300, Date.UTC(2026, 2, 5, 12, 0, 0), "stream_cancelled", "s2", {
        recipient_amount: "1500",
        sender_amount: "3500",
      }),
    ];

    const store = new AnalyticsStore(db, {
      journalAfterSeq(afterSeq: number, limit: number) {
        return events.filter((e) => e.seq > afterSeq).slice(0, limit);
      },
      journalTip() {
        return { seq: events.length, ledger: events[events.length - 1]!.ledger };
      },
    });
    store.drain();

    const rows = store.readPayrollReport({ period: "month" });
    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.token, "USDC");
    assert.equal(rows[0]!.funded, 1000n);
    assert.equal(rows[0]!.claimed, 400n);
    assert.equal(rows[1]!.token, "XLM");
    assert.equal(rows[1]!.funded, 5000n);
    assert.equal(rows[2]!.token, "XLM");
    assert.equal(rows[2]!.refunded, 3500n);
    assert.equal(rows[2]!.timezone, "UTC");
  });
});
