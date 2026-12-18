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
        digest: digest || "instant",
        destinationVerified,
        quietHours,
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
