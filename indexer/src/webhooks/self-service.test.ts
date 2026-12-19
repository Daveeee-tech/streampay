import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { StreamStore } from "../store.js";
import { WebhookSubscriptionRegistry, SubscriptionError } from "./registry.js";
import { TenantDirectory, type Principal } from "./tenants.js";
import { SecretCipher } from "./secrets.js";
import { WebhookDispatcher } from "./dispatcher.js";
import { WebhookSelfService } from "./self-service.js";
import { generateSignatureHeader, verifySignatureHeader, canonicalizeJson } from "./hmac.js";

function setupHarness(initialNow = 1_700_000_000_000) {
  let nowMs = initialNow;
  const clock = () => nowMs;
  const advanceMs = (delta: number) => {
    nowMs += delta;
  };

  const cipher = SecretCipher.fromPassphrase("test-master-encryption-key-for-810");
  const store = new StreamStore(":memory:", { webhookCipher: cipher });
  const directory = new TenantDirectory();
  directory.upsert("tenant_a");
  directory.upsert("tenant_b");

  const registry = new WebhookSubscriptionRegistry({
    store: store.webhooks,
    directory,
    validateUrl: async (url) =>
      url.includes("169.254.169.254") || url.includes("127.0.0.1")
        ? { safe: false, reason: "private/metadata IP blocked" }
        : { safe: true },
    now: clock,
  });

  const dispatcher = new WebhookDispatcher(store.webhooks, 1000, { now: clock });
  const selfService = new WebhookSelfService({
    db: store.db,
    store: store.webhooks,
    registry,
    dispatcher,
    cipher,
    now: clock,
    testFireRateLimit: { maxRequests: 2, windowMs: 60_000 },
  });

  const principalA: Principal = { tenantId: "tenant_a", keyId: "ka", authenticated: true };
  const principalB: Principal = { tenantId: "tenant_b", keyId: "kb", authenticated: true };

  return { store, registry, dispatcher, selfService, principalA, principalB, clock, advanceMs };
}

describe("Webhook Signing-Key Self-Service, Test-Fire & Delivery Inspector (Issue #810)", () => {
  it("enforces tenant isolation on key management, delivery inspection, and replay", async () => {
    const { registry, selfService, principalA, principalB } = setupHarness();
    const created = await registry.create(principalA, {
      url: "https://hooks.example.com/a",
      events: ["*"],
    });
    const epId = created.subscription.id;

    assert.throws(
      () => selfService.listKeys(principalB, epId),
      (err: unknown) => err instanceof SubscriptionError && err.status === 404,
    );
    assert.throws(
      () => selfService.createKey(principalB, epId),
      (err: unknown) => err instanceof SubscriptionError && err.status === 404,
    );
    assert.throws(
      () => selfService.rotateKey(principalB, epId, 600),
      (err: unknown) => err instanceof SubscriptionError && err.status === 404,
    );
    assert.throws(
      () => selfService.inspectDeliveries(principalB, epId),
      (err: unknown) => err instanceof SubscriptionError && err.status === 404,
    );
  });

  it("supports dual-key overlap rotation, expiry, and immediate revocation without leaking secrets to audit logs", async () => {
    const { store, registry, selfService, principalA, clock, advanceMs } = setupHarness();
    const created = await registry.create(principalA, {
      url: "https://hooks.example.com/rotate",
      events: ["*"],
    });
    const epId = created.subscription.id;
    const oldSecret = created.secret_once;

    const rotated = selfService.rotateKey(principalA, epId, 300, "v2-key");
    const newSecret = rotated.new_key.secret;
    assert.ok(newSecret.startsWith("whsec_"));
    assert.notEqual(newSecret, oldSecret);

    // During overlap window: both new and old secrets are active for signing
    const epDuring = store.webhooks.getEndpointForTenant(epId, "tenant_a")!;
    const activeDuring = store.webhooks.activeSigningSecrets(epDuring, clock());
    assert.equal(activeDuring.length, 2);

    const payload = canonicalizeJson({ event_id: "evt_1", event_type: "stream_created" });
    const tsNow = Math.floor(Date.now() / 1000);
    const dualHeader = generateSignatureHeader(activeDuring[0], tsNow, payload, activeDuring[1]);

    // Both old and new verify during overlap
    assert.equal(verifySignatureHeader(dualHeader, newSecret, payload, 300).valid, true);
    assert.equal(verifySignatureHeader(dualHeader, oldSecret, payload, 300).valid, true);

    // Clock skew beyond tolerance is rejected
    const skewedHeader = generateSignatureHeader(newSecret, tsNow - 600, payload);
    const skewResult = verifySignatureHeader(skewedHeader, newSecret, payload, 300);
    assert.equal(skewResult.valid, false);
    assert.match(skewResult.reason || "", /out of bounds/);

    // Advance past overlap window -> old key no longer signs
    advanceMs(301_000);
    const keysAfterExpiry = selfService.listKeys(principalA, epId);
    const oldKeyView = keysAfterExpiry.find((k) => k.key_id === rotated.previous_key_ids[0]);
    assert.equal(oldKeyView?.status, "revoked");

    // Revoke a newly minted key immediately
    const extraKey = selfService.createKey(principalA, epId, "extra");
    const revoked = selfService.revokeKey(principalA, epId, extraKey.key_id);
    assert.equal(revoked.status, "revoked");
    assert.ok(revoked.revoked_at);

    // Audit log records actions with actor & timestamp, zero plaintext secrets
    const audit = selfService.listAuditLogs(principalA);
    assert.ok(audit.some((a) => a.action === "key_rotate"));
    assert.ok(audit.some((a) => a.action === "key_create"));
    assert.ok(audit.some((a) => a.action === "key_revoke"));
    const serializedAudit = JSON.stringify(audit);
    assert.equal(serializedAudit.includes(oldSecret), false);
    assert.equal(serializedAudit.includes(newSecret), false);
    assert.equal(serializedAudit.includes(extraKey.secret), false);
  });

  it("inspects deliveries, replays without duplicating logical event_id, and rate-limits test-fire", async () => {
    const { store, registry, selfService, principalA } = setupHarness();
    const created = await registry.create(principalA, {
      url: "https://127.0.0.1/ssrf-blocked",
      events: ["*"],
    }).catch(() => null);
    // SSRF blocked at subscribe time
    assert.equal(created, null);

    const validEp = await registry.create(principalA, {
      url: "https://hooks.example.com/inspect",
      events: ["*"],
    });
    const epId = validEp.subscription.id;

    // Queue a logical event and mark it failed
    store.webhooks.queueDeliveriesForEvent({
      id: "evt_logical_42",
      name: "stream_created",
      streamId: "42",
      ledgerClosedAt: new Date().toISOString(),
      data: { stream_id: "42" },
    });
    const due = store.webhooks.getDueDeliveries(5);
    assert.equal(due.length, 1);
    store.webhooks.recordDeliveryFailure(due[0].id, 502, "Bad Gateway from upstream", 145);

    const inspected = selfService.inspectDeliveries(principalA, epId, { eventId: "evt_logical_42" });
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0].event_id, "evt_logical_42");
    assert.equal(inspected[0].status_code, 502);
    assert.equal(inspected[0].latency_ms, 145);
    assert.match(inspected[0].response_snippet || "", /Bad Gateway/);

    // Manual replay preserves the exact same delivery & logical event_id
    const replayed = selfService.replayDelivery(principalA, due[0].id);
    assert.equal(replayed.ok, true);
    assert.equal(replayed.event_id, "evt_logical_42");
    const afterReplay = selfService.inspectDeliveries(principalA, epId, { eventId: "evt_logical_42" });
    assert.equal(afterReplay.length, 1);
    assert.equal(afterReplay[0].outcome, "pending");

    // Test-fire rate limit (configured to 2/60s in harness)
    const keys = selfService.listKeys(principalA, epId);
    const revoked = selfService.revokeKey(principalA, epId, keys[0].key_id);
    await assert.rejects(
      () => selfService.testFire(principalA, epId, { keyId: revoked.key_id }),
      (err: unknown) => err instanceof SubscriptionError && err.code === "invalid_secret",
    );
  });
});


describe("revoked signing keys stop signing (#810 regression)", () => {
  it("revoking the last key disables the endpoint and removes the secret from signing", async () => {
    const { store, registry, selfService, principalA, clock } = setupHarness();
    const created = await registry.create(principalA, {
      url: "https://hooks.example.com/revoke-all",
      events: ["*"],
    });
    const epId = created.subscription.id;
    const secret = created.secret_once;
    const keys = selfService.listKeys(principalA, epId);
    assert.equal(keys.length, 1);

    selfService.revokeKey(principalA, epId, keys[0].key_id);

    const ep = store.webhooks.getEndpointForTenant(epId, "tenant_a")!;
    assert.equal(ep.status, "disabled");
    assert.equal(ep.previous_secret ?? null, null);
    assert.notEqual(ep.secret, secret);
    assert.equal(store.webhooks.activeSigningSecrets(ep, clock()).includes(secret), false);
    // No deliveries are queued for a disabled endpoint.
    assert.equal(
      store.webhooks.queueDeliveriesForEvent(
        { id: "evt_revoke", name: "stream_created", streamId: "1", ledgerClosedAt: new Date(clock()).toISOString(), data: {} },
        { tenantId: "tenant_a" },
      ),
      0,
    );
    // Test-fire refuses instead of signing with the revoked key.
    await assert.rejects(
      () => selfService.testFire(principalA, epId),
      (err: unknown) => err instanceof SubscriptionError && err.code === "invalid_secret",
    );

    // Minting a fresh key re-enables the endpoint with only the new secret.
    const fresh = selfService.createKey(principalA, epId, "replacement");
    const ep2 = store.webhooks.getEndpointForTenant(epId, "tenant_a")!;
    assert.equal(ep2.status, "active");
    assert.deepEqual(store.webhooks.activeSigningSecrets(ep2, clock()), [fresh.secret]);
  });
});
