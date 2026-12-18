# SMS & Web Push Notifications (#809)

StreamPay's off-device notification layer extends `webhook`, `email`, and `telegram` with `sms` and `web_push` channels while respecting destination verification, quiet hours, digest coalescing, `STOP` / `410 Gone` permanent opt-out, and outbox idempotency.

## Provider Setup (Environment Variables Only)

Never commit provider credentials or VAPID private keys. Configure them via environment variables:

- **SMS (`SmsProvider`)**:
  - `SMS_PROVIDER_API_KEY` / `SMS_PROVIDER_ACCOUNT_SID`
  - `SMS_SENDER_NUMBER` (E.164 format, e.g. `+15551234567`)
- **Web Push (`WebPushProvider`)**:
  - `WEB_PUSH_VAPID_PUBLIC_KEY`
  - `WEB_PUSH_VAPID_PRIVATE_KEY`
  - `WEB_PUSH_VAPID_SUBJECT` (`mailto:alerts@example.com`)

Tests use `MockSinkNotifier`, `SmsNotifier(mockProvider)`, and `WebPushNotifier(mockProvider)` with zero network calls.

## Destination Verification & Opt-Out

1. **SMS**: Phone numbers must be E.164 (`+...`) and verified via a 6-digit code challenge (`POST /api/notifications` with `action: "verify_phone_request"` then `"verify_phone_confirm"`). Unverified destinations receive no non-test notifications.
2. **Web Push**: Endpoints must use HTTPS and supply valid `p256dh` (>= 65 bytes) and `auth` (>= 16 bytes) keys.
3. **Permanent Disable**: Carrier `STOP` / `unsubscribed` or Web Push HTTP `410 Gone` marks the subscription `unsubscribed` and adds the destination to `disabledDestinations` so replays and future re-subscriptions are blocked.

## Quiet Hours, Digests & Idempotency

- **Quiet Hours**: Configured per subscription (`enabled`, `startHour`, `endHour`, IANA `timezone`). Events arriving during quiet hours are deferred into the digest queue.
- **Digest Coalescing**: `instant`, `hourly_digest`, and `daily_digest` batch queued events into a single summary notification with a deterministic `idempotencyKey`.
- **Idempotency**: `NotificationDispatcher` records delivered `idempotencyKey`s (`${event.id}:${subscription.id}`) so outbox replays never send a duplicate SMS or push.

## Cost & Rate-Limit Notes

- SMS is billed per segment (~160 GSM-7 chars); keep `formatSmsBody` concise and prefer `hourly_digest` / `daily_digest` for high-frequency streams.
- Phone verification requests are rate-limited to 5 attempts per 15-minute window per address (`checkRateLimit`).
