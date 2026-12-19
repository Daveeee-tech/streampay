import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { StreamStore } from "../store.js";
import type { DecodedEvent } from "../types.js";
import { redactPayload } from "../redaction.js";
import {
  MAX_LIMIT,
  SearchQueryError,
  parseAuditSearchQuery,
  registerAuditSearchRoutes,
  searchAuditEvents,
} from "./search.js";

const SENDER = `G${"A".repeat(55)}`;
const RECIPIENT = `G${"B".repeat(55)}`;
const OTHER = `G${"C".repeat(55)}`;
const TOKEN = `C${"D".repeat(55)}`;
const TOKEN_2 = `C${"E".repeat(55)}`;

function event(partial: Partial<DecodedEvent> & { id: string }): DecodedEvent {
  return {
    pagingToken: partial.id,
    ledger: 100,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    contractId: TOKEN,
    name: "stream_created",
    streamId: "1",
    data: {},
    ...partial,
  };
}

function seededStore(): StreamStore {
  const store = new StreamStore(":memory:");
  const events: DecodedEvent[] = [
    event({
      id: "e1",
      ledger: 100,
      ledgerClosedAt: "2026-01-01T00:00:00Z",
      name: "stream_created",
      streamId: "1",
      data: { sender: SENDER, recipient: RECIPIENT, token: TOKEN, deposit: 1000n },
    }),
    event({
      id: "e2",
      ledger: 105,
      ledgerClosedAt: "2026-01-01T00:05:00Z",
      name: "withdrawn",
      streamId: "1",
      data: { recipient: RECIPIENT, amount: 100n },
    }),
    event({
      id: "e3",
      ledger: 110,
      ledgerClosedAt: "2026-01-01T00:10:00Z",
      name: "stream_cancelled",
      streamId: "1",
      data: { cancelled_by: SENDER, recipient_amount: 2n, sender_amount: 1n },
    }),
    event({
      id: "e4",
      ledger: 110,
      ledgerClosedAt: "2026-01-01T00:10:00Z",
      name: "stream_created",
      streamId: "2",
      data: { sender: OTHER, recipient: RECIPIENT, token: TOKEN_2, deposit: 500n },
    }),
    event({
      id: "e5",
      ledger: 120,
      ledgerClosedAt: "2026-01-01T00:20:00Z",
      name: "contract_frozen_state_changed",
      streamId: null,
      data: { frozen: true, changed_by: OTHER },
    }),
  ];
  for (const e of events) store.ingest(e);
  // Duplicate delivery follows the journal's dedupe semantics: the replayed
  // event is already journalled and must not appear twice in search.
  store.ingest(events[0]);
  store.setState("lastLedger", "120");
  return store;
}

function ids(store: StreamStore, query: Record<string, unknown>, redact = false): string[] {
  const filters = parseAuditSearchQuery(query, 120);
  return searchAuditEvents(store, filters, redact).events.map((e) => e.id);
}

test("audit search filters work alone and in combination", () => {
  const store = seededStore();
  assert.deepEqual(ids(store, {}), ["e1", "e2", "e3", "e4", "e5"]);
  assert.deepEqual(ids(store, { event_type: "stream_created" }), ["e1", "e4"]);
  assert.deepEqual(ids(store, { stream_id: "1" }), ["e1", "e2", "e3"]);
  assert.deepEqual(ids(store, { token: TOKEN }), ["e1"]);
  assert.deepEqual(ids(store, { token: TOKEN_2 }), ["e4"]);
  // Actor matches any actor-bearing payload field, exact only.
  assert.deepEqual(ids(store, { actor: SENDER }), ["e1", "e3"]);
  assert.deepEqual(ids(store, { actor: RECIPIENT }), ["e1", "e2", "e4"]);
  assert.deepEqual(ids(store, { actor: OTHER }), ["e4", "e5"]);
  // An actor with no events is an empty result, not an error.
  assert.deepEqual(ids(store, { actor: `G${"Z".repeat(55)}` }), []);
  // Ledger and time windows.
  assert.deepEqual(ids(store, { from_ledger: "105", to_ledger: "110" }), ["e2", "e3", "e4"]);
  assert.deepEqual(
    ids(store, { from_time: "2026-01-01T00:05:00Z", to_time: "2026-01-01T00:10:00Z" }),
    ["e2", "e3", "e4"],
  );
  // Combined: the incident-investigation shape from the issue.
  assert.deepEqual(
    ids(store, {
      event_type: "stream_cancelled",
      stream_id: "1",
      actor: SENDER,
      from_ledger: "100",
      to_ledger: "120",
    }),
    ["e3"],
  );
  assert.deepEqual(ids(store, { event_type: "stream_cancelled", actor: OTHER }), []);
  store.close();
});

test("audit search pagination is cursor based, capped and stable", () => {
  const store = seededStore();
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const filters = parseAuditSearchQuery(
      { limit: "2", ...(cursor ? { cursor } : {}) },
      120,
    );
    const result = searchAuditEvents(store, filters, false);
    seen.push(...result.events.map((e) => e.id));
    if (result.next_cursor === null) break;
    cursor = result.next_cursor;
  }
  assert.deepEqual(seen, ["e1", "e2", "e3", "e4", "e5"]);

  // A cursor reused with a different window is rejected, not misapplied.
  const first = searchAuditEvents(store, parseAuditSearchQuery({ limit: "2" }, 120), false);
  assert.ok(first.next_cursor);
  assert.throws(
    () => parseAuditSearchQuery({ cursor: first.next_cursor!, from_ledger: "1" }, 120),
    SearchQueryError,
  );
  store.close();
});

test("audit search rejects invalid filter values with clear errors", () => {
  const bad: Array<Record<string, unknown>> = [
    { actor: "not-an-address" },
    { token: "GSHORT" },
    { stream_id: "-1" },
    { event_type: "Stream Created" },
    { from_ledger: "120", to_ledger: "100" },
    { from_time: "2026-01-02T00:00:00Z", to_time: "2026-01-01T00:00:00Z" },
    { from_time: "not-a-time" },
    { limit: "0" },
    { limit: String(MAX_LIMIT + 1) },
    { limit: "ten" },
    { from_ledger: "0", to_ledger: "999999999" },
    { cursor: "!!!not-a-cursor" },
    { nonsense: "1" },
  ];
  for (const query of bad) {
    assert.throws(
      () => parseAuditSearchQuery(query, 120),
      (err: unknown) => err instanceof SearchQueryError && err.status === 400,
      JSON.stringify(query),
    );
  }
});

test("audit search redaction matches the existing read paths", () => {
  const store = seededStore();
  const filters = parseAuditSearchQuery({ event_type: "stream_created", stream_id: "1" }, 120);
  const [redacted] = searchAuditEvents(store, filters, true).events;
  const [raw] = searchAuditEvents(store, filters, false).events;
  assert.deepEqual(redacted.payload, redactPayload(raw.payload, true));
  assert.equal(redacted.payload.sender, `${SENDER.slice(0, 8)}...`);
  assert.equal(redacted.payload.token, `${TOKEN.slice(0, 8)}...`);
  assert.equal(raw.payload.sender, SENDER);
  store.close();
});

test("audit search flags windows that reach before journal coverage", () => {
  const store = seededStore();
  const inside = searchAuditEvents(
    store,
    parseAuditSearchQuery({ from_ledger: "100", to_ledger: "120" }, 120),
    false,
  );
  assert.equal(inside.truncated, false);
  assert.equal(inside.journal_floor_ledger, 100);

  const before = searchAuditEvents(
    store,
    parseAuditSearchQuery({ from_ledger: "50", to_ledger: "120" }, 120),
    false,
  );
  assert.equal(before.truncated, true);

  const beforeTime = searchAuditEvents(
    store,
    parseAuditSearchQuery({ from_time: "2025-12-31T00:00:00Z", to_time: "2026-01-01T01:00:00Z" }, 120),
    false,
  );
  assert.equal(beforeTime.truncated, true);
  store.close();
});

async function withServer(
  config: Parameters<typeof registerAuditSearchRoutes>[2],
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const store = seededStore();
  const app = express();
  registerAuditSearchRoutes(app, store, config);
  const server = app.listen(0);
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
    store.close();
  }
}

test("audit search route serves filtered pages and validation errors", async () => {
  await withServer({ apiToken: "operator-secret" }, async (baseUrl) => {
    const headers = { authorization: "Bearer operator-secret" };
    const ok = await fetch(`${baseUrl}/api/audit/search?event_type=stream_created&limit=1`, { headers });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { events: Array<{ id: string }>; next_cursor: string | null };
    assert.deepEqual(body.events.map((e) => e.id), ["e1"]);
    assert.ok(body.next_cursor);

    const invalid = await fetch(`${baseUrl}/api/audit/search?actor=nope`, { headers });
    assert.equal(invalid.status, 400);
    const invalidBody = (await invalid.json()) as { error: string };
    assert.match(invalidBody.error, /actor/);
  });
});

test("audit search route enforces the bearer token and rate limit", async () => {
  await withServer({ apiToken: "operator-secret", rateLimitPerMinute: 2 }, async (baseUrl) => {
    const denied = await fetch(`${baseUrl}/api/audit/search`);
    assert.equal(denied.status, 401);

    const headers = { authorization: "Bearer operator-secret" };
    assert.equal((await fetch(`${baseUrl}/api/audit/search`, { headers })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/audit/search`, { headers })).status, 200);
    const limited = await fetch(`${baseUrl}/api/audit/search`, { headers });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get("retry-after"));
  });
});

test("audit search fails closed when no token is configured", async () => {
  await withServer({}, async (baseUrl) => {
    const blocked = await fetch(`${baseUrl}/api/audit/search`);
    assert.equal(blocked.status, 503);
    const body = (await blocked.json()) as { code: string };
    assert.equal(body.code, "audit_search_not_configured");
  });
});
