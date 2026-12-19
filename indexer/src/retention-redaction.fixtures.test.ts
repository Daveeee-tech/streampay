/**
 * Retention and redaction regression fixture suite (#874).
 *
 * Two halves, both deterministic and offline:
 *
 * 1. Redaction goldens. `fixtures/retention-redaction/records.json` holds
 *    representative stream, history row, webhook endpoint, webhook payload and
 *    analytics record shapes, including nested payloads with address-like
 *    strings in unexpected fields. `golden.json` pins, for every fixture, the
 *    exact output of the shared redactors in `redaction.ts` with redaction
 *    enabled and with it disabled. A leak scanner walks every redacted output
 *    (keys and values) for the fixture's full addresses and secrets; anything
 *    it finds must be listed in `KNOWN_EXPOSURES` below, each one either
 *    documented-intended or flagged for maintainer review. A new exposure, or
 *    a fixed one that is still listed, fails the suite.
 *
 * 2. Retention. `fixtures/retention-redaction/aged-events.json` is a journal
 *    with records on both sides of a retention boundary. The tests exercise
 *    the retention paths that exist today: the time-travel retention window
 *    and journal floor (`history/time-travel.ts` over `store.ts`), and the
 *    webhook previous-secret overlap expiry (`webhooks/store.ts`). Record
 *    types with no retention path (the events journal, the outbox, the
 *    analytics views, the webhook rotation history) are explicit
 *    `KNOWN GAP` cases that pin "nothing is pruned" rather than inventing an
 *    engine.
 *
 * Regenerating the goldens: see `fixtures/retention-redaction/README.md`.
 * In short, `npm run build && RETENTION_REDACTION_UPDATE_GOLDENS=1 node --test
 * dist/retention-redaction.fixtures.test.js`, then review the diff for leaks.
 */
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { decodeEvent } from "./decoder.js";
import { TimeTravelError, TimeTravelService } from "./history/time-travel.js";
import {
  ADDRESS_KEYS,
  STELLAR_ADDRESS_REGEX,
  isStellarAddress,
  redactDecodedEvent,
  redactEvent,
  redactPayload,
  redactStream,
  redactValue,
  redactWebhookEndpoint,
  type StreamHistoryRow,
} from "./redaction.js";
import { StreamStore } from "./store.js";
import type { DecodedEvent, EventValue, RpcEvent, Stream } from "./types.js";
import type { WebhookEndpoint } from "./webhooks/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The compiled test lives at indexer/dist/, so the package root is one up.
const FIXTURE_DIR = path.resolve(__dirname, "..", "fixtures", "retention-redaction");
const CANONICAL_EVENTS_FIXTURE = path.resolve(__dirname, "..", "fixtures", "events-fixture.json");
const GOLDEN_PATH = path.join(FIXTURE_DIR, "golden.json");
const UPDATE_GOLDENS = process.env.RETENTION_REDACTION_UPDATE_GOLDENS === "1";

// ---------------------------------------------------------------------------
// Fixture loading
// ---------------------------------------------------------------------------

interface Named<T> {
  name: string;
  input: T;
}

interface Records {
  addresses: Record<
    | "SENDER"
    | "RECIPIENT"
    | "REFUND_TARGET"
    | "CANCELLER"
    | "TOKEN"
    | "CONTRACT"
    | "SECRET_SEED"
    | "MUXED"
    | "CLAIMABLE_BALANCE",
    string
  >;
  near_miss_strings: Record<string, string>;
  address_lookalikes: Record<string, string>;
  streams: Array<Named<Stream>>;
  history_rows: Array<Named<StreamHistoryRow>>;
  webhook_endpoints: Array<Named<WebhookEndpoint>>;
  webhook_payloads: Array<Named<Record<string, unknown>>>;
  analytics_rows: Array<Named<Record<string, unknown>> & { kind: string }>;
}

interface AgedFixture {
  base_ms: number;
  ledger_ms: number;
  tip_ledger: number;
  retention_window_ledgers: number;
  events: Array<{ id: string; ledger: number; name: string; streamId: string; data: Record<string, EventValue> }>;
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** A fresh deep copy per test, so no test can mutate another's input. */
function loadRecords(): Records {
  return readJson<Records>(path.join(FIXTURE_DIR, "records.json"));
}

const RECORDS = loadRecords();
const A = RECORDS.addresses;

/** Analytics rows are bigint-valued; JSON carries them as integer strings. */
const ANALYTICS_BIGINT_FIELDS = new Set([
  "streams_created",
  "streams_active",
  "funded",
  "claimed",
  "settled",
  "refunded",
  "rate_per_second",
  "escrow_remaining",
  "cancellations",
  "withdrawals",
]);

function analyticsRow(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      ANALYTICS_BIGINT_FIELDS.has(key) && typeof value === "string" ? BigInt(value) : value,
    ]),
  );
}

/** JSON with bigints as `"<n>n"`, so a golden can tell 5n from "5". */
function toJsonValue(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? `${item.toString()}n` : item)),
  );
}

// ---------------------------------------------------------------------------
// Golden computation
// ---------------------------------------------------------------------------

interface GoldenPair {
  enabled: unknown;
  disabled: unknown;
}

interface Golden {
  $comment: string;
  rule: { stellar_address_regex: string; address_keys: string[] };
  streams: Record<string, GoldenPair>;
  history_rows: Record<string, GoldenPair>;
  webhook_endpoints: Record<string, GoldenPair>;
  webhook_payloads: Record<string, GoldenPair>;
  analytics_rows: Record<string, GoldenPair>;
}

const GOLDEN_COMMENT =
  "GENERATED by indexer/src/retention-redaction.fixtures.test.ts (#874). Do not hand-edit: regenerate per README.md, " +
  "then review every changed `enabled` value for a full address, secret or URL path that was previously masked.";

function computeGoldens(records: Records): Golden {
  const pairs = <T>(items: Array<Named<T>>, redact: (input: T, enabled: boolean) => unknown) =>
    Object.fromEntries(
      items.map(({ name, input }) => [name, { enabled: toJsonValue(redact(input, true)), disabled: toJsonValue(redact(input, false)) }]),
    );
  return {
    $comment: GOLDEN_COMMENT,
    rule: {
      stellar_address_regex: STELLAR_ADDRESS_REGEX.source,
      address_keys: [...ADDRESS_KEYS].sort(),
    },
    streams: pairs(records.streams, (input, enabled) => redactStream(input, enabled)),
    history_rows: pairs(records.history_rows, (input, enabled) => redactEvent(input, enabled)),
    webhook_endpoints: pairs(records.webhook_endpoints, (input, enabled) => redactWebhookEndpoint(input, enabled)),
    webhook_payloads: pairs(records.webhook_payloads, (input, enabled) => redactPayload(input, enabled)),
    analytics_rows: pairs(records.analytics_rows, (input, enabled) => redactValue(analyticsRow(input), enabled)),
  };
}

// ---------------------------------------------------------------------------
// Leak scanner
// ---------------------------------------------------------------------------

/** Values that must never appear in a redacted output unless listed below. */
const SENSITIVE: Record<string, string> = {
  SENDER: A.SENDER,
  RECIPIENT: A.RECIPIENT,
  REFUND_TARGET: A.REFUND_TARGET,
  CANCELLER: A.CANCELLER,
  TOKEN: A.TOKEN,
  CONTRACT: A.CONTRACT,
  MUXED: A.MUXED,
  SECRET_SEED: A.SECRET_SEED,
  WEBHOOK_SECRET: "whsec_fixture",
  URL_QUERY_TOKEN: "super_secret_token",
  URL_USERINFO_PASSWORD: "hunter2",
};

/** Every path (keys included) in `value` that carries a sensitive string. */
function scanExposures(value: unknown, at = "$"): string[] {
  const hits: string[] = [];
  const check = (text: string, where: string) => {
    for (const [label, needle] of Object.entries(SENSITIVE)) {
      if (text.includes(needle)) hits.push(`${where} ${label}`);
    }
  };
  if (typeof value === "string") {
    check(value, at);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => hits.push(...scanExposures(item, `${at}[${index}]`)));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const keyLabel = isStellarAddress(key) ? "<address-key>" : key;
      check(key, `${at}.{key:${keyLabel}}`);
      hits.push(...scanExposures(item, `${at}.${keyLabel}`));
    }
  }
  return hits;
}

type ExposureKind = "intended" | "flagged";

/**
 * Every sensitive value that survives redaction-enabled output today. Each is
 * either documented-intended or flagged for maintainer review in the PR for
 * #874; none is silently accepted. When a redaction fix removes a flagged
 * exposure, delete its line here and regenerate the goldens.
 */
const KNOWN_EXPOSURES: Record<string, { kind: ExposureKind; why: string }> = {
  "streams/active_full $.token TOKEN": { kind: "intended", why: "redactStream leaves stream.token (a public token contract) unredacted; documented in privacy-redaction.test.ts" },
  "streams/cancelled_with_refund_target $.token TOKEN": { kind: "intended", why: "as above" },
  "streams/partial_address_over_8_chars $.token TOKEN": { kind: "intended", why: "as above" },
  "history_rows/cancelled_row_nested $.payload.routing.refund.memo REFUND_TARGET": { kind: "flagged", why: "address embedded in free text: STELLAR_ADDRESS_REGEX is anchored (^...$), so only whole-string addresses are caught" },
  "history_rows/address_in_unexpected_fields $.payload.{key:<address-key>} SENDER": { kind: "flagged", why: "an address used as an object key: redactValue only rewrites values, never keys" },
  "history_rows/address_in_unexpected_fields $.payload.description SENDER": { kind: "flagged", why: "address embedded in free text (anchored regex)" },
  "history_rows/address_in_unexpected_fields $.payload.muxed_party MUXED": { kind: "flagged", why: "muxed M... account (69 chars, embeds a G key) is not matched by [GCB][A-Z2-7]{55}" },
  "history_rows/address_in_unexpected_fields $.payload.seed_like SECRET_SEED": { kind: "flagged", why: "an S... secret seed in a payload passes through; it is not an address, but it is never safe to emit" },
  "history_rows/string_payload_unparsed $.payload RECIPIENT": { kind: "flagged", why: "getStreamHistory falls back to the raw string when a stored payload is not valid JSON; redactEvent then sees one non-address string" },
  "webhook_payloads/near_miss_values $.too_long_57 SENDER": { kind: "flagged", why: "a 57-char string that contains a full address is not redacted (length-anchored regex)" },
  "webhook_payloads/near_miss_values $.leading_space SENDER": { kind: "flagged", why: "a full address with surrounding whitespace is not matched outside ADDRESS_KEYS (sanitizeAddress trims, the regex does not)" },
  "webhook_payloads/near_miss_values $.trailing_newline SENDER": { kind: "flagged", why: "as above, trailing newline" },
  "webhook_payloads/lookalike_values $.secret_seed SECRET_SEED": { kind: "flagged", why: "S... secret seed passes through (see seed_like)" },
  "webhook_payloads/lookalike_values $.muxed MUXED": { kind: "flagged", why: "muxed M... account is not matched (see muxed_party)" },
};

function enabledOutputs(golden: Golden): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const group of ["streams", "history_rows", "webhook_endpoints", "webhook_payloads", "analytics_rows"] as const) {
    for (const [name, pair] of Object.entries(golden[group])) out.push([`${group}/${name}`, pair.enabled]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Redaction: goldens
// ---------------------------------------------------------------------------

describe("redaction goldens (#874)", () => {
  const computed = computeGoldens(loadRecords());

  if (UPDATE_GOLDENS) {
    writeFileSync(GOLDEN_PATH, `${JSON.stringify(computed, null, 2)}\n`);
  }
  const golden = readJson<Golden>(GOLDEN_PATH);

  test("the pinned address rule (regex and ADDRESS_KEYS) has not drifted", () => {
    assert.deepEqual(computed.rule, golden.rule, "redaction rule changed: regenerate goldens and review the diff for leaks");
  });

  for (const group of ["streams", "history_rows", "webhook_endpoints", "webhook_payloads", "analytics_rows"] as const) {
    test(`every ${group} fixture has a golden and no golden is orphaned`, () => {
      assert.deepEqual(Object.keys(computed[group]).sort(), Object.keys(golden[group]).sort());
    });
    for (const [name, pair] of Object.entries(computed[group])) {
      test(`${group}/${name}: redaction enabled matches the golden exactly`, () => {
        assert.deepEqual(pair.enabled, golden[group][name]?.enabled);
      });
      test(`${group}/${name}: redaction disabled matches the golden exactly`, () => {
        assert.deepEqual(pair.disabled, golden[group][name]?.disabled);
      });
    }
  }

  test("disabled redaction returns the very same object, unmodified (streams, history rows, payloads, analytics)", () => {
    const records = loadRecords();
    for (const { input } of records.streams) assert.equal(redactStream(input, false), input);
    for (const { input } of records.history_rows) assert.equal(redactEvent(input, false), input);
    for (const { input } of records.webhook_payloads) assert.equal(redactPayload(input, false), input);
    for (const { input } of records.analytics_rows) {
      const row = analyticsRow(input);
      assert.equal(redactValue(row, false), row);
    }
    assert.deepEqual(records, loadRecords(), "disabled redaction must not mutate its input");
  });

  test("disabled webhook redaction keeps the raw url but still never exposes secret material", () => {
    for (const { name, input } of loadRecords().webhook_endpoints) {
      const out = redactWebhookEndpoint(input, false) as Record<string, unknown>;
      assert.equal(out.url, input.url, `${name}: url is unchanged when redaction is off`);
      assert.deepEqual(Object.keys(out).sort(), ["created_at", "events", "id", "status", "updated_at", "url"], name);
      for (const secretish of ["secret", "previous_secret", "secret_fingerprint", "previous_secret_fingerprint", "tenant_id"]) {
        assert.ok(!(secretish in out), `${name}: ${secretish} is projected away even with redaction off`);
      }
    }
  });

  test("enabled redaction never mutates its input", () => {
    const records = loadRecords();
    computeGoldens(records);
    assert.deepEqual(records, loadRecords());
  });

  test("leak scan: every sensitive value surviving enabled redaction is a known, reviewed exposure", () => {
    const found: string[] = [];
    for (const [where, output] of enabledOutputs(computed)) {
      for (const hit of scanExposures(output)) found.push(`${where} ${hit}`);
    }
    assert.deepEqual(
      found.sort(),
      Object.keys(KNOWN_EXPOSURES).sort(),
      "a sensitive value appeared in (or disappeared from) redacted output; a new entry is a leak, a missing one is a fix to record",
    );
  });

  test("leak scan: webhook endpoints expose no url path, query, userinfo or secret when redaction is on", () => {
    const golden = computeGoldens(loadRecords());
    for (const [name, pair] of Object.entries(golden.webhook_endpoints)) {
      assert.deepEqual(scanExposures(pair.enabled), [], name);
      const url = (pair.enabled as { url: string }).url;
      assert.match(url, /^(https?:\/\/[^/@]+\/\*\*\*|invalid_url|unknown)$/, `${name}: masked to origin + *** (got ${url})`);
    }
  });
});

// ---------------------------------------------------------------------------
// Redaction: address-detection edges
// ---------------------------------------------------------------------------

describe("address detection edges (STELLAR_ADDRESS_REGEX / ADDRESS_KEYS)", () => {
  test("valid G and C StrKeys are detected and truncated to an 8-char prefix", () => {
    for (const address of [A.SENDER, A.RECIPIENT, A.REFUND_TARGET, A.CANCELLER, A.TOKEN, A.CONTRACT]) {
      assert.ok(isStellarAddress(address), address);
      assert.equal(redactValue(address, true), `${address.slice(0, 8)}...`);
      assert.equal(redactValue({ unrelated_field: address }, true) instanceof Object, true);
      assert.deepEqual(redactValue({ unrelated_field: address }, true), { unrelated_field: `${address.slice(0, 8)}...` });
    }
  });

  test("near-miss strings are not detected and pass through outside ADDRESS_KEYS", () => {
    for (const [label, value] of Object.entries(RECORDS.near_miss_strings)) {
      assert.equal(isStellarAddress(value), false, label);
      assert.equal(redactValue(value, true), value, label);
      assert.deepEqual(redactValue({ note: value }, true), { note: value }, label);
    }
  });

  test("near-miss strings under an ADDRESS_KEYS key are still truncated (key rule, length > 8)", () => {
    for (const [label, value] of Object.entries(RECORDS.near_miss_strings)) {
      assert.deepEqual(redactValue({ sender: value }, true), { sender: `${value.trim().slice(0, 8)}...` }, label);
    }
  });

  test("over-redaction is pinned: 56-char base32 ids starting G or B are treated as addresses", () => {
    assert.equal(redactValue(RECORDS.address_lookalikes.BASE32_ID_G, true), "GHASHIDQ...");
    assert.equal(redactValue(RECORDS.address_lookalikes.BASE32_ID_B, true), "BIDEMPOT...");
  });

  test("hex hashes, claimable-balance ids, secret seeds and muxed accounts are not treated as addresses", () => {
    for (const value of [
      RECORDS.address_lookalikes.HEX_TX_HASH,
      RECORDS.address_lookalikes.UPPER_HEX_64,
      A.CLAIMABLE_BALANCE,
      A.SECRET_SEED,
      A.MUXED,
    ]) {
      assert.equal(isStellarAddress(value), false, value);
      assert.equal(redactValue(value, true), value, value);
    }
  });

  test("ADDRESS_KEYS truncate any string longer than 8 chars, leave short strings and non-strings alone", () => {
    assert.deepEqual(redactValue({ token: "USDC-ticker-symbol" }, true), { token: "USDC-tic..." });
    assert.deepEqual(redactValue({ sender: "12345678" }, true), { sender: "12345678" });
    assert.deepEqual(redactValue({ sender: "123456789" }, true), { sender: "12345678..." });
    assert.deepEqual(redactValue({ keeper: 12345, payer: true, beneficiary: null }, true), { keeper: 12345, payer: true, beneficiary: null });
    assert.deepEqual(redactValue({ governor: ["array", A.SENDER] }, true), { governor: ["array", "GAAQCAIB..."] });
  });

  test("key matching is exact and case-sensitive: only full addresses are caught under other keys", () => {
    assert.deepEqual(
      redactValue({ Sender: "GPARTIALADDRESS", SENDER: A.SENDER, refund_target: "GPARTIALADDRESS" }, true),
      { Sender: "GPARTIALADDRESS", SENDER: "GAAQCAIB...", refund_target: "GPARTIALADDRESS" },
    );
  });

  test("addresses are found at any depth, inside arrays and arrays of objects", () => {
    const nested = { a: [{ b: [[{ c: A.SENDER }]] }], d: { e: { f: { g: [A.TOKEN, 1n, null] } } } };
    assert.deepEqual(redactValue(nested, true), {
      a: [{ b: [[{ c: "GAAQCAIB..." }]] }],
      d: { e: { f: { g: ["CACQKBIF...", 1n, null] } } },
    });
  });
});

// ---------------------------------------------------------------------------
// Redaction: null / undefined / missing fields
// ---------------------------------------------------------------------------

describe("redaction with null, undefined and missing fields", () => {
  test("redactValue passes null, undefined and primitives through without throwing", () => {
    for (const value of [null, undefined, 0, 1n, false, "", "short"]) {
      assert.equal(redactValue(value, true), value);
      assert.equal(redactValue(value, false), value);
    }
  });

  test("redactPayload keeps undefined and null members as they are and invents no keys", () => {
    const out = redactPayload({ sender: undefined, recipient: null, memo: undefined }, true);
    assert.deepEqual(Object.keys(out), ["sender", "recipient", "memo"]);
    assert.equal(out.sender, undefined);
    assert.equal(out.recipient, null);
    assert.equal(out.memo, undefined);
  });

  test("redactEvent with a null, missing or empty payload does not throw or invent values", () => {
    const base = { id: "e1", stream_id: "1", event_type: "stream_paused", ledger: 1, ledger_closed_at: "2026-01-01T00:00:00.000Z" };
    assert.deepEqual(redactEvent({ ...base, payload: null }, true), { ...base, payload: null });
    assert.deepEqual(redactEvent({ ...base, payload: {} }, true), { ...base, payload: {} });
    const missing = redactEvent({ ...base } as StreamHistoryRow, true);
    assert.equal(missing.payload, undefined);
  });

  test("redactStream: null addresses stay null; optional fields that are absent stay absent", () => {
    const stream: Stream = {
      streamId: "9",
      sender: null,
      recipient: null,
      token: null,
      deposit: null,
      withdrawn: "0",
      startTime: null,
      endTime: null,
      cancelable: null,
      status: "active",
      lastLedger: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const out = redactStream(stream, true);
    assert.equal(out.sender, null);
    assert.equal(out.recipient, null);
    assert.equal(out.refund_target, undefined);
    assert.equal(out.cancelled_by, undefined);
    assert.deepEqual(out, { ...stream, refund_target: undefined, cancelled_by: undefined });
  });

  test("SURPRISE (flagged): redactStream turns an empty-string address into the placeholder \"unknown\"", () => {
    // sanitizeAddress("") returns "unknown". This invents a value rather than
    // passing the empty field through; pinned so a change is deliberate.
    const out = redactStream({ ...RECORDS.streams[0].input, sender: "", recipient: "", cancelled_by: "", refund_target: "" }, true);
    assert.equal(out.sender, "unknown");
    assert.equal(out.recipient, "unknown");
    assert.equal(out.cancelled_by, "unknown");
    assert.equal(out.refund_target, "unknown");
  });

  test("SURPRISE (flagged): redactStream materialises a missing sender/recipient as null", () => {
    const { sender: _s, recipient: _r, ...rest } = RECORDS.streams[0].input;
    const out = redactStream(rest as Stream, true);
    assert.ok("sender" in out && "recipient" in out);
    assert.equal(out.sender, null);
    assert.equal(out.recipient, null);
  });

  test("redactWebhookEndpoint: empty url becomes \"unknown\", unparseable url becomes \"invalid_url\"", () => {
    const endpoint = RECORDS.webhook_endpoints[0].input;
    assert.equal(redactWebhookEndpoint({ ...endpoint, url: "" }, true).url, "unknown");
    assert.equal(redactWebhookEndpoint({ ...endpoint, url: null as unknown as string }, true).url, "unknown");
    assert.equal(redactWebhookEndpoint({ ...endpoint, url: "::not a url::" }, true).url, "invalid_url");
    assert.equal(redactWebhookEndpoint({ ...endpoint, url: null as unknown as string }, false).url, null);
  });

  test("SURPRISE (flagged): redactWebhookEndpoint throws when `events` is missing", () => {
    // The stored shape always has an array, but the redactor itself is not
    // defensive: `[...endpoint.events]` throws on undefined.
    const { events: _events, ...rest } = RECORDS.webhook_endpoints[0].input;
    assert.throws(() => redactWebhookEndpoint(rest as WebhookEndpoint, true), TypeError);
  });
});

// ---------------------------------------------------------------------------
// Redaction: the canonical decoded-event fixture
// ---------------------------------------------------------------------------

describe("canonical events-fixture.json through redactDecodedEvent", () => {
  const rpcEvents = readJson<RpcEvent[]>(CANONICAL_EVENTS_FIXTURE);
  const decoded = rpcEvents.map((event) => decodeEvent(event));

  test("no whole-string address survives in any decoded payload; envelope contractId is untouched", () => {
    assert.ok(decoded.length > 0);
    for (const event of decoded) {
      const out = redactDecodedEvent(event, true);
      assert.equal(out.contractId, event.contractId, "contractId is a public contract id and is not redacted");
      const leaks: string[] = [];
      const walk = (value: unknown, at: string) => {
        if (typeof value === "string" && isStellarAddress(value)) leaks.push(at);
        else if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${at}[${i}]`));
        else if (value !== null && typeof value === "object") {
          for (const [key, item] of Object.entries(value as Record<string, unknown>)) walk(item, `${at}.${key}`);
        }
      };
      walk(out.data, `${event.id}.data`);
      assert.deepEqual(leaks, []);
    }
  });

  test("disabled redaction returns each decoded event by reference", () => {
    for (const event of decoded) assert.equal(redactDecodedEvent(event, false), event);
  });
});

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

const AGED = readJson<AgedFixture>(path.join(FIXTURE_DIR, "aged-events.json"));

function toBigints(data: Record<string, EventValue>): Record<string, EventValue> {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : value]),
  );
}

function agedEvent(index: number): DecodedEvent {
  const event = AGED.events[index];
  return {
    id: event.id,
    pagingToken: event.id,
    ledger: event.ledger,
    ledgerClosedAt: new Date(AGED.base_ms + event.ledger * AGED.ledger_ms).toISOString(),
    contractId: A.CONTRACT,
    name: event.name,
    streamId: event.streamId,
    data: toBigints(event.data),
  };
}

function agedEvents(filter: (event: AgedFixture["events"][number]) => boolean = () => true): DecodedEvent[] {
  return AGED.events.flatMap((event, index) => (filter(event) ? [agedEvent(index)] : []));
}

const indexOfLedger = (ledger: number) => AGED.events.findIndex((event) => event.ledger === ledger);

/** A store holding the whole aged journal, tip at `tip_ledger`. */
function seededStore(options: { pushConsumer?: boolean } = {}): StreamStore {
  const store = new StreamStore(":memory:");
  if (options.pushConsumer) store.outbox.createConsumer({ id: "fixture-push", kind: "push", url: "https://hooks.example.com/fixture" });
  const events = agedEvents();
  const summary = store.ingestPage(events, events[events.length - 1].id, AGED.tip_ledger);
  assert.deepEqual(summary, { seen: events.length, inserted: events.length, duplicates: 0, projectionSkips: 0 });
  return store;
}

const BOUNDARY = AGED.tip_ledger - AGED.retention_window_ledgers; // 500

function expectExpired(fn: () => unknown, code = "history_expired"): void {
  assert.throws(fn, (err: unknown) => err instanceof TimeTravelError && err.code === code);
}

const plain = (value: unknown) => toJsonValue(value);

describe("retention: time-travel window over the aged journal (history/time-travel.ts + store.ts)", () => {
  test("a record exactly at the boundary ledger (tip - window) is retained; one ledger older is expired", () => {
    const service = new TimeTravelService(seededStore(), { retentionWindowLedgers: AGED.retention_window_ledgers });
    assert.equal(BOUNDARY, 500);
    const atBoundary = service.getStreamAsOf("11", BOUNDARY);
    assert.ok(atBoundary, "stream 11 is created exactly at the boundary ledger");
    assert.equal(atBoundary.stream.deposit, "5000");
    assert.equal(atBoundary.stream.lastLedger, BOUNDARY);
    expectExpired(() => service.getStreamAsOf("11", BOUNDARY - 1));
    expectExpired(() => service.getStreamAsOf("12", BOUNDARY - 1), "history_expired");
    expectExpired(() => service.getStreamAsOf("10", 100));
    expectExpired(() => service.getStreamAsOf("10", AGED.tip_ledger + 1), "as_of_in_future");
  });

  test("the window gates the query ledger, not the events folded: aged events still feed in-window state", () => {
    const service = new TimeTravelService(seededStore(), { retentionWindowLedgers: AGED.retention_window_ledgers });
    // Stream 10 was created at ledger 100 and withdrew at 400, both outside the window.
    const stream10 = service.getStreamAsOf("10", BOUNDARY)!;
    assert.deepEqual(
      [stream10.stream.deposit, stream10.stream.withdrawn, stream10.stream.lastLedger, stream10.events.map((e) => e.ledger)],
      ["1000000", "100000", 400, [100, 400]],
    );
    // Stream 12 was created at 499 (one ledger outside) and withdrew at 501.
    const stream12 = service.getStreamAsOf("12", 501)!;
    assert.deepEqual([stream12.stream.sender, stream12.stream.deposit, stream12.stream.withdrawn], [A.CANCELLER, "7000", "1000"]);
  });

  test("as-of state at the tip equals the live projection (aggregates are not corrupted by age)", () => {
    const store = seededStore();
    const service = new TimeTravelService(store, { retentionWindowLedgers: AGED.retention_window_ledgers });
    for (const live of store.listAllStreams()) {
      const asOf = service.getStreamAsOf(live.streamId, AGED.tip_ledger)!;
      assert.deepEqual(plain(asOf.stream), plain(live), `stream ${live.streamId}`);
    }
    assert.deepEqual(
      store.listAllStreams().map((s) => [s.streamId, s.deposit, s.withdrawn, s.status, s.lastLedger]),
      [
        ["10", "1500000", "300000", "active", 1000],
        ["11", "5000", "3000", "cancelled", 700],
        ["12", "7000", "1000", "active", 501],
      ],
    );
  });

  test("boundary answers are deterministic across runs and stores (same roots, same record)", () => {
    const one = new TimeTravelService(seededStore(), { retentionWindowLedgers: AGED.retention_window_ledgers }).getStreamAsOf("10", BOUNDARY)!;
    const two = new TimeTravelService(seededStore(), { retentionWindowLedgers: AGED.retention_window_ledgers }).getStreamAsOf("10", BOUNDARY)!;
    assert.deepEqual(plain(one), plain(two));
  });

  test("redacted as-of responses truncate addresses but keep proofs over the canonical journal", () => {
    const service = new TimeTravelService(seededStore(), { retentionWindowLedgers: AGED.retention_window_ledgers });
    const raw = service.getStreamAsOf("11", 700)!;
    const redacted = service.getStreamAsOf("11", 700, { redact: true })!;
    assert.equal(redacted.proof.redacted, true);
    assert.equal(redacted.proof.eventRoot, raw.proof.eventRoot);
    assert.equal(redacted.proof.stateLeafHash, raw.proof.stateLeafHash);
    assert.equal(redacted.stream.sender, "GAAQCAIB...");
    assert.equal(redacted.stream.recipient, "GABQGAYD...");
    assert.equal(redacted.stream.cancelled_by, "GAAQCAIB...");
    assert.deepEqual(scanExposures(plain(redacted.events)), [], "no full address in redacted as-of events");
  });

  test("journal floor: a store that never ingested the aged records refuses ledgers below its first event", () => {
    const store = new StreamStore(":memory:");
    const recent = agedEvents((event) => event.ledger >= BOUNDARY);
    store.ingestPage(recent, recent[recent.length - 1].id, AGED.tip_ledger);
    assert.equal(store.journalFloorLedger(), BOUNDARY);
    const service = new TimeTravelService(store, { retentionWindowLedgers: 1_000_000 });
    assert.ok(service.getStreamAsOf("11", BOUNDARY));
    expectExpired(() => service.getStreamAsOf("11", BOUNDARY - 1));
  });

  test("KNOWN GAP: the events journal has no age-based pruning; retention is a read-time gate only", () => {
    const store = seededStore();
    new TimeTravelService(store, { retentionWindowLedgers: AGED.retention_window_ledgers });
    // Every aged row survives, and the journal floor is still the oldest one.
    assert.deepEqual(store.getStreamHistory("10").map((row) => row.ledger), [100, 400, 900, 1000]);
    assert.equal(store.journalFloorLedger(), 100);
    // The unwindowed history route still serves an aged payload (unredacted by default).
    assert.equal((store.getStreamHistory("10")[0].payload as Record<string, unknown>).sender, A.SENDER);
  });

  test("re-ingesting an aged event is a duplicate: no journal, projection or outbox change", () => {
    const store = seededStore({ pushConsumer: true });
    const before = { streams: plain(store.listAllStreams()), outbox: store.outbox.stats().events, history: store.getStreamHistory("10").length };
    const aged = agedEvent(indexOfLedger(100));
    const summary = store.ingestPage([aged], aged.id, AGED.tip_ledger);
    assert.deepEqual(summary, { seen: 1, inserted: 0, duplicates: 1, projectionSkips: 0 });
    assert.deepEqual(plain(store.listAllStreams()), before.streams);
    assert.equal(store.outbox.stats().events, before.outbox);
    assert.equal(store.getStreamHistory("10").length, before.history);
  });

  test("a late event below the window with a new id is journalled but cannot rewind the projection", () => {
    const store = seededStore();
    const late: DecodedEvent = { ...agedEvent(indexOfLedger(400)), id: "0000000300-00009", pagingToken: "0000000300-00009", ledger: 300, data: { recipient: A.RECIPIENT, amount: 1n, withdrawn_total: 1n } };
    const summary = store.ingestPage([late], late.id, AGED.tip_ledger);
    assert.deepEqual(summary, { seen: 1, inserted: 1, duplicates: 0, projectionSkips: 1 });
    assert.equal(store.getStream("10")!.withdrawn, "300000");
    const service = new TimeTravelService(store, { retentionWindowLedgers: AGED.retention_window_ledgers });
    expectExpired(() => service.getStreamAsOf("10", 300));
  });

  test("SURPRISE (flagged): replaying an aged page with a stale latestLedger regresses the tip and re-opens expired history", () => {
    // ingestPage writes `lastLedger` unconditionally, so a replay that reports
    // an older chain tip moves the retention window backwards.
    const store = seededStore();
    const service = new TimeTravelService(store, { retentionWindowLedgers: AGED.retention_window_ledgers });
    expectExpired(() => service.getStreamAsOf("10", 100));
    const aged = agedEvent(indexOfLedger(100));
    store.ingestPage([aged], aged.id, 300);
    assert.equal(store.getState("lastLedger"), "300");
    const reopened = service.getStreamAsOf("10", 100)!;
    assert.equal(reopened.stream.sender, A.SENDER, "ledger 100 is served again after the tip regressed");
    expectExpired(() => service.getStreamAsOf("10", AGED.tip_ledger), "as_of_in_future");
  });

  test("SURPRISE (flagged): an out-of-band prune below the floor makes in-window as-of answers silently partial", () => {
    // No pruning engine exists; this simulates an operator deleting journal rows
    // older than the retention boundary, which the journal-floor check anticipates.
    const store = seededStore({ pushConsumer: true });
    store.analytics.drain();
    const analyticsBefore = plain(store.analytics.readAsset());
    store.db.prepare("DELETE FROM events WHERE ledger < ?").run(BOUNDARY);
    assert.equal(store.journalFloorLedger(), BOUNDARY);
    const service = new TimeTravelService(store, { retentionWindowLedgers: AGED.retention_window_ledgers });
    expectExpired(() => service.getStreamAsOf("12", BOUNDARY - 1));
    // Stream 12's creation (ledger 499) is gone; a query at 501 is in-window and
    // returns a record with no sender, recipient, token or deposit.
    const partial = service.getStreamAsOf("12", 501)!;
    assert.deepEqual([partial.stream.sender, partial.stream.deposit, partial.stream.withdrawn], [null, null, "1000"]);
    // The live projection and the analytics totals survive the prune...
    assert.equal(store.getStream("12")!.deposit, "7000");
    store.analytics.rebuild("fixture-prune");
    assert.deepEqual(plain(store.analytics.readAsset()), analyticsBefore);
    // ...but the accrual buckets do not: the outbox journal takes
    // `ledger_closed_at` from the events table and falls back to the wall-clock
    // `ingested_at` once the event row is gone, so a rebuild moves the pruned
    // facts out of their chain-time bucket into a "now" bucket.
    const chainBuckets = new Set([AGED.base_ms, AGED.base_ms + 3_600_000]);
    const buckets = store.analytics.readBuckets({});
    assert.equal(buckets.find((b) => b.bucket_start_ms === AGED.base_ms)!.funded, 5_000n, "only stream 11's in-window deposit stays at chain time");
    const displaced = buckets.filter((b) => !chainBuckets.has(b.bucket_start_ms));
    assert.equal(displaced.reduce((sum, b) => sum + b.funded, 0n), 1_007_000n, "stream 10 + stream 12 deposits are re-bucketed at wall-clock time");
    assert.equal(buckets.reduce((sum, b) => sum + b.funded, 0n), 1_512_000n, "bucket totals still sum to the asset total");

    // Re-ingesting a pruned event re-journals it (the journal is idempotent by
    // id, not tombstoned), lowers the floor, does not enqueue a second outbox
    // event and does not rewind the projection.
    const outboxBefore = store.outbox.stats();
    const pruned = agedEvent(indexOfLedger(499));
    assert.deepEqual(store.ingestPage([pruned], pruned.id, AGED.tip_ledger), { seen: 1, inserted: 1, duplicates: 0, projectionSkips: 1 });
    assert.equal(store.journalFloorLedger(), 499);
    assert.deepEqual(store.outbox.stats().events, outboxBefore.events);
    assert.deepEqual(store.outbox.stats().depth, outboxBefore.depth);
    assert.equal(store.getStream("12")!.lastLedger, 501);
  });
});

describe("retention: webhook previous-secret overlap expiry (webhooks/store.ts)", () => {
  const T0 = AGED.base_ms;
  const OVERLAP = 60_000;

  function rotated(): { store: StreamStore; id: string; previous: string; current: string; expiresAt: number } {
    const store = new StreamStore(":memory:");
    const endpoint = store.webhooks.createEndpoint({ url: "https://hooks.example.com/rotate", events: ["*"], secret: "whsec_fixture_original", nowMs: T0 });
    const result = store.webhooks.rotateEndpointSecret(endpoint.id, { secret: "whsec_fixture_rotated", overlapMs: OVERLAP, nowMs: T0 + 1_000 });
    return { store, id: endpoint.id, previous: result.previous_secret, current: result.secret, expiresAt: result.expires_at };
  }

  test("one millisecond before expiry the previous secret survives", () => {
    const { store, id, previous, expiresAt } = rotated();
    assert.equal(expiresAt, T0 + 1_000 + OVERLAP);
    assert.equal(store.webhooks.expireRotationOverlap(expiresAt - 1), 0);
    assert.equal(store.webhooks.getEndpoint(id)!.previous_secret, previous);
  });

  test("exactly at the expiry timestamp the previous secret is pruned (inclusive boundary); current secret untouched", () => {
    const { store, id, current, expiresAt } = rotated();
    assert.equal(store.webhooks.expireRotationOverlap(expiresAt), 1);
    const after = store.webhooks.getEndpoint(id)!;
    assert.equal(after.previous_secret, null);
    assert.equal(after.previous_secret_fingerprint, null);
    assert.equal(after.previous_secret_expires_at, null);
    assert.equal(after.secret, current);
    assert.equal(store.webhooks.expireRotationOverlap(expiresAt + 1), 0, "pruning is idempotent");
  });

  test("redacted and unredacted endpoint views never carry either secret, before or after expiry", () => {
    const { store, id, expiresAt } = rotated();
    for (const enabled of [true, false]) {
      assert.deepEqual(scanExposures(redactWebhookEndpoint(store.webhooks.getEndpoint(id)!, enabled)), []);
    }
    store.webhooks.expireRotationOverlap(expiresAt);
    for (const enabled of [true, false]) {
      assert.deepEqual(scanExposures(redactWebhookEndpoint(store.webhooks.getEndpoint(id)!, enabled)), []);
    }
  });

  test("KNOWN GAP: rotation history rows (fingerprints only) have no retention path", () => {
    const { store, id, expiresAt } = rotated();
    store.webhooks.expireRotationOverlap(expiresAt + 365 * 24 * 3_600_000);
    const history = store.webhooks.listRotations(id);
    assert.equal(history.length, 1);
    assert.ok(!JSON.stringify(history).includes("whsec_"), "history holds fingerprints, never secret material");
  });
});

describe("retention: outbox and analytics (outbox/store.ts, analytics/store.ts)", () => {
  test("KNOWN GAP: outbox journal rows and delivered intents have no age-based pruning", () => {
    const store = seededStore({ pushConsumer: true });
    const due = store.outbox.dueIntents("fixture-push", 100, Number.MAX_SAFE_INTEGER);
    assert.equal(due.length, AGED.events.length);
    for (const intentId of due) {
      const token = store.outbox.claimToken();
      assert.ok(store.outbox.claimIntent(intentId, token, AGED.base_ms));
      assert.ok(store.outbox.markDelivered(intentId, token));
    }
    const stats = store.outbox.stats();
    assert.equal(stats.events, AGED.events.length, "aged outbox events are all retained");
    assert.equal(stats.depth.delivered, AGED.events.length, "delivered intents are retained");
    // The journal replay feed still serves the oldest (ledger 100) payload in full.
    const first = store.outbox.journalAfterSeq(0, 1)[0];
    assert.equal(first.ledger, 100);
    assert.equal((first.payload as Record<string, unknown>).sender, A.SENDER);
  });

  test("KNOWN GAP: analytics views have no retention; aged and recent facts fold into exact totals", () => {
    const store = seededStore();
    store.analytics.drain();
    const asset = plain(store.analytics.readAsset());
    assert.deepEqual(asset, [
      {
        token: A.TOKEN,
        streams_created: "3n",
        streams_active: "2n",
        funded: "1512000n",
        claimed: "301000n",
        settled: "3000n",
        refunded: "2000n",
        rate_per_second: "150n",
        escrow_remaining: "1206000n",
      },
    ]);
    // The escrow identity holds over aged + recent facts.
    const row = store.analytics.readAsset()[0];
    assert.equal(row.escrow_remaining, row.funded - row.claimed - row.settled - row.refunded);
    // The aged hour bucket (ledgers 100..700) is still readable next to the recent one.
    assert.deepEqual(
      store.analytics.readBuckets({}).map((bucket) => [bucket.bucket_start_ms, bucket.funded, bucket.claimed, bucket.withdrawals]),
      [
        [AGED.base_ms, 1_012_000n, 101_000n, 2n],
        [AGED.base_ms + 3_600_000, 500_000n, 200_000n, 1n],
      ],
    );
  });

  test("analytics rebuild and re-ingest of aged events are idempotent (no double counting)", () => {
    const store = seededStore();
    store.analytics.drain();
    const before = plain([store.analytics.readAsset(), store.analytics.readBuckets({}), store.analytics.readAddress(A.SENDER)]);
    store.analytics.rebuild("fixture-rebuild");
    assert.deepEqual(plain([store.analytics.readAsset(), store.analytics.readBuckets({}), store.analytics.readAddress(A.SENDER)]), before);
    const replay = agedEvents((event) => event.ledger < BOUNDARY);
    store.ingestPage(replay, replay[replay.length - 1].id, AGED.tip_ledger);
    store.analytics.drain();
    assert.deepEqual(plain([store.analytics.readAsset(), store.analytics.readBuckets({}), store.analytics.readAddress(A.SENDER)]), before);
  });

  test("KNOWN GAP: analytics reads are not routed through the shared redactor", () => {
    // address_totals rows carry the full address and token; nothing in the
    // analytics read path calls redaction.ts. The shared redactor would
    // truncate both (see the analytics_rows goldens).
    const store = seededStore();
    store.analytics.drain();
    const rows = store.analytics.readAddress(A.SENDER);
    assert.ok(rows.length > 0);
    assert.equal(rows[0].address, A.SENDER);
    assert.equal(rows[0].token, A.TOKEN);
  });
});
