import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { OfframpStore } from "./store.js";

describe("indexer OfframpStore (#778)", () => {
  it("reconciles claims + offramps + payments + anchor status idempotently", () => {
    const db = new Database(":memory:");
    const store = new OfframpStore(db);

    store.upsertOfframp({
      offrampId: "off-1",
      streamId: "stream-1",
      claimTxHash: "claim-1",
      anchorDomain: "anchor.example",
      anchorTxId: "anc-1",
      asset: "USDC",
      expectedAmount: "10000000",
      statedFee: "0",
      memo: "memo-1",
      initiatedAt: "2026-12-01T10:00:00.000Z",
    });

    store.upsertPayment({
      txHash: "pay-1",
      memo: "memo-1",
      fromAddr: "GFROM",
      toAddr: "GANCHOR",
      asset: "USDC",
      amount: "10000000",
      paidAt: "2026-12-01T10:01:00.000Z",
      ledger: 100,
    });

    store.upsertAnchorStatus({
      anchorDomain: "anchor.example",
      anchorTxId: "anc-1",
      status: "completed",
      statusHistory: [{ status: "completed", at: "2026-12-01T10:05:00.000Z" }],
      amountIn: "10000000",
      asset: "USDC",
      stellarTxId: "pay-1",
      fiatSettlementRef: "SETTLE-1",
      updatedAt: "2026-12-01T10:05:00.000Z",
    });

    const r1 = store.reconcile({ now: "2026-12-01T11:00:00.000Z" });
    const r2 = store.reconcile({ now: "2026-12-01T12:00:00.000Z" });

    assert.equal(r1.breaks.length, 0);
    assert.equal(r1.records[0]?.status, "reconciled");

    const exp1 = store.exportAudit("json");
    const exp2 = store.exportAudit("json");
    assert.equal(exp1.contentHash, exp2.contentHash);
    assert.equal(r2.records.length, 1);
  });
});
