import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  NotificationDispatcher,
  SubscriptionStore,
  SmsNotifier,
  WebPushNotifier,
  MockSinkNotifier,
  smsProviderFromEnv,
  twilioSmsProviderFromEnv,
  SMS_NOT_CONFIGURED_MESSAGE,
  issuePhoneVerificationCode,
  verifyPhoneCode,
  clearDestinationVerifications,
  isInQuietHours,
  type SmsProvider,
  type WebPushProvider,
  type StreamEvent,
} from "./index.ts";

const ADDR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const VALID_P256DH = Buffer.alloc(65, 4).toString("base64url");
const VALID_AUTH = Buffer.alloc(16, 7).toString("base64url");

function makeEvent(id: string, type: StreamEvent["type"] = "created", timestamp = 1_700_000_000): StreamEvent {
  return {
    id,
    type,
    address: ADDR,
    timestamp,
    payload: {
      streamId: "42",
      sender: ADDR,
      recipient: ADDR,
      token: "USDC",
      deposit: "1000",
      amount: "100",
    },
  };
}

describe("SMS and Web Push notifications (#809)", () => {
  let store: SubscriptionStore;

  beforeEach(() => {
    store = new SubscriptionStore();
    clearDestinationVerifications();
  });

  it("blocks non-test SMS until phone destination is verified via code challenge", async () => {
    const sent: string[] = [];
    const provider: SmsProvider = {
      async sendSms(to, body) {
        sent.push(`${to}:${body}`);
        return { ok: true };
      },
    };
    const dispatcher = new NotificationDispatcher(store);
    dispatcher.registerNotifier(new SmsNotifier(provider));

    const sub = await store.addSubscription({
      address: ADDR,
      channel: "sms",
      config: { sms: { phoneNumber: "+15551234567" } },
      eventTypes: ["created", "paused", "resumed"],
      destinationVerified: false,
    });

    // Unverified destination receives nothing for non-test events
    const res1 = await dispatcher.dispatchStreamEvent(makeEvent("evt_1", "created"));
    assert.equal(res1.dispatchedCount, 0);
    assert.equal(sent.length, 0);

    // Complete phone code challenge
    const { code } = issuePhoneVerificationCode(ADDR, "+15551234567");
    const check = verifyPhoneCode(ADDR, "+15551234567", code);
    assert.equal(check.verified, true);
    await store.updatePreferences(sub.id, ADDR, { destinationVerified: true });

    // Now verified destination receives the message
    const res2 = await dispatcher.dispatchStreamEvent(makeEvent("evt_2", "paused"));
    assert.equal(res2.successCount, 1);
    assert.equal(sent.length, 1);
  });

  it("is idempotent on outbox idempotency key (never double-sends on replay)", async () => {
    const sink = new MockSinkNotifier("sms");
    const dispatcher = new NotificationDispatcher(store);
    dispatcher.registerNotifier(sink);

    const { code } = issuePhoneVerificationCode(ADDR, "+15551234567");
    verifyPhoneCode(ADDR, "+15551234567", code);

    await store.addSubscription({
      address: ADDR,
      channel: "sms",
      config: { sms: { phoneNumber: "+15551234567" } },
      eventTypes: ["created"],
      destinationVerified: true,
    });

    const evt = makeEvent("evt_replay_1", "created");
    await dispatcher.dispatchStreamEvent(evt);
    await dispatcher.dispatchStreamEvent(evt); // replay
    assert.equal(sink.delivered.length, 1);
  });

  it("permanently disables destination on SMS STOP and Web Push 410 Gone", async () => {
    const smsProvider: SmsProvider = {
      async sendSms() {
        return { ok: false, statusCode: 400, unsubscribed: true, error: "STOP" };
      },
    };
    const pushProvider: WebPushProvider = {
      async sendPush() {
        return { ok: false, statusCode: 410, error: "Gone" };
      },
    };

    const dispatcher = new NotificationDispatcher(store);
    dispatcher.registerNotifier(new SmsNotifier(smsProvider));
    dispatcher.registerNotifier(new WebPushNotifier(pushProvider));

    const { code } = issuePhoneVerificationCode(ADDR, "+15559990000");
    verifyPhoneCode(ADDR, "+15559990000", code);

    const smsSub = await store.addSubscription({
      address: ADDR,
      channel: "sms",
      config: { sms: { phoneNumber: "+15559990000" } },
      eventTypes: ["claim"],
      destinationVerified: true,
    });

    const pushSub = await store.addSubscription({
      address: ADDR,
      channel: "web_push",
      config: {
        web_push: {
          endpoint: "https://push.example.com/sub/abc",
          keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        },
      },
      eventTypes: ["claim"],
      destinationVerified: true,
    });

    await dispatcher.dispatchStreamEvent(makeEvent("evt_stop", "claim"));

    const subs = await store.getSubscriptionsForAddress(ADDR);
    assert.equal(subs.find((s) => s.id === smsSub.id)?.status, "unsubscribed");
    assert.equal(subs.find((s) => s.id === pushSub.id)?.status, "unsubscribed");

    // Re-subscribing to a permanently disabled destination is rejected
    await assert.rejects(() =>
      store.addSubscription({
        address: ADDR,
        channel: "sms",
        config: { sms: { phoneNumber: "+15559990000" } },
        eventTypes: ["claim"],
        destinationVerified: true,
      })
    );
  });

  it("defers notifications during quiet hours and coalesces hourly/daily digests", async () => {
    const sink = new MockSinkNotifier("web_push");
    const dispatcher = new NotificationDispatcher(store);
    dispatcher.registerNotifier(sink);

    // 2024-01-01T23:00:00Z -> UTC hour 23 (inside 22..07 quiet hours)
    const quietTs = 1704150000;
    assert.equal(
      isInQuietHours({ enabled: true, startHour: 22, endHour: 7, timezone: "UTC" }, quietTs),
      true
    );

    const sub = await store.addSubscription({
      address: ADDR,
      channel: "web_push",
      config: {
        web_push: {
          endpoint: "https://push.example.com/sub/digest",
          keys: { p256dh: VALID_P256DH, auth: VALID_AUTH },
        },
      },
      eventTypes: ["created", "topped_up"],
      digest: "hourly_digest",
      quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" },
      destinationVerified: true,
    });

    const r1 = await dispatcher.dispatchStreamEvent(makeEvent("e1", "created", quietTs));
    const r2 = await dispatcher.dispatchStreamEvent(makeEvent("e2", "topped_up", quietTs + 60));
    assert.equal(r1.deferredCount, 1);
    assert.equal(r2.deferredCount, 1);
    assert.equal(sink.delivered.length, 0);

    // Flush outside quiet hours (2024-01-02T10:00:00Z)
    const activeTs = 1704189600;
    const flushed = await dispatcher.flushDigestForSubscription(sub.id, ADDR, activeTs);
    assert.equal(flushed, true);
    assert.equal(sink.delivered.length, 1);
    assert.match(sink.delivered[0].event.payload.reason ?? "", /Digest of 2 stream events/);
  });
});

describe("SMS provider gating (fail-closed, no simulated send)", () => {
  it("unconfigured SmsNotifier reports failure, never simulated success", async () => {
    const notifier = new SmsNotifier(null);
    const result = await notifier.deliver({
      id: "notif_test",
      idempotencyKey: "evt_test:sub_test",
      subscriptionId: "sub_test",
      address: ADDR,
      channel: "sms",
      event: makeEvent("evt_test", "claim"),
      config: { sms: { phoneNumber: "+15551234567" } },
      attempt: 0,
      createdAt: 1_700_000_000,
    });
    assert.equal(result.success, false);
    assert.equal(result.fatal, true);
    assert.equal(result.statusMessage, SMS_NOT_CONFIGURED_MESSAGE);
  });

  it("smsProviderFromEnv requires URL, key and sender, and posts to the provider", async () => {
    assert.equal(smsProviderFromEnv({}), undefined);
    assert.equal(
      smsProviderFromEnv({ SMS_PROVIDER_API_URL: "https://sms.example.com/send" }),
      undefined
    );
    assert.equal(
      smsProviderFromEnv({
        SMS_PROVIDER_API_URL: "http://sms.example.com/send",
        SMS_PROVIDER_API_KEY: "test-key",
        SMS_SENDER_NUMBER: "+15550000000",
      }),
      undefined
    );

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = smsProviderFromEnv(
      {
        SMS_PROVIDER_API_URL: "https://sms.example.com/send",
        SMS_PROVIDER_API_KEY: "test-key",
        SMS_SENDER_NUMBER: "+15550000000",
      },
      (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return { ok: true, status: 202 } as Response;
      }) as typeof fetch
    );
    assert.ok(provider);
    const res = await provider.sendSms("+15551234567", "code 123456", "idem-1");
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://sms.example.com/send");
    const body = JSON.parse(String(calls[0].init?.body));
    assert.equal(body.to, "+15551234567");
    assert.equal(body.from, "+15550000000");
  });
});

describe("Twilio SMS provider (env-gated, mocked fetch)", () => {
  const SID = "AC" + "0123456789abcdef".repeat(2);
  const ENV = {
    TWILIO_ACCOUNT_SID: SID,
    TWILIO_AUTH_TOKEN: "test-auth-token",
    TWILIO_FROM_NUMBER: "+15550000000",
  };

  it("is unconfigured (fail-closed) without SID, token and sender", () => {
    assert.equal(twilioSmsProviderFromEnv({}), undefined);
    assert.equal(
      twilioSmsProviderFromEnv({ TWILIO_ACCOUNT_SID: SID }),
      undefined
    );
    assert.equal(
      twilioSmsProviderFromEnv({ ...ENV, TWILIO_FROM_NUMBER: "5550000000" }),
      undefined
    );
    assert.equal(
      twilioSmsProviderFromEnv({ ...ENV, TWILIO_ACCOUNT_SID: "not-a-sid" }),
      undefined
    );
    // smsProviderFromEnv also stays undefined -> route returns 503.
    assert.equal(smsProviderFromEnv({}), undefined);
  });

  it("posts form-encoded message to Twilio REST with Basic auth", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const provider = smsProviderFromEnv(
      ENV,
      (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return {
          ok: true,
          status: 201,
          json: async () => ({ sid: "SM123", status: "queued" }),
        } as Response;
      }) as typeof fetch
    );
    assert.ok(provider);
    const res = await provider.sendSms("+15551234567", "code 123456", "idem-1");
    assert.equal(res.ok, true);
    assert.equal(res.providerMessageId, "SM123");
    assert.equal(
      calls[0].url,
      `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`
    );
    const headers = calls[0].init?.headers as Record<string, string>;
    assert.equal(
      headers.Authorization,
      `Basic ${Buffer.from(`${SID}:test-auth-token`).toString("base64")}`
    );
    const form = new URLSearchParams(String(calls[0].init?.body));
    assert.equal(form.get("To"), "+15551234567");
    assert.equal(form.get("From"), "+15550000000");
    assert.equal(form.get("Body"), "code 123456");
  });

  it("never reports simulated success on Twilio rejection or STOP", async () => {
    const rejected = twilioSmsProviderFromEnv(
      ENV,
      (async () =>
        ({
          ok: false,
          status: 400,
          json: async () => ({ code: 21211, message: "Invalid To number" }),
        }) as Response) as typeof fetch
    );
    assert.ok(rejected);
    const res1 = await rejected.sendSms("+15551234567", "hi", "idem-2");
    assert.equal(res1.ok, false);
    assert.match(res1.error ?? "", /21211/);
    assert.equal(res1.unsubscribed, false);

    const stopped = twilioSmsProviderFromEnv(
      ENV,
      (async () =>
        ({
          ok: false,
          status: 400,
          json: async () => ({ code: 21610, message: "unsubscribed" }),
        }) as Response) as typeof fetch
    );
    assert.ok(stopped);
    const res2 = await stopped.sendSms("+15551234567", "hi", "idem-3");
    assert.equal(res2.ok, false);
    assert.equal(res2.unsubscribed, true);

    // 2xx without a Message SID is not success either.
    const noSid = twilioSmsProviderFromEnv(
      ENV,
      (async () =>
        ({
          ok: true,
          status: 201,
          json: async () => ({ status: "queued" }),
        }) as Response) as typeof fetch
    );
    assert.ok(noSid);
    assert.equal((await noSid.sendSms("+15551234567", "hi", "idem-4")).ok, false);
  });
});
