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

import express from "express";
import { registerOfframpRoutes } from "./api.js";

describe("off-ramp operator API auth + ingestion (#778)", () => {
  async function serve(apiKey: string | undefined, t: { after: (fn: () => Promise<void>) => void }) {
    const db = new Database(":memory:");
    const app = express();
    app.use(express.json());
    registerOfframpRoutes(app, new OfframpStore(db), { apiKey });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    return `http://127.0.0.1:${port}`;
  }

  it("is fail-closed (503) when no operator key is configured", async (t) => {
    const savedOfframp = process.env.INDEXER_OFFRAMP_API_KEY;
    const savedAdmin = process.env.INDEXER_API_ADMIN_TOKEN;
    delete process.env.INDEXER_OFFRAMP_API_KEY;
    delete process.env.INDEXER_API_ADMIN_TOKEN;
    try {
      const base = await serve(undefined, t);
      for (const [method, path] of [
        ["GET", "/api/offramp/breaks"],
        ["GET", "/api/offramp/records"],
        ["POST", "/api/offramp/reconcile"],
        ["POST", "/api/offramp/ingest"],
        ["GET", "/api/offramp/audit/export"],
      ] as const) {
        const res = await fetch(`${base}${path}`, { method });
        assert.equal(res.status, 503, `${method} ${path}`);
        assert.equal(((await res.json()) as { code: string }).code, "offramp_not_configured");
      }
    } finally {
      if (savedOfframp !== undefined) process.env.INDEXER_OFFRAMP_API_KEY = savedOfframp;
      if (savedAdmin !== undefined) process.env.INDEXER_API_ADMIN_TOKEN = savedAdmin;
    }
  });

  it("requires the configured key, ingests, then reconciles for real", async (t) => {
    const base = await serve("test-operator-key", t);
    const noKey = await fetch(`${base}/api/offramp/breaks`);
    assert.equal(noKey.status, 401);
    const wrongKey = await fetch(`${base}/api/offramp/breaks`, {
      headers: { authorization: "Bearer wrong" },
    });
    assert.equal(wrongKey.status, 401);

    const headers = { authorization: "Bearer test-operator-key", "content-type": "application/json" };
    // No data yet: reconcile/export must not fake a zero success.
    const emptyReconcile = await fetch(`${base}/api/offramp/reconcile`, { method: "POST", headers });
    assert.equal(emptyReconcile.status, 503);
    assert.equal(((await emptyReconcile.json()) as { code: string }).code, "offramp_no_data");
    const emptyExport = await fetch(`${base}/api/offramp/audit/export`, { headers });
    assert.equal(emptyExport.status, 503);

    const ingest = await fetch(`${base}/api/offramp/ingest`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        records: [{
          offrampId: "off-1", streamId: "stream-1", claimTxHash: "claim-1",
          anchorDomain: "anchor.example", anchorTxId: "anc-1", asset: "USDC",
          expectedAmount: "10000000", memo: "memo-1", initiatedAt: "2026-12-01T10:00:00.000Z",
        }],
        payments: [{
          txHash: "pay-1", memo: "memo-1", fromAddr: "GFROM", toAddr: "GANCHOR",
          asset: "USDC", amount: "10000000", paidAt: "2026-12-01T10:01:00.000Z", ledger: 100,
        }],
        anchorStatuses: [{
          anchorDomain: "anchor.example", anchorTxId: "anc-1", status: "completed",
          statusHistory: [{ status: "completed", at: "2026-12-01T10:05:00.000Z" }],
          amountIn: "10000000", asset: "USDC", stellarTxId: "pay-1",
          fiatSettlementRef: "SETTLE-1", updatedAt: "2026-12-01T10:05:00.000Z",
        }],
      }),
    });
    assert.equal(ingest.status, 201);

    const reconcile = await fetch(`${base}/api/offramp/reconcile`, { method: "POST", headers });
    assert.equal(reconcile.status, 200);
    const body = (await reconcile.json()) as { recordCount: number; breakCount: number };
    assert.equal(body.recordCount, 1);
    assert.equal(body.breakCount, 0);

    const exported = await fetch(`${base}/api/offramp/audit/export`, { headers });
    assert.equal(exported.status, 200);
    assert.ok(exported.headers.get("x-streampay-content-hash"));
  });
});
