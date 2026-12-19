import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import {
  pollAutomationEvents,
  computeAccrualSnapshot,
  buildDraftStreamIntent,
  encodePollCursor,
  rawEventNamesForTypes,
  CANONICAL_TRIGGER_EVENTS,
  type RawIndexedEvent,
} from "./automation.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

describe("Automation Integrations: Zapier, Make, n8n & Polling Fallback (Issue #813)", () => {
  const sampleEvents: RawIndexedEvent[] = [
    {
      id: "evt_100",
      name: "created",
      streamId: "1",
      ledgerClosedAt: "2026-06-01T10:00:00.000Z",
      data: { deposit: "1000" },
    },
    {
      id: "evt_101",
      name: "withdrawn",
      streamId: "1",
      ledgerClosedAt: "2026-06-01T10:05:00.000Z",
      data: { amount: "250" },
    },
    {
      id: "evt_102",
      name: "cancelled",
      streamId: "1",
      ledgerClosedAt: "2026-06-01T10:10:00.000Z",
      data: { refunded: "750" },
    },
  ];

  it("maps canonical events with stable dedupe_key and cursor pagination", () => {
    const nowSec = Math.floor(new Date("2026-06-01T11:00:00.000Z").getTime() / 1000);
    const page1 = pollAutomationEvents(sampleEvents, { limit: 2, nowSec });
    assert.equal(page1.resync_required, false);
    if (page1.resync_required) return;

    assert.equal(page1.items.length, 2);
    assert.equal(page1.has_more, true);
    assert.equal(page1.items[0].event_type, "stream_created");
    assert.equal(page1.items[0].dedupe_key, "evt_100:stream_created");
    assert.equal(page1.items[1].event_type, "stream_withdrawn");
    assert.equal(page1.items[1].dedupe_key, "evt_101:stream_withdrawn");

    const page2 = pollAutomationEvents(sampleEvents, {
      cursor: page1.next_cursor!,
      limit: 2,
      nowSec,
    });
    assert.equal(page2.resync_required, false);
    if (page2.resync_required) return;

    assert.equal(page2.items.length, 1);
    assert.equal(page2.has_more, false);
    assert.equal(page2.items[0].event_id, "evt_102");
    assert.equal(page2.items[0].event_type, "stream_cancelled");
  });

  it("returns explicit resync_required response on expired polling cursor", () => {
    const nowSec = Math.floor(new Date("2026-06-15T00:00:00.000Z").getTime() / 1000);
    const oldCursor = encodePollCursor(nowSec - 10 * 24 * 60 * 60, "evt_old");

    const res = pollAutomationEvents(sampleEvents, { cursor: oldCursor, nowSec });
    assert.equal(res.resync_required, true);
    if (!res.resync_required) return;
    assert.equal(res.code, "cursor_expired");
    assert.ok(res.resync_cursor.length > 0);
  });

  it("computes accrual snapshot and generates non-custodial draft stream link", () => {
    const snap = computeAccrualSnapshot(
      {
        id: "42",
        sender: Keypair.random().publicKey(),
        recipient: Keypair.random().publicKey(),
        token: "USDC",
        deposit: "1000",
        withdrawn: "200",
        start_time: 1000,
        end_time: 2000,
        status: "active",
      },
      1500,
    );
    assert.equal(snap.accrued_estimate, "300");
    assert.equal(snap.remaining, "800");

    const recipient = Keypair.random().publicKey();
    const draft = buildDraftStreamIntent({
      recipient,
      token: "USDC",
      amount: "2500",
      duration_seconds: 2592000,
      memo: "May Payroll",
    });
    assert.equal(draft.custodial, false);
    assert.equal(draft.signing_required_by, "user_wallet");
    assert.ok(draft.draft_url.includes(`recipient=${recipient}`));
    assert.throws(() =>
      buildDraftStreamIntent({
        recipient: "INVALID_KEY",
        token: "USDC",
        amount: "100",
        duration_seconds: 3600,
      }),
    );
  });

  it("validates Zapier, Make, n8n manifests and 5 recipes against indexer/openapi.json", () => {
    const openapi = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "indexer/openapi.json"), "utf8"),
    ) as { paths: Record<string, unknown> };

    const zapier = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "integrations/zapier/manifest.json"), "utf8"),
    );
    const make = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "integrations/make/manifest.json"), "utf8"),
    );
    const n8n = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "integrations/n8n/node-definition.json"), "utf8"),
    );
    const recipesDoc = JSON.parse(
      fs.readFileSync(path.join(repoRoot, "integrations/recipes.json"), "utf8"),
    );

    assert.equal(zapier.authentication.custodial_keys_allowed, false);
    assert.equal(make.connection.custodial_keys_allowed, false);
    assert.equal(n8n.credentials.custodial_keys_allowed, false);

    // Ensure all 5 canonical trigger events are covered in Zapier manifest
    const zapierEvents = zapier.triggers.map((t: { event_type: string }) => t.event_type);
    for (const ev of CANONICAL_TRIGGER_EVENTS) {
      assert.ok(zapierEvents.includes(ev), `Zapier manifest missing trigger ${ev}`);
    }

    // Ensure every documented read integration endpoint exists in openapi.json (drift check)
    for (const ep of [
      "/api/integrations/events/poll",
      "/api/integrations/streams",
      "/api/integrations/streams/{id}",
    ]) {
      assert.ok(openapi.paths[ep], `openapi.json missing integration path ${ep}`);
    }

    // Verify at least 5 recipes with redacted default privacy mode
    assert.ok(recipesDoc.recipes.length >= 5);
    for (const r of recipesDoc.recipes) {
      assert.equal(r.privacy_mode, "redacted_default");
      assert.equal(r.dedupe_field, "dedupe_key");
    }
  });
});


describe("polling SQL filter mapping (#813 regression)", () => {
  it("maps canonical types to every raw indexed name", () => {
    assert.deepEqual(rawEventNamesForTypes(["stream_created"]).sort(), ["create", "created", "stream_created"]);
    assert.ok(rawEventNamesForTypes(["withdrawn"]).includes("stream_withdrawn"));
    assert.deepEqual(rawEventNamesForTypes(["custom_event"]), ["custom_event"]);
  });
});
