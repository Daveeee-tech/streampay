import { NextResponse } from "next/server";
import {
  createVerificationChallenge,
  verifySignatureChallenge,
  checkRateLimit,
  defaultSubscriptionStore,
  defaultDispatcher,
  issuePhoneVerificationCode,
  cancelPhoneVerificationCode,
  verifyPhoneCode,
  smsProviderFromEnv,
  SMS_NOT_CONFIGURED_MESSAGE,
  isPhoneVerified,
  isValidE164Phone,
  validateWebPushKeys,
  canonicalizeTimeZone,
  isValidDigestHour,
  type NotificationChannelType,
  type SubscriptionConfig,
  type StreamEventType,
  type NotificationDigestOption,
  type QuietHoursConfig,
  type StreamEvent,
} from "@/lib/notifications";

/**
 * Every mutating notification action requires the same signed-challenge
 * proof of address ownership as `subscribe`. A bare address or
 * subscription id is not authorization. Returns an error response, or
 * null when the caller is authenticated for `address`.
 */
function requireAddressAuth(body: {
  address?: string;
  challengeText?: string;
  signature?: string;
}): NextResponse | null {
  if (!body.address || !body.challengeText || !body.signature) {
    return NextResponse.json(
      {
        error:
          "Missing signature verification data. Request a challenge (action: \"challenge\"), sign it with your wallet, and include challengeText and signature.",
      },
      { status: 401 }
    );
  }
  const verification = verifySignatureChallenge(body.challengeText, body.signature, body.address);
  if (!verification.valid) {
    return NextResponse.json(
      { error: `Address verification failed: ${verification.reason}` },
      { status: 401 }
    );
  }
  return null;
}

const EMAIL_ONLY_SCHEDULE_ERROR =
  "timeZone and digestHourLocal apply to email digests only.";

const DIGEST_OPTIONS: readonly NotificationDigestOption[] = ["instant", "hourly_digest", "daily_digest"];

type DigestFieldsResult =
  | { ok: true; timeZone?: string | null; digestHourLocal?: number; digest?: NotificationDigestOption }
  | { ok: false; error: string };

/**
 * Validates the optional digest scheduling fields (#875). `timeZone` must be an
 * IANA zone name the runtime knows; `digestHourLocal` an integer 0-23. Absent
 * fields are left absent so existing clients keep the pre-#875 behaviour.
 */
function parseDigestFields(
  body: Record<string, unknown>,
  opts: { allowNullTimeZone: boolean }
): DigestFieldsResult {
  const out: { timeZone?: string | null; digestHourLocal?: number; digest?: NotificationDigestOption } = {};

  if (body.digest !== undefined) {
    if (typeof body.digest !== "string" || !DIGEST_OPTIONS.includes(body.digest as NotificationDigestOption)) {
      return { ok: false, error: `Invalid digest option. Expected one of: ${DIGEST_OPTIONS.join(", ")}.` };
    }
    out.digest = body.digest as NotificationDigestOption;
  }

  if (body.timeZone === null && opts.allowNullTimeZone) {
    out.timeZone = null;
  } else if (body.timeZone !== undefined) {
    const canonical = canonicalizeTimeZone(body.timeZone);
    if (!canonical) {
      return { ok: false, error: "Invalid timeZone: expected an IANA time zone name such as \"America/New_York\"." };
    }
    out.timeZone = canonical;
  }

  if (body.digestHourLocal !== undefined) {
    if (!isValidDigestHour(body.digestHourLocal)) {
      return { ok: false, error: "Invalid digestHourLocal: expected an integer from 0 to 23." };
    }
    out.digestHourLocal = body.digestHourLocal;
  }

  return { ok: true, ...out };
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const address = searchParams.get("address");

  if (!address) {
    return NextResponse.json({ error: "Missing address query parameter" }, { status: 400 });
  }

  const subscriptions = await defaultSubscriptionStore.getSubscriptionsForAddress(address);
  return NextResponse.json({ subscriptions });
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { action } = body;

    if (action === "challenge") {
      const { address } = body;
      if (!address) {
        return NextResponse.json({ error: "Missing address parameter" }, { status: 400 });
      }

      if (!checkRateLimit(address, 20, 900)) {
        return NextResponse.json(
          { error: "Too many verification requests. Please try again later." },
          { status: 429 }
        );
      }

      const challenge = createVerificationChallenge(address);
      return NextResponse.json({ challenge });
    }

    if (action === "subscribe") {
      const {
        address,
        challengeText,
        signature,
        channel,
        config,
        eventTypes,
        digest,
        quietHours,
      } = body as {
        address: string;
        challengeText: string;
        signature: string;
        channel: NotificationChannelType;
        config: SubscriptionConfig;
        eventTypes: StreamEventType[];
        digest?: NotificationDigestOption;
        quietHours?: QuietHoursConfig;
      };

      if (!address || !challengeText || !signature || !channel || !config) {
        return NextResponse.json(
          { error: "Missing required subscription parameters or signature verification data." },
          { status: 400 }
        );
      }

      const digestFields = parseDigestFields(body, { allowNullTimeZone: false });
      if (!digestFields.ok) {
        return NextResponse.json({ error: digestFields.error }, { status: 400 });
      }
      if (channel !== "email" && (digestFields.timeZone !== undefined || digestFields.digestHourLocal !== undefined)) {
        return NextResponse.json({ error: EMAIL_ONLY_SCHEDULE_ERROR }, { status: 400 });
      }

      // 1. Verify ed25519 signature & unexpired challenge
      const verification = verifySignatureChallenge(challengeText, signature, address);
      if (!verification.valid) {
        return NextResponse.json(
          { error: `Address verification failed: ${verification.reason}` },
          { status: 401 }
        );
      }

      // 2. Validate channel config
      if (channel === "webhook") {
        if (!config.webhook?.url || !config.webhook.url.startsWith("http")) {
          return NextResponse.json({ error: "Invalid webhook URL." }, { status: 400 });
        }
      } else if (channel === "email") {
        if (!config.email?.email || !config.email.email.includes("@")) {
          return NextResponse.json({ error: "Invalid destination email address." }, { status: 400 });
        }
      } else if (channel === "telegram") {
        if (!config.telegram?.chatId) {
          return NextResponse.json({ error: "Invalid Telegram chatId." }, { status: 400 });
        }
      } else if (channel === "sms") {
        if (!config.sms?.phoneNumber || !isValidE164Phone(config.sms.phoneNumber)) {
          return NextResponse.json(
            { error: "Invalid E.164 phone number (e.g. +15551234567)." },
            { status: 400 }
          );
        }
      } else if (channel === "web_push") {
        const pushCheck = config.web_push
          ? validateWebPushKeys(config.web_push)
          : { valid: false, reason: "Missing Web Push config." };
        if (!pushCheck.valid) {
          return NextResponse.json({ error: pushCheck.reason }, { status: 400 });
        }
      }

      const destinationVerified =
        channel === "sms"
          ? Boolean(config.sms?.phoneNumber && isPhoneVerified(address, config.sms.phoneNumber))
          : true;

      // 3. Register subscription
      const subscription = await defaultSubscriptionStore.addSubscription({
        address,
        channel,
        config,
        eventTypes: eventTypes || ["claim", "liveness", "cancel"],
        digest: digestFields.digest ?? (digest || "instant"),
        destinationVerified,
        quietHours,
        ...(typeof digestFields.timeZone === "string" ? { timeZone: digestFields.timeZone } : {}),
        ...(digestFields.digestHourLocal !== undefined
          ? { digestHourLocal: digestFields.digestHourLocal }
          : {}),
      });

      return NextResponse.json({ subscription });
    }

    if (action === "verify_phone_request") {
      const { address, phoneNumber } = body;
      if (!address || !phoneNumber) {
        return NextResponse.json({ error: "Missing address or phoneNumber" }, { status: 400 });
      }
      const authError = requireAddressAuth(body);
      if (authError) return authError;
      if (!isValidE164Phone(phoneNumber)) {
        return NextResponse.json(
          { error: "Invalid E.164 phone number (e.g. +15551234567)." },
          { status: 400 }
        );
      }
      if (!checkRateLimit(`sms_verify:${address}`, 5, 900)) {
        return NextResponse.json({ error: "Too many SMS verification requests." }, { status: 429 });
      }
      // Fail closed: no configured provider means no code is issued and
      // nothing claims a message was sent.
      const provider = smsProviderFromEnv();
      if (!provider) {
        return NextResponse.json({ error: SMS_NOT_CONFIGURED_MESSAGE }, { status: 503 });
      }
      const challenge = issuePhoneVerificationCode(address, phoneNumber);
      const sent = await provider.sendSms(
        challenge.phoneNumber,
        `Your StreamPay verification code is ${challenge.code}. It expires in 10 minutes.`,
        `phone_verify:${address}:${challenge.expiresAt}`
      );
      if (!sent.ok) {
        cancelPhoneVerificationCode(address, phoneNumber);
        return NextResponse.json(
          { error: sent.error || "SMS provider rejected the verification message. No code was sent." },
          { status: 502 }
        );
      }
      return NextResponse.json({
        sent: true,
        phoneNumber: challenge.phoneNumber,
        expiresAt: challenge.expiresAt,
      });
    }

    if (action === "verify_phone_confirm") {
      const { address, phoneNumber, code, subscriptionId } = body;
      if (!address || !phoneNumber || !code) {
        return NextResponse.json({ error: "Missing address, phoneNumber, or code" }, { status: 400 });
      }
      const authError = requireAddressAuth(body);
      if (authError) return authError;
      const res = verifyPhoneCode(address, phoneNumber, code);
      if (!res.verified) {
        return NextResponse.json({ error: res.reason || "Invalid code" }, { status: 400 });
      }
      if (subscriptionId) {
        await defaultSubscriptionStore.updatePreferences(subscriptionId, address, {
          destinationVerified: true,
        });
      }
      return NextResponse.json({ verified: true });
    }

    if (action === "update_preferences") {
      const { subscriptionId, address, eventTypes, digest, quietHours } = body;
      if (!subscriptionId || !address) {
        return NextResponse.json({ error: "Missing subscriptionId or address" }, { status: 400 });
      }
      const authError = requireAddressAuth(body);
      if (authError) return authError;
      const updated = await defaultSubscriptionStore.updatePreferences(subscriptionId, address, {
        eventTypes,
        digest,
        quietHours,
      });
      if (!updated) {
        return NextResponse.json({ error: "Subscription not found" }, { status: 404 });
      }
      return NextResponse.json({ subscription: updated });
    }

    if (action === "unsubscribe") {
      const { channel, destination, reason, address } = body;
      if (!channel || !destination || !address) {
        return NextResponse.json(
          { error: "Missing channel, destination or address" },
          { status: 400 }
        );
      }
      const authError = requireAddressAuth(body);
      if (authError) return authError;
      const disabledCount = await defaultSubscriptionStore.unsubscribeByDestination(
        channel,
        destination,
        reason || "User STOP/unsubscribe",
        address
      );
      return NextResponse.json({ unsubscribed: true, disabledCount });
    }

    if (action === "test_dispatch") {
      const { subscriptionId, address } = body;
      if (!subscriptionId || !address) {
        return NextResponse.json(
          { error: "Missing subscriptionId or address" },
          { status: 400 }
        );
      }
      const authError = requireAddressAuth(body);
      if (authError) return authError;
      const subs = await defaultSubscriptionStore.getSubscriptionsForAddress(address);
      const sub = subs.find((s) => s.id === subscriptionId);

      if (!sub) {
        return NextResponse.json({ error: "Subscription not found." }, { status: 404 });
      }

      const testEvent: StreamEvent = {
        id: `evt_test_${Date.now()}`,
        type: "claim",
        address,
        timestamp: Math.floor(Date.now() / 1000),
        payload: {
          streamId: "demo-test",
          sender: address,
          recipient: address,
          token: "CAS3...DEMO",
          deposit: "10000000",
          amount: "500000",
          reason: "Manual test event dispatch verification",
        },
      };

      const result = await defaultDispatcher.dispatchStreamEvent(testEvent, { isTest: true });
      return NextResponse.json({ result });
    }

    return NextResponse.json({ error: "Invalid action." }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal server error" },
      { status: 500 }
    );
  }
}

/**
 * Updates a subscription's digest schedule:
 * `{ id, address, challengeText, signature, digest?, timeZone?, digestHourLocal? }`.
 *
 * Authenticated like `subscribe`: the caller signs a fresh challenge (from
 * `action: "challenge"`) with the wallet for `address`, which proves they
 * control it, and the subscription must belong to that address. The challenge
 * nonce is single-use, so a captured request cannot be replayed.
 *
 * `timeZone: null` or `digest: "instant"` removes the schedule; anything still
 * buffered for it is delivered straight away (and retried by the digest
 * ticker if that delivery fails) rather than left stranded.
 */
export async function PATCH(req: Request) {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const { id, address, challengeText, signature } = body;
    if (typeof id !== "string" || typeof address !== "string" || !id || !address) {
      return NextResponse.json({ error: "Missing id or address parameter" }, { status: 400 });
    }

    if (typeof challengeText !== "string" || typeof signature !== "string" || !challengeText || !signature) {
      return NextResponse.json(
        { error: "Authentication required: sign a challenge for this address (challengeText, signature)." },
        { status: 401 }
      );
    }
    const verification = verifySignatureChallenge(challengeText, signature, address);
    if (!verification.valid) {
      return NextResponse.json(
        { error: `Address verification failed: ${verification.reason}` },
        { status: 401 }
      );
    }

    const owned = (await defaultSubscriptionStore.getSubscriptionsForAddress(address)).find(
      (s) => s.id === id
    );
    if (!owned) {
      return NextResponse.json({ error: "Subscription not found or unauthorized" }, { status: 404 });
    }

    const digestFields = parseDigestFields(body, { allowNullTimeZone: true });
    if (!digestFields.ok) {
      return NextResponse.json({ error: digestFields.error }, { status: 400 });
    }
    if (
      owned.channel !== "email" &&
      (typeof digestFields.timeZone === "string" || digestFields.digestHourLocal !== undefined)
    ) {
      return NextResponse.json({ error: EMAIL_ONLY_SCHEDULE_ERROR }, { status: 400 });
    }

    let subscription = await defaultSubscriptionStore.updateDigestSchedule(id, address, {
      ...(digestFields.digest !== undefined ? { digest: digestFields.digest } : {}),
      ...(digestFields.timeZone !== undefined ? { timeZone: digestFields.timeZone } : {}),
      ...(digestFields.digestHourLocal !== undefined
        ? { digestHourLocal: digestFields.digestHourLocal }
        : {}),
    });
    if (!subscription) {
      return NextResponse.json({ error: "Subscription not found or unauthorized" }, { status: 404 });
    }

    // Schedule removed: deliver anything still buffered now instead of stranding it.
    let pendingDigest: string | undefined;
    if (subscription.nextDigestAt === undefined) {
      pendingDigest = await defaultDispatcher.flushPendingDigest(id);
      subscription =
        (await defaultSubscriptionStore.getSubscriptionsForAddress(address)).find((s) => s.id === id) ??
        subscription;
    }

    return NextResponse.json({
      subscription,
      ...(pendingDigest && pendingDigest !== "empty" ? { pendingDigest } : {}),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal error" },
      { status: 500 }
    );
  }
}

export async function DELETE(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const address = searchParams.get("address");

    if (!id || !address) {
      return NextResponse.json(
        { error: "Missing id or address query parameter" },
        { status: 400 }
      );
    }
    const body = await req.json().catch(() => ({}));
    const authError = requireAddressAuth({ ...body, address });
    if (authError) return authError;

    const removed = await defaultSubscriptionStore.removeSubscription(id, address);
    if (!removed) {
      return NextResponse.json(
        { error: "Subscription not found or unauthorized" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Internal error" },
      { status: 500 }
    );
  }
}
