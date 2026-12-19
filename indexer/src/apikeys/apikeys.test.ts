import assert from "node:assert/strict";
import * as http from "node:http";
import test from "node:test";
import { StreamStore } from "../store.js";
import { createApp } from "../index.js";
import { AnalyticsMetrics } from "../analytics/metrics.js";
import { AnalyticsRefresher } from "../analytics/refresh.js";
import { TenantDirectory } from "../webhooks/tenants.js";
import { MAX_HOURLY_QUOTA, MAX_RATE_LIMIT_PER_MINUTE, UsageMeter, type ApiKeyScope } from "./store.js";
import { requiredScope, routeLabel, type ApiKeysApiConfig } from "./middleware.js";

const ADMIN = "test-admin-token-0123456789";
const ANALYTICS_TOKEN = "analytics-legacy-token";
const ADDRESS = `G${"A".repeat(55)}`;

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  data: any;
  text: string;
}

function request(
  port: number,
  method: string,
  path: string,
  opts: { key?: string; bearer?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.key) headers["x-api-key"] = opts.key;
    if (opts.bearer) headers["authorization"] = `Bearer ${opts.bearer}`;
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(payload));
    }
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => {
        let data: any = text;
        try {
          data = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, data, text });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

interface Harness {
  store: StreamStore;
  port: number;
  clock: { nowMs: number };
  createKey: (tenantId: string, scopes: ApiKeyScope[], extra?: Record<string, unknown>) => Promise<any>;
  close: () => Promise<void>;
}

async function harness(t: { after: (fn: () => Promise<void>) => void }, config: ApiKeysApiConfig = {}): Promise<Harness> {
  const store = new StreamStore(":memory:");
  const clock = { nowMs: Date.parse("2026-12-16T10:00:00Z") };
  const metrics = new AnalyticsMetrics();
  const directory = new TenantDirectory();
  directory.upsert("acme");
  directory.registerKey("acme", "k1", "legacy-webhook-secret-0123456789");
  const app = createApp(
    store,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { refresher: new AnalyticsRefresher(store.analytics, metrics), metrics, enabled: false, apiToken: ANALYTICS_TOKEN },
    { adminToken: ADMIN, now: () => clock.nowMs, meterFlushIntervalMs: 0, legacyTenantDirectory: directory, ...config }
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const close = async (): Promise<void> => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  };
  t.after(close);
  const createKey = async (tenantId: string, scopes: ApiKeyScope[], extra: Record<string, unknown> = {}): Promise<any> => {
    const res = await request(port, "POST", "/api/keys", {
      bearer: ADMIN,
      body: { tenant_id: tenantId, name: `${tenantId}-${scopes.join("-")}`, scopes, ...extra },
    });
    assert.equal(res.status, 201, res.text);
    return res.data;
  };
  return { store, port, clock, createKey, close };
}

test("route scope map is fail-closed with an explicit public allow-list", () => {
  assert.equal(requiredScope("GET", "/health"), null);
  assert.equal(requiredScope("GET", "/graphql/schema"), null);
  assert.equal(requiredScope("GET", "/streams"), "streams:read");
  assert.equal(requiredScope("POST", "/graphql"), "streams:read");
  assert.equal(requiredScope("GET", "/api/analytics/views"), "analytics:read");
  assert.equal(requiredScope("GET", "/api/webhooks/endpoints"), "webhooks:admin");
  assert.equal(requiredScope("GET", "/api/integrations/events/poll"), "streams:read");
  assert.equal(requiredScope("POST", "/api/integrations/draft-stream"), "streams:read");
  assert.equal(requiredScope("POST", "/api/outbox/intents/1/replay"), "outbox:replay");
  assert.equal(requiredScope("GET", "/api/keys"), "keys:admin");
  assert.equal(requiredScope("GET", "/metrics"), "operator:admin");
  assert.equal(requiredScope("GET", "/api/audit/export"), "operator:admin");
  assert.equal(routeLabel("GET", "/api/audit/export"), "GET /api/audit/export");
  assert.equal(requiredScope("GET", "/api/never-heard-of-it"), "operator:admin");
  assert.equal(routeLabel("GET", `/address/${ADDRESS}/streams`), "GET /address/:address/streams");
  assert.equal(routeLabel("GET", "/streams/42/history"), "GET /streams/:id/history");
});

test("key store: hashed at rest, one-time plaintext, prefix collisions, expiry and revocation", async (t) => {
  const { store, clock } = await harness(t);
  const created = store.apiKeys.createKey({ tenantId: "acme", name: "reader", scopes: ["streams:read"] }, "admin-token", clock.nowMs);
  assert.match(created.plaintext, /^spk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
  const row = store.db.prepare("SELECT * FROM api_keys WHERE id = ?").get(created.key.id) as Record<string, unknown>;
  assert.equal(JSON.stringify(row).includes(created.plaintext), false, "plaintext must not be stored");
  assert.notEqual(row.key_hash, created.plaintext);
  assert.equal(created.key.prefix.endsWith("…"), true);
  assert.equal("key" in created.key, false, "metadata view carries no secret");

  assert.equal(store.apiKeys.authenticate(created.plaintext, clock.nowMs).ok, true);
  assert.deepEqual(store.apiKeys.authenticate("spk_0000000000000000_" + "A".repeat(43), clock.nowMs), { ok: false, reason: "invalid" });
  assert.deepEqual(store.apiKeys.authenticate("not-a-key", clock.nowMs), { ok: false, reason: "invalid" });

  // Prefix collision: a second row sharing the prefix must not shadow either key.
  const other = store.apiKeys.createKey({ tenantId: "globex", name: "other", scopes: ["streams:read"] }, "admin-token", clock.nowMs);
  const prefixOf = (key: string): string => key.slice(4, 20);
  const secretOf = (key: string): string => key.slice(21);
  store.db.prepare("UPDATE api_keys SET prefix = ? WHERE id = ?").run(prefixOf(created.plaintext), other.key.id);
  const collidedPlaintext = `spk_${prefixOf(created.plaintext)}_${secretOf(other.plaintext)}`;
  // The collided key's digest was over its original plaintext, so re-mint its
  // hash the way a real collision (same prefix from birth) would have stored it.
  const { createHash } = await import("node:crypto");
  store.db
    .prepare("UPDATE api_keys SET key_hash = ? WHERE id = ?")
    .run(createHash("sha256").update(collidedPlaintext).digest("hex"), other.key.id);
  const first = store.apiKeys.authenticate(created.plaintext, clock.nowMs);
  const second = store.apiKeys.authenticate(collidedPlaintext, clock.nowMs);
  assert.equal(first.ok && first.principal.tenantId, "acme");
  assert.equal(second.ok && second.principal.tenantId, "globex");

  const expiring = store.apiKeys.createKey(
    { tenantId: "acme", name: "short", scopes: ["streams:read"], expiresAtMs: clock.nowMs + 60_000 },
    "admin-token",
    clock.nowMs
  );
  assert.equal(store.apiKeys.authenticate(expiring.plaintext, clock.nowMs + 59_000).ok, true);
  assert.deepEqual(store.apiKeys.authenticate(expiring.plaintext, clock.nowMs + 60_000), { ok: false, reason: "expired" });

  store.apiKeys.revokeKey(created.key.id, "acme", "admin-token", clock.nowMs);
  assert.deepEqual(store.apiKeys.authenticate(created.plaintext, clock.nowMs), { ok: false, reason: "revoked" });
});

test("auth matrix: scope x route, public allow-list, fail-closed unknown routes", async (t) => {
  const h = await harness(t);
  const streams = await h.createKey("acme", ["streams:read"]);
  const analytics = await h.createKey("acme", ["analytics:read"]);
  const webhooks = await h.createKey("acme", ["webhooks:admin"]);
  const outbox = await h.createKey("acme", ["outbox:replay"]);
  const keys = await h.createKey("acme", ["keys:admin"]);
  const operator = await h.createKey("acme", ["operator:admin"]);

  assert.equal((await request(h.port, "GET", "/health")).status, 200);
  assert.equal((await request(h.port, "GET", "/graphql/schema")).status, 200);

  const noKey = await request(h.port, "GET", "/streams");
  assert.equal(noKey.status, 401);
  assert.equal(noKey.data.code, "unauthorized");

  const matrix: Array<[string, string, string, number]> = [
    ["GET", "/streams", streams.key, 200],
    ["GET", "/streams", analytics.key, 403],
    ["GET", "/api/analytics/views", analytics.key, 503], // analytics disabled, but authorised
    ["GET", "/api/analytics/views", streams.key, 403],
    ["GET", "/api/webhooks/endpoints", webhooks.key, 200],
    ["GET", "/api/webhooks/endpoints", streams.key, 403],
    ["GET", "/api/outbox/stats", outbox.key, 200],
    ["GET", "/api/outbox/stats", webhooks.key, 403],
    ["GET", "/api/keys", keys.key, 200],
    ["GET", "/api/keys", streams.key, 403],
    ["GET", "/metrics", operator.key, 200],
    ["GET", "/metrics", keys.key, 403],
  ];
  for (const [method, path, key, expected] of matrix) {
    const res = await request(h.port, method, path, { key });
    assert.equal(res.status, expected, `${method} ${path} expected ${expected}, got ${res.status}: ${res.text}`);
    if (expected === 403) assert.equal(res.data.code, "insufficient_scope");
  }

  // Fail-closed: unknown routes need operator scope, they are never public.
  assert.equal((await request(h.port, "GET", "/api/never-heard-of-it")).status, 401);
  assert.equal((await request(h.port, "GET", "/api/never-heard-of-it", { key: streams.key })).status, 403);
  assert.equal((await request(h.port, "GET", "/api/never-heard-of-it", { key: operator.key })).status, 404);

  // Budget headers ride along on authenticated responses.
  const ok = await request(h.port, "GET", "/streams", { key: streams.key });
  assert.equal(ok.headers["x-ratelimit-limit"], "300");
  assert.ok(Number(ok.headers["x-ratelimit-remaining"]) < 300);
  assert.equal(ok.headers["x-quota-limit"], "10000");

  // Bearer presentation works too.
  assert.equal((await request(h.port, "GET", "/streams", { bearer: streams.key })).status, 200);
});

test("rate limit and hourly quota return 429 with Retry-After, driven by a fake clock", async (t) => {
  const h = await harness(t);
  const key = await h.createKey("acme", ["streams:read"], { rate_limit_per_minute: 2, hourly_quota: 3 });
  assert.equal((await request(h.port, "GET", "/streams", { key: key.key })).status, 200);
  assert.equal((await request(h.port, "GET", "/streams", { key: key.key })).status, 200);
  const limited = await request(h.port, "GET", "/streams", { key: key.key });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.code, "rate_limited");
  assert.equal(limited.data.window, "minute");
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.equal(limited.headers["x-ratelimit-remaining"], "0");

  h.clock.nowMs += 61_000;
  assert.equal((await request(h.port, "GET", "/streams", { key: key.key })).status, 200);
  const quota = await request(h.port, "GET", "/streams", { key: key.key });
  assert.equal(quota.status, 429);
  assert.equal(quota.data.code, "quota_exceeded");
  assert.equal(quota.data.window, "hour");
  assert.ok(Number(quota.headers["retry-after"]) > 60);

  h.clock.nowMs += 3_600_000;
  assert.equal((await request(h.port, "GET", "/streams", { key: key.key })).status, 200);
});

test("GraphQL enforcement: scope, tenant binding, and consistent 429 with no partial data", async (t) => {
  const h = await harness(t);
  const streams = await h.createKey("acme", ["streams:read"], { rate_limit_per_minute: 2, hourly_quota: 100 });
  const analytics = await h.createKey("acme", ["analytics:read"]);
  const body = { queryId: "GetStream", variables: { id: "1" } };

  const denied = await request(h.port, "POST", "/graphql", { key: analytics.key, body });
  assert.equal(denied.status, 403);
  assert.equal(denied.data.data, null);
  assert.equal(denied.data.errors[0].extensions.code, "insufficient_scope");

  const mismatch = await request(h.port, "POST", "/graphql", { key: streams.key, body: { ...body, tenant: "globex" } });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.data.errors[0].extensions.code, "tenant_mismatch");

  const ok = await request(h.port, "POST", "/graphql", { key: streams.key, body });
  assert.equal(ok.status, 200, ok.text);

  const limited = await request(h.port, "POST", "/graphql", { key: streams.key, body });
  assert.equal(limited.status, 429);
  assert.equal(limited.data.data, null, "no partial data on quota exhaustion");
  assert.equal(limited.data.errors[0].extensions.code, "rate_limited");
  assert.ok(limited.data.retryAfter >= 1);
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
});

test("key management: lifecycle, tenant isolation, audit log, last-used", async (t) => {
  const h = await harness(t);
  const acmeAdmin = await h.createKey("acme", ["keys:admin"]);
  const globexAdmin = await h.createKey("globex", ["keys:admin"]);
  const reader = await h.createKey("acme", ["streams:read"]);

  // A tenant admin sees only its own keys and cannot mint for another tenant.
  const list = await request(h.port, "GET", "/api/keys", { key: acmeAdmin.key });
  assert.equal(list.status, 200);
  assert.ok(list.data.keys.every((k: any) => k.tenant_id === "acme"));
  assert.equal(JSON.stringify(list.data).includes(reader.key), false, "list never re-discloses plaintext");
  const foreign = await request(h.port, "POST", "/api/keys", {
    key: acmeAdmin.key,
    body: { tenant_id: "globex", name: "nope", scopes: ["streams:read"] },
  });
  assert.equal(foreign.status, 403);

  // Another tenant's key id is invisible, not forbidden.
  const crossRotate = await request(h.port, "POST", `/api/keys/${reader.id}/rotate`, { key: globexAdmin.key });
  assert.equal(crossRotate.status, 404);
  const crossUsage = await request(h.port, "GET", `/api/keys/${reader.id}/usage`, { key: globexAdmin.key });
  assert.equal(crossUsage.status, 404);

  // Last-used is recorded on first use.
  assert.equal((await request(h.port, "GET", "/streams", { key: reader.key })).status, 200);
  const afterUse = await request(h.port, "GET", "/api/keys", { key: acmeAdmin.key });
  const readerView = afterUse.data.keys.find((k: any) => k.id === reader.id);
  assert.ok(readerView.last_used_at, "last_used_at set after use");

  // Rotation: old secret dies immediately, new one works.
  const rotated = await request(h.port, "POST", `/api/keys/${reader.id}/rotate`, { key: acmeAdmin.key });
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.data.key, reader.key);
  const oldUse = await request(h.port, "GET", "/streams", { key: reader.key });
  assert.equal(oldUse.status, 401);
  assert.equal((await request(h.port, "GET", "/streams", { key: rotated.data.key })).status, 200);

  // Revocation is immediate too.
  const revoked = await request(h.port, "POST", `/api/keys/${reader.id}/revoke`, { key: acmeAdmin.key });
  assert.equal(revoked.data.status, "revoked");
  const revokedUse = await request(h.port, "GET", "/streams", { key: rotated.data.key });
  assert.equal(revokedUse.status, 401);
  assert.equal(revokedUse.data.code, "api_key_revoked");

  // Audit log records the lifecycle for the owning tenant only.
  const audit = await request(h.port, "GET", "/api/keys/audit", { key: acmeAdmin.key });
  const actions = audit.data.audit.map((entry: any) => entry.action);
  for (const expected of ["key.created", "key.rotated", "key.revoked"]) assert.ok(actions.includes(expected), expected);
  const globexAudit = await request(h.port, "GET", "/api/keys/audit", { key: globexAdmin.key });
  assert.ok(globexAudit.data.audit.every((entry: any) => entry.tenant_id === "globex"));

  // Validation errors are documented shapes, not 500s.
  const badScope = await request(h.port, "POST", "/api/keys", {
    bearer: ADMIN,
    body: { tenant_id: "acme", name: "bad", scopes: ["everything"] },
  });
  assert.equal(badScope.status, 400);
  assert.equal(badScope.data.code, "invalid_scopes");
});

test("usage metering: hourly buckets by key/route/status, tenant-scoped, no address labels", async (t) => {
  const h = await harness(t);
  const admin = await h.createKey("acme", ["keys:admin"]);
  const reader = await h.createKey("acme", ["streams:read"]);
  await request(h.port, "GET", `/address/${ADDRESS}/streams`, { key: reader.key });
  await request(h.port, "GET", "/streams/42", { key: reader.key });
  await request(h.port, "GET", "/api/outbox/stats", { key: reader.key }); // 403, still metered

  const usage = await request(h.port, "GET", "/api/keys/usage", { key: admin.key });
  assert.equal(usage.status, 200, usage.text);
  const rows = usage.data.usage.filter((row: any) => row.key_id === reader.id);
  assert.ok(rows.length >= 3, JSON.stringify(rows));
  assert.ok(rows.every((row: any) => row.hour === "2026-12-16T10:00:00.000Z"));
  assert.ok(rows.some((row: any) => row.route === "GET /address/:address/streams" && row.status === 200));
  assert.ok(rows.some((row: any) => row.route === "GET /streams/:id" && row.status === 404));
  assert.ok(rows.some((row: any) => row.route === "GET /api/outbox/stats" && row.status === 403));
  assert.equal(JSON.stringify(usage.data).includes(ADDRESS), false, "no address data in metering labels");
  assert.equal(usage.data.metering.dropped, 0);

  const perKey = await request(h.port, "GET", `/api/keys/${reader.id}/usage`, { key: admin.key });
  assert.ok(perKey.data.usage.every((row: any) => row.key_id === reader.id));
});

test("metering buffer is bounded, drops are counted, recording never blocks on SQLite", async (t) => {
  const { store, clock } = await harness(t);
  const meter = new UsageMeter(store.apiKeys, 100, 0);
  const started = performance.now();
  for (let i = 0; i < 5_000; i++) {
    meter.record({ keyId: "key_load", tenantId: "acme", atMs: clock.nowMs, route: "GET /streams", status: 200 });
  }
  const elapsedMs = performance.now() - started;
  assert.equal(meter.buffered, 100);
  assert.equal(meter.dropped, 4_900);
  assert.ok(elapsedMs < 250, `recording 5000 events took ${elapsedMs}ms`);
  meter.flush();
  assert.equal(meter.buffered, 0);
  const rows = store.apiKeys.queryUsage({ tenantId: "acme", keyId: "key_load" });
  assert.equal(rows[0]?.requests, 100);
});

test("legacy migration credentials work behind config and stop when disabled", async (t) => {
  const h = await harness(t);
  // Analytics bearer token still opens analytics routes (503 = authorised, disabled).
  assert.equal((await request(h.port, "GET", "/api/analytics/views", { bearer: ANALYTICS_TOKEN })).status, 503);
  // …but grants nothing else.
  assert.equal((await request(h.port, "GET", "/streams", { bearer: ANALYTICS_TOKEN })).status, 401);
  // Webhook tenant key still opens webhook routes for its tenant.
  const webhookLegacy = await request(h.port, "GET", "/api/webhooks/endpoints", {
    headers: { "x-streampay-webhook-key": "legacy-webhook-secret-0123456789" },
  });
  assert.equal(webhookLegacy.status, 200, webhookLegacy.text);

  const strict = await harness(t, { legacyBearer: false });
  assert.equal((await request(strict.port, "GET", "/api/analytics/views", { bearer: ANALYTICS_TOKEN })).status, 401);
  assert.equal(
    (
      await request(strict.port, "GET", "/api/webhooks/endpoints", {
        headers: { "x-streampay-webhook-key": "legacy-webhook-secret-0123456789" },
      })
    ).status,
    401
  );
  // API keys still work with legacy paths off.
  const reader = await strict.createKey("acme", ["analytics:read"]);
  assert.equal((await request(strict.port, "GET", "/api/analytics/views", { key: reader.key })).status, 503);
});

test("review fix 1: tenant keys:admin cannot grant or rotate operator:admin, and limits are capped", async (t) => {
  const h = await harness(t);
  const acmeAdmin = await h.createKey("acme", ["keys:admin"]);

  // A tenant admin minting an operator key would promote itself out of its
  // tenant; only the admin token may grant operator:admin.
  const escalate = await request(h.port, "POST", "/api/keys", {
    key: acmeAdmin.key,
    body: { name: "sneaky", scopes: ["operator:admin"] },
  });
  assert.equal(escalate.status, 403, escalate.text);
  assert.equal(escalate.data.code, "scope_not_grantable");

  const operator = await h.createKey("acme", ["operator:admin"]); // via admin token
  assert.equal((await request(h.port, "GET", "/metrics", { key: operator.key })).status, 200);

  // Rotation hands back a fresh plaintext, so it is guarded the same way;
  // the refused rotation must not disturb the existing key.
  const rotate = await request(h.port, "POST", `/api/keys/${operator.id}/rotate`, { key: acmeAdmin.key });
  assert.equal(rotate.status, 403, rotate.text);
  assert.equal(rotate.data.code, "scope_not_grantable");
  assert.equal((await request(h.port, "GET", "/metrics", { key: operator.key })).status, 200);

  // Budgets have hard ceilings, whoever is asking.
  for (const auth of [{ key: acmeAdmin.key }, { bearer: ADMIN }]) {
    const tooFast = await request(h.port, "POST", "/api/keys", {
      ...auth,
      body: { tenant_id: "acme", name: "fast", scopes: ["streams:read"], rate_limit_per_minute: MAX_RATE_LIMIT_PER_MINUTE + 1 },
    });
    assert.equal(tooFast.status, 400, tooFast.text);
    assert.equal(tooFast.data.code, "invalid_limit");
    const tooBig = await request(h.port, "POST", "/api/keys", {
      ...auth,
      body: { tenant_id: "acme", name: "big", scopes: ["streams:read"], hourly_quota: MAX_HOURLY_QUOTA + 1 },
    });
    assert.equal(tooBig.status, 400, tooBig.text);
    assert.equal(tooBig.data.code, "invalid_limit");
  }
  const atCap = await request(h.port, "POST", "/api/keys", {
    key: acmeAdmin.key,
    body: {
      name: "capped",
      scopes: ["streams:read"],
      rate_limit_per_minute: MAX_RATE_LIMIT_PER_MINUTE,
      hourly_quota: MAX_HOURLY_QUOTA,
    },
  });
  assert.equal(atCap.status, 201, atCap.text);
  assert.equal(atCap.data.rate_limit_per_minute, MAX_RATE_LIMIT_PER_MINUTE);
  assert.equal(atCap.data.hourly_quota, MAX_HOURLY_QUOTA);
});

test("review fix 2: analytics:read cannot rebuild or refresh; analytics:admin can", async (t) => {
  assert.equal(requiredScope("POST", "/api/analytics/rebuild"), "analytics:admin");
  assert.equal(requiredScope("POST", "/api/analytics/refresh"), "analytics:admin");
  assert.equal(requiredScope("GET", "/api/analytics/refresh/stats"), "analytics:read");
  assert.equal(requiredScope("GET", "/api/analytics/views"), "analytics:read");

  const h = await harness(t);
  const reader = await h.createKey("acme", ["analytics:read"]);
  const admin = await h.createKey("acme", ["analytics:admin"]);

  for (const path of ["/api/analytics/rebuild", "/api/analytics/refresh"]) {
    const denied = await request(h.port, "POST", path, { key: reader.key, body: {} });
    assert.equal(denied.status, 403, `${path}: ${denied.text}`);
    assert.equal(denied.data.code, "insufficient_scope");
    assert.equal(denied.data.required_scope, "analytics:admin");
    // 503 = authorised but analytics disabled in the harness.
    const allowed = await request(h.port, "POST", path, { key: admin.key, body: {} });
    assert.equal(allowed.status, 503, `${path}: ${allowed.text}`);
    // The legacy operator bearer token keeps its pre-#811 reach in migration.
    const legacy = await request(h.port, "POST", path, { bearer: ANALYTICS_TOKEN, body: {} });
    assert.equal(legacy.status, 503, `${path}: ${legacy.text}`);
  }

  // Scopes stay independent: read opens reads, admin alone does not.
  assert.equal((await request(h.port, "GET", "/api/analytics/views", { key: reader.key })).status, 503);
  assert.equal((await request(h.port, "GET", "/api/analytics/views", { key: admin.key })).status, 403);
});

test("review fix 3: path case and trailing slash cannot misroute the scope check", async (t) => {
  // Express routing is case-insensitive and trailing-slash tolerant; the
  // scope map must resolve the same route the router will.
  assert.equal(requiredScope("GET", "/STREAMS"), "streams:read");
  assert.equal(requiredScope("GET", "/Api/Webhooks/endpoints"), "webhooks:admin");
  assert.equal(requiredScope("POST", "/API/KEYS"), "keys:admin");
  assert.equal(requiredScope("GET", "/HEALTH"), null);
  assert.equal(requiredScope("POST", "/api/analytics/REBUILD/"), "analytics:admin");
  assert.equal(requiredScope("GET", "/streams/"), "streams:read");

  const h = await harness(t);
  const streams = await h.createKey("acme", ["streams:read"]);
  const operator = await h.createKey("acme", ["operator:admin"]);
  const keys = await h.createKey("acme", ["keys:admin"]);

  assert.equal((await request(h.port, "GET", "/STREAMS", { key: streams.key })).status, 200);
  assert.equal((await request(h.port, "GET", "/STREAMS", { key: operator.key })).status, 403);
  assert.equal((await request(h.port, "GET", "/API/KEYS", { key: keys.key })).status, 200);
  const mint = await request(h.port, "POST", "/API/KEYS", {
    key: operator.key,
    body: { name: "sneaky", scopes: ["streams:read"] },
  });
  assert.equal(mint.status, 403, mint.text);
  assert.equal(mint.data.required_scope, "keys:admin");
  assert.equal((await request(h.port, "GET", "/HEALTH")).status, 200);
});

test("review fix 4: metering labels collapse unknown segments to :id", async (t) => {
  assert.equal(routeLabel("GET", "/streams/some-random-id/history"), "GET /streams/:id/history");
  assert.equal(routeLabel("GET", "/api/whatever-1/whatever-2"), "GET /api/:id/:id");
  assert.equal(routeLabel("GET", "/STREAMS/42"), "GET /streams/:id");
  assert.equal(
    routeLabel("POST", "/api/webhooks/endpoints/ep_123/rotate-secret"),
    "POST /api/webhooks/endpoints/:id/rotate-secret"
  );
  assert.equal(routeLabel("GET", `/address/${ADDRESS}/streams`), "GET /address/:address/streams");

  const h = await harness(t);
  const admin = await h.createKey("acme", ["keys:admin"]);
  const reader = await h.createKey("acme", ["streams:read"]);
  // Three distinct caller-chosen segments must land in one usage row.
  await request(h.port, "GET", "/streams/alpha-1", { key: reader.key });
  await request(h.port, "GET", "/streams/beta-2", { key: reader.key });
  await request(h.port, "GET", "/streams/gamma-3", { key: reader.key });

  const usage = await request(h.port, "GET", "/api/keys/usage", { key: admin.key });
  const rows = usage.data.usage.filter((row: any) => row.key_id === reader.id);
  const collapsed = rows.filter((row: any) => row.route === "GET /streams/:id");
  assert.equal(collapsed.length, 1, JSON.stringify(rows));
  assert.equal(collapsed[0].requests, 3);
  assert.equal(JSON.stringify(rows).includes("alpha-1"), false, "raw segment must not reach the label");
});
