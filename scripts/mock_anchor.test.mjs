import assert from "node:assert/strict";
import test from "node:test";
import { MockSepAnchorServer } from "./lib/mock_anchor.mjs";

async function jsonReq(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body, raw: text };
}

test("hardened mock anchor: SEP-1, SEP-10, SEP-24, SEP-38 happy path & deterministic idempotency (#776)", async () => {
  const server = new MockSepAnchorServer({ port: 0, seed: 42, settlementDelayMs: 20 });
  const baseUrl = await server.start();
  try {
    // SEP-1 stellar.toml
    const toml = await fetch(`${baseUrl}/.well-known/stellar.toml`);
    assert.equal(toml.status, 200);
    const tomlText = await toml.text();
    assert.match(tomlText, /TRANSFER_SERVER_SEP0024=/);
    assert.match(tomlText, /ANCHOR_QUOTE_SERVER=/);

    // SEP-10 auth challenge & token
    const chal = await jsonReq(`${baseUrl}/auth?account=GTEST`);
    assert.equal(chal.status, 200);
    assert.ok(chal.body.transaction);
    const tok = await jsonReq(`${baseUrl}/auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transaction: chal.body.transaction }),
    });
    assert.equal(tok.status, 200);
    assert.ok(tok.body.token.startsWith("mock_jwt_"));

    // SEP-38 prices & quote
    const prices = await jsonReq(`${baseUrl}/sep38/prices`);
    assert.equal(prices.status, 200);
    assert.ok(Array.isArray(prices.body.buy_assets));

    const quote = await jsonReq(`${baseUrl}/sep38/quote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sell_amount: "100" }),
    });
    assert.equal(quote.status, 201);
    assert.ok(quote.body.id.startsWith("quote_"));

    // SEP-24 idempotent initiation
    const init1 = await jsonReq(`${baseUrl}/transactions/withdraw/interactive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "idem-1" },
      body: JSON.stringify({ asset_code: "USDC", amount: "250.00" }),
    });
    assert.equal(init1.status, 200);
    const init2 = await jsonReq(`${baseUrl}/transactions/withdraw/interactive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "idem-1" },
      body: JSON.stringify({ asset_code: "USDC", amount: "250.00" }),
    });
    assert.equal(init2.body.id, init1.body.id);
    assert.equal(init2.body.idempotent_replay, true);

    // Interactive -> pending_user_transfer_start -> deposit -> completed
    await fetch(init1.body.url);
    await jsonReq(`${baseUrl}/simulate-deposit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tx_id: init1.body.id }),
    });
    await new Promise((r) => setTimeout(r, 50));
    const poll = await jsonReq(`${baseUrl}/transaction?id=${init1.body.id}`);
    assert.equal(poll.body.transaction.status, "completed");
  } finally {
    await server.stop();
  }
});

test("hardened mock anchor: failure scenarios (429, expiry, kyc_rejected, error_after_payment, refund, mismatch, malformed, 503)", async () => {
  const server = new MockSepAnchorServer({ port: 0, seed: 99, settlementDelayMs: 15, rateLimitThreshold: 1 });
  const baseUrl = await server.start();
  try {
    // 1. rate_limit_429
    server.setScenario("rate_limit_429");
    const rl1 = await jsonReq(`${baseUrl}/info`);
    assert.equal(rl1.status, 429);
    const rl2 = await jsonReq(`${baseUrl}/info`);
    assert.equal(rl2.status, 200);

    // 2. expiry
    server.setScenario("expiry");
    const expInit = await jsonReq(`${baseUrl}/transactions/withdraw/interactive`, { method: "POST", body: "{}" });
    await fetch(expInit.body.url);
    const expPoll = await jsonReq(`${baseUrl}/transaction?id=${expInit.body.id}`);
    assert.equal(expPoll.body.transaction.status, "expired");

    // 3. kyc_rejected
    server.setScenario("kyc_rejected");
    const kycInit = await jsonReq(`${baseUrl}/transactions/withdraw/interactive`, { method: "POST", body: "{}" });
    await fetch(kycInit.body.url);
    const kycPoll = await jsonReq(`${baseUrl}/transaction?id=${kycInit.body.id}`);
    assert.equal(kycPoll.body.transaction.status, "error");
    assert.equal(kycPoll.body.transaction.error_code, "customer_jurisdiction_unsupported");

    // 4. error_after_payment
    server.setScenario("error_after_payment");
    const errInit = await jsonReq(`${baseUrl}/transactions/withdraw/interactive`, { method: "POST", body: "{}" });
    await fetch(errInit.body.url);
    await jsonReq(`${baseUrl}/simulate-deposit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tx_id: errInit.body.id }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const errPoll = await jsonReq(`${baseUrl}/transaction?id=${errInit.body.id}`);
    assert.equal(errPoll.body.transaction.status, "error");
    assert.equal(errPoll.body.transaction.error_code, "anchor_processing_error");

    // 5. refund
    server.setScenario("refund");
    const refInit = await jsonReq(`${baseUrl}/transactions/withdraw/interactive`, { method: "POST", body: JSON.stringify({ amount: "100.00" }) });
    await fetch(refInit.body.url);
    await jsonReq(`${baseUrl}/simulate-deposit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tx_id: refInit.body.id }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const refPoll = await jsonReq(`${baseUrl}/transaction?id=${refInit.body.id}`);
    assert.equal(refPoll.body.transaction.status, "refunded");
    assert.equal(refPoll.body.transaction.refunds.payments.length, 1);

    // 6. amount_asset_mismatch
    server.setScenario("amount_asset_mismatch");
    const mmInit = await jsonReq(`${baseUrl}/transactions/withdraw/interactive`, { method: "POST", body: JSON.stringify({ amount: "100.00" }) });
    await fetch(mmInit.body.url);
    await jsonReq(`${baseUrl}/simulate-deposit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tx_id: mmInit.body.id, sent_amount: "95.00" }),
    });
    await new Promise((r) => setTimeout(r, 40));
    const mmPoll = await jsonReq(`${baseUrl}/transaction?id=${mmInit.body.id}`);
    assert.equal(mmPoll.body.transaction.status, "refunded");
    assert.equal(mmPoll.body.transaction.error_code, "amount_asset_mismatch");

    // 7. malformed_response
    server.setScenario("malformed_response");
    const mal = await jsonReq(`${baseUrl}/info`);
    assert.equal(mal.status, 200);
    assert.match(mal.raw, /malformed_json_payload/);

    // 8. downtime_503
    server.setScenario("downtime_503");
    const down = await jsonReq(`${baseUrl}/info`);
    assert.equal(down.status, 503);
  } finally {
    await server.stop();
  }
});
