# SMS & Web Push Notifications (#809)

StreamPay's off-device notification layer extends `webhook`, `email`, and `telegram` with `sms` and `web_push` channels while respecting destination verification, quiet hours, digest coalescing, `STOP` / `410 Gone` permanent opt-out, and outbox idempotency.

## Provider Setup (Environment Variables Only)

Never commit provider credentials or VAPID private keys. Configure them via environment variables:

- **SMS via Twilio (`twilioSmsProviderFromEnv`, preferred)** — real
  Programmable Messaging REST integration (`POST
  https://api.twilio.com/2010-04-01/Accounts/<SID>/Messages.json`, Basic
  auth, form-encoded `To`/`From`/`Body`, via `fetch`, no SDK). Requires:
  - `TWILIO_ACCOUNT_SID` (`AC…`)
  - `TWILIO_AUTH_TOKEN`
  - `TWILIO_FROM_NUMBER` (E.164, e.g. `+15551234567`) **or**
    `TWILIO_MESSAGING_SERVICE_SID` (`MG…`)
  Success is reported only on a Twilio 2xx with a Message SID in a
  non-failed status; Twilio error `21610` (recipient replied STOP) maps
  to permanent unsubscribe. The Twilio Messages API has no
  idempotency-key support, so the dispatcher's delivered-key record is
  the duplicate-send guard.
- **SMS generic fallback (`SmsProvider`)** — used only when Twilio is not
  configured; all three are required:
  - `SMS_PROVIDER_API_URL` (HTTPS endpoint receiving
    `POST { to, from, body, idempotencyKey }` with a bearer key; return
    2xx only when the carrier accepted the message)
  - `SMS_PROVIDER_API_KEY`
  - `SMS_SENDER_NUMBER` (E.164 format, e.g. `+15551234567`)
- Without either provider SMS is **fail-closed**: verification requests
  return `503` with a clear error, no code is issued, and notification
  delivery reports failure instead of claiming a simulated send.
- **Web Push (`WebPushProvider`)**:
  - `WEB_PUSH_VAPID_PUBLIC_KEY`
  - `WEB_PUSH_VAPID_PRIVATE_KEY`
  - `WEB_PUSH_VAPID_SUBJECT` (`mailto:alerts@example.com`)

Tests use `MockSinkNotifier`, `SmsNotifier(mockProvider)`, and `WebPushNotifier(mockProvider)` with zero network calls.

## Destination Verification & Opt-Out

1. **SMS**: Phone numbers must be E.164 (`+...`) and verified via a 6-digit code challenge (`POST /api/notifications` with `action: "verify_phone_request"` then `"verify_phone_confirm"`). The code is sent through the configured provider and the request only succeeds when the provider accepts it. Unverified destinations receive no non-test notifications.
   Every mutating notification action (`verify_phone_request`, `verify_phone_confirm`, `update_preferences`, `unsubscribe`, `test_dispatch`, `DELETE`) requires a fresh signed challenge (`challengeText` + `signature`) proving address ownership, same as `subscribe`; a bare address or subscription id is not authorization, and `unsubscribe` only touches the authenticated owner's subscriptions.
2. **Web Push**: Endpoints must use HTTPS and supply valid `p256dh` (>= 65 bytes) and `auth` (>= 16 bytes) keys.
3. **Permanent Disable**: Carrier `STOP` / `unsubscribed` or Web Push HTTP `410 Gone` marks the subscription `unsubscribed` and adds the destination to `disabledDestinations` so replays and future re-subscriptions are blocked.

## Quiet Hours, Digests & Idempotency

- **Quiet Hours**: Configured per subscription (`enabled`, `startHour`, `endHour`, IANA `timezone`). Events arriving during quiet hours are deferred into the digest queue.
- **Digest Coalescing**: `instant`, `hourly_digest`, and `daily_digest` batch queued events into a single summary notification with a deterministic `idempotencyKey`.
- **Idempotency**: `NotificationDispatcher` records delivered `idempotencyKey`s (`${event.id}:${subscription.id}`) so outbox replays never send a duplicate SMS or push.

## Cost & Rate-Limit Notes

- SMS is billed per segment (~160 GSM-7 chars); keep `formatSmsBody` concise and prefer `hourly_digest` / `daily_digest` for high-frequency streams.
- Phone verification requests are rate-limited to 5 attempts per 15-minute window per address (`checkRateLimit`).
