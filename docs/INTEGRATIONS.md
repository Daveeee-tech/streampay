# StreamPay Automation Integrations (Zapier, Make, n8n)

Version: `1.0.0` (Issue #813)

## Authentication & Security

- All automation triggers and actions authenticate using a **scoped, revocable StreamPay API key** passed via `x-api-key`.
- **Never paste Stellar secret seeds (`S...`) or custodial keys** into Zapier, Make, or n8n. Write-adjacent actions (`/api/integrations/draft-stream`) return a shareable draft intent URL (`/create?...`) so transaction signing always remains with the user's wallet.

## Triggers & Polling Fallback

Platforms supporting webhooks can subscribe to canonical events (`stream_created`, `stream_withdrawn`, `stream_cancelled`, `stream_paused`, `stream_ending_soon`). Platforms without webhook support use the polling endpoint:

- `GET /api/integrations/events/poll?cursor=<cursor>&limit=25&event_types=stream_created,stream_withdrawn`
- Every item uses the same canonical envelope as webhooks (`event_id`, `event_type`, `stream_id`, `timestamp`, `payload`) plus a stable `dedupe_key` (`<event_id>:<event_type>`) so outbox replays or polling overlaps never fire duplicate automations.
- **Cursor Expiry**: If a stored cursor is older than the retention window (7 days), the endpoint returns HTTP `410` with `{ "resync_required": true, "code": "cursor_expired", "resync_cursor": "..." }` instead of returning silent gaps.

## Actions

- `GET /api/integrations/streams/:id` — Idempotent read returning stream metadata and an `accrual` snapshot.
- `GET /api/integrations/streams?address=G...&limit=25&offset=0` — Bounded, paginated list of streams for an address.
- `POST /api/integrations/draft-stream` — Safe non-custodial action generating a shareable `/create` draft link (`custodial: false`).

## Privacy Warning

> **Privacy Notice:** By default, copy-paste recipes log only `event_id`, `stream_id`, `timestamp`, and `dedupe_key` — omitting full Stellar addresses and raw payroll amounts from third-party automation logs. If your workflow explicitly maps recipient addresses or amounts into spreadsheets or chat channels, restrict access to those destinations and enable log retention limits.

## Recipes Pack (`integrations/recipes.json`)

1. **Spreadsheet Payroll Log (`spreadsheet-payroll-log`)**: Polls `stream_withdrawn`, deduplicates on `dedupe_key`, appends a redacted row to Google Sheets / Airtable.
2. **Chat Stream Alert (`chat-stream-created-alert`)**: Triggers on `stream_created`, posts a concise stream-ID notification to Slack / Discord.
3. **Cancellation Support Ticket (`cancellation-support-ticket`)**: Triggers on `stream_cancelled`, opens a Linear / Jira issue referencing `stream_id` and `event_id`.
4. **Ending-Soon Renewal Reminder (`ending-soon-renewal-reminder`)**: Triggers on `stream_ending_soon`, calls `POST /api/integrations/draft-stream` to attach a non-custodial renewal draft link.
5. **Weekly Payroll Summary (`weekly-payroll-summary`)**: Runs weekly via `GET /api/integrations/streams` + `GET /api/integrations/streams/:id` accrual snapshots to build a digest.

## Versioning & Deprecation Policy

- Trigger and action payloads carry `schema_version` (currently `"1.0.0"`).
- Additive fields are backward-compatible within `1.x`. Breaking field renames or removals require a new major version (`2.0.0`) with at least 90 days of parallel support and deprecation notices in `CHANGELOG.md`.

