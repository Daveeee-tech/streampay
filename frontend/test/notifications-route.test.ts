import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

// The route imports "@/lib/notifications"; the shared test loader resolves it.
register(pathToFileURL(path.resolve(import.meta.dirname, "loader.mjs")).href);

const route = await import("../app/api/notifications/route.ts");
const digestsRoute = await import("../app/api/notifications/digests/route.ts");
const { defaultSubscriptionStore, defaultDispatcher, MockSinkNotifier } = await import(
  "../lib/notifications/index.ts"
);

const URL_BASE = "http://localhost:3000/api/notifications";

function post(body: unknown): Request {
  return new Request(URL_BASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patch(body: unknown): Request {
  return new Request(URL_BASE, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Requests a challenge for the keypair's address and signs it. */
async function signChallenge(keypair: Keypair): Promise<{ challengeText: string; signature: string }> {
  const challengeRes = await route.POST(post({ action: "challenge", address: keypair.publicKey() }));
  assert.equal(challengeRes.status, 200);
  const { challenge } = await challengeRes.json();
  const signature = Buffer.from(keypair.sign(Buffer.from(challenge.message, "utf8"))).toString("base64");
  return { challengeText: challenge.message, signature };
}

async function signedSubscribe(extra: Record<string, unknown>) {
  const keypair = Keypair.random();
  const address = keypair.publicKey();
  const res = await route.POST(
    post({
      action: "subscribe",
      address,
      ...(await signChallenge(keypair)),
      channel: "email",
      config: { email: { email: "digest@example.com", digest: extra.digest ?? "instant" } },
      eventTypes: ["claim"],
      ...extra,
    })
  );
  return { res, address, keypair };
}

describe("/api/notifications digest scheduling fields (#875)", () => {
  beforeEach(() => {
    defaultSubscriptionStore.clear();
  });

  it("accepts and returns timeZone + digestHourLocal", async () => {
    const { res, address } = await signedSubscribe({
      digest: "daily_digest",
      timeZone: "America/New_York",
      digestHourLocal: 7,
    });
    assert.equal(res.status, 200);
    const { subscription } = await res.json();
    assert.equal(subscription.timeZone, "America/New_York");
    assert.equal(subscription.digestHourLocal, 7);
    assert.equal(subscription.digest, "daily_digest");
    assert.equal(typeof subscription.nextDigestAt, "number");

    const list = await route.GET(new Request(`${URL_BASE}?address=${address}`));
    const body = await list.json();
    assert.equal(body.subscriptions.length, 1);
    assert.equal(body.subscriptions[0].timeZone, "America/New_York");
    assert.equal(body.subscriptions[0].digestHourLocal, 7);
  });

  it("rejects an invalid IANA time zone with 400", async () => {
    for (const timeZone of ["Mars/Olympus_Mons", "+05:30", "", 123]) {
      const { res } = await signedSubscribe({ digest: "daily_digest", timeZone });
      assert.equal(res.status, 400, `timeZone ${JSON.stringify(timeZone)} should be rejected`);
      const body = await res.json();
      assert.match(body.error, /Invalid timeZone/);
    }
  });

  it("rejects digestHourLocal outside 0-23 or non-integer with 400", async () => {
    for (const digestHourLocal of [-1, 24, 9.5, "9"]) {
      const { res } = await signedSubscribe({
        digest: "daily_digest",
        timeZone: "Asia/Kolkata",
        digestHourLocal,
      });
      assert.equal(res.status, 400, `digestHourLocal ${JSON.stringify(digestHourLocal)} should be rejected`);
      const body = await res.json();
      assert.match(body.error, /Invalid digestHourLocal/);
    }
  });

  it("leaves subscriptions without a time zone unchanged", async () => {
    const { res } = await signedSubscribe({ digest: "daily_digest" });
    assert.equal(res.status, 200);
    const { subscription } = await res.json();
    assert.equal(subscription.timeZone, undefined);
    assert.equal(subscription.digestHourLocal, undefined);
    assert.equal(subscription.nextDigestAt, undefined);
  });

  it("PATCH updates the time zone and validates it when signed by the owner", async () => {
    const { res, address, keypair } = await signedSubscribe({
      digest: "daily_digest",
      timeZone: "America/New_York",
      digestHourLocal: 9,
    });
    const { subscription } = await res.json();

    const bad = await route.PATCH(
      patch({ id: subscription.id, address, timeZone: "Nowhere/Land", ...(await signChallenge(keypair)) })
    );
    assert.equal(bad.status, 400);

    const ok = await route.PATCH(
      patch({
        id: subscription.id,
        address,
        timeZone: "Asia/Kolkata",
        digestHourLocal: 18,
        ...(await signChallenge(keypair)),
      })
    );
    assert.equal(ok.status, 200);
    const updated = (await ok.json()).subscription;
    assert.equal(updated.timeZone, "Asia/Kolkata");
    assert.equal(updated.digestHourLocal, 18);

    const missing = await route.PATCH(patch({ address, ...(await signChallenge(keypair)) }));
    assert.equal(missing.status, 400);
  });

  it("PATCH requires a valid signature and ownership of the subscription", async () => {
    const { res, address, keypair } = await signedSubscribe({
      digest: "daily_digest",
      timeZone: "America/New_York",
    });
    const { subscription } = await res.json();
    const change = { id: subscription.id, address, timeZone: "Asia/Kolkata" };
    const unchanged = async () => {
      const [current] = await defaultSubscriptionStore.getSubscriptionsForAddress(address);
      assert.equal(current.timeZone, "America/New_York");
    };

    // No credentials at all.
    const anonymous = await route.PATCH(patch(change));
    assert.equal(anonymous.status, 401);
    await unchanged();

    // A challenge for the victim's address signed by someone else's key.
    const attacker = Keypair.random();
    const forgedChallenge = await signChallenge(keypair);
    const forged = await route.PATCH(
      patch({
        ...change,
        challengeText: forgedChallenge.challengeText,
        signature: Buffer.from(
          attacker.sign(Buffer.from(forgedChallenge.challengeText, "utf8"))
        ).toString("base64"),
      })
    );
    assert.equal(forged.status, 401);
    await unchanged();

    // A validly signed request for the attacker's own address cannot touch the victim's subscription.
    const otherOwner = await route.PATCH(
      patch({ ...change, address: attacker.publicKey(), ...(await signChallenge(attacker)) })
    );
    assert.equal(otherOwner.status, 404);
    await unchanged();

    // A signed challenge is single-use: replaying it is rejected.
    const signed = await signChallenge(keypair);
    assert.equal((await route.PATCH(patch({ ...change, ...signed }))).status, 200);
    const replay = await route.PATCH(patch({ ...change, timeZone: "Europe/Paris", ...signed }));
    assert.equal(replay.status, 401);
    const [current] = await defaultSubscriptionStore.getSubscriptionsForAddress(address);
    assert.equal(current.timeZone, "Asia/Kolkata");
  });

  it("PATCH opt-out delivers buffered events immediately instead of stranding them", async () => {
    const sink = new MockSinkNotifier("email");
    defaultDispatcher.registerNotifier(sink);
    const { res, address, keypair } = await signedSubscribe({
      digest: "daily_digest",
      timeZone: "America/New_York",
    });
    const { subscription } = await res.json();
    const event = {
      id: "evt_route_optout",
      type: "claim" as const,
      address,
      timestamp: Math.floor(Date.now() / 1000),
      payload: { streamId: "875", sender: address, recipient: address, token: "CAS", deposit: "1", amount: "1" },
    };
    const queued = await defaultDispatcher.dispatchStreamEvent(event);
    assert.equal(queued.queuedCount, 1);
    assert.equal(sink.delivered.length, 0);

    const optOut = await route.PATCH(
      patch({ id: subscription.id, address, timeZone: null, ...(await signChallenge(keypair)) })
    );
    assert.equal(optOut.status, 200);
    const body = await optOut.json();
    assert.equal(body.pendingDigest, "delivered");
    assert.equal(body.subscription.timeZone, undefined);
    assert.equal(sink.delivered.length, 1);
    assert.deepEqual(sink.delivered[0].digestEvents?.map((e: { id: string }) => e.id), ["evt_route_optout"]);
    assert.equal(await defaultSubscriptionStore.pendingDigestCount(subscription.id), 0);
  });

  it("rejects timeZone / digestHourLocal for non-email channels", async () => {
    const keypair = Keypair.random();
    const address = keypair.publicKey();
    const res = await route.POST(
      post({
        action: "subscribe",
        address,
        ...(await signChallenge(keypair)),
        channel: "webhook",
        config: { webhook: { url: "https://example.com/hook" } },
        eventTypes: ["claim"],
        digest: "daily_digest",
        timeZone: "America/New_York",
      })
    );
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /email digests only/);
  });
});

describe("/api/notifications/digests cron tick (#875)", () => {
  const SECRET = "test-digest-cron-secret";
  const tick = (authorization?: string) =>
    digestsRoute.POST(
      new Request(`${URL_BASE}/digests`, {
        method: "POST",
        headers: authorization ? { authorization } : {},
      })
    );

  it("is disabled without a configured secret", async () => {
    delete process.env.STREAMPAY_DIGEST_CRON_SECRET;
    assert.equal((await tick(`Bearer ${SECRET}`)).status, 503);
  });

  it("rejects a missing or wrong bearer token and flushes with the right one", async () => {
    process.env.STREAMPAY_DIGEST_CRON_SECRET = SECRET;
    try {
      assert.equal((await tick()).status, 401);
      assert.equal((await tick("Bearer nope")).status, 401);
      const ok = await tick(`Bearer ${SECRET}`);
      assert.equal(ok.status, 200);
      const { result } = await ok.json();
      assert.equal(typeof result.dueCount, "number");
      assert.equal(typeof result.expiredCount, "number");
    } finally {
      delete process.env.STREAMPAY_DIGEST_CRON_SECRET;
    }
  });
});
