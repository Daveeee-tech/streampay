# StreamPay Telemetry Privacy Line & Data Classification

This document formally establishes the **Privacy Line** for all OpenTelemetry (OTel) instrumentation across the StreamPay stack (browser client, Next.js server routes, Soroban RPC interactions, indexer ingestion, and push notifications).

---

## 1. Threat Model & Rationale

OpenTelemetry traces traverse multiple infrastructure layers, including browser network transports, reverse proxies, OpenTelemetry Collectors, Jaeger/Tempo distributed storage, Grafana dashboards, and long-term analytical sinks.

While Stellar on-chain transactions are publicly auditable, **distributed trace telemetry combines application-level metadata (timing, user-agent, IP, routing paths, failure diagnostics) with blockchain identifiers**. If full wallet addresses and sensitive identifiers were attached to traces:
1. **Deanonymization**: Correlation of client IP and browser session with full public keys would trivially de-anonymize pseudonymous blockchain participants.
2. **Credential Leakage**: Webhook URLs and notification endpoints often embed bearer tokens, basic auth credentials, or query parameters in URLs.
3. **Data Spill Liability**: PII (emails, Telegram IDs) and cryptographic secrets (private keys, signer seeds) stored in trace backends create compliance risks (GDPR, CCPA) and security vulnerabilities.

---

## 2. Identifier Taxonomy & The Privacy Line

Every span attribute, event attribute, and span link attribute must strictly adhere to the following classification:

| Identifier Type | Raw Example | Permitted in Traces? | Transformed Representation | Rationale |
|---|---|:---:|---|---|
| **Stellar Public Key (Sender/Recipient)** | `GDJ6...7XYZ` (56 chars) | **Prefix Only** | `GDJ61234...` (First 8 chars + `...`) | Allows operational debugging of account type/family without uniquely identifying the user across telemetry sinks. |
| **Contract ID** | `CA3B...9QWE` (56 chars) | **Yes** | `CA3B...9QWE` (Full ID) | Protocol contracts are public, immutable code addresses. |
| **Transaction Hash** | `4f8c2b7e...3a1` (64 hex) | **Yes** | `4f8c2b7e...3a1` (Full Hash) | Public on-chain ledger reference; required for async seam SpanLink correlation. |
| **Stream ID** | `42` (u64 integer) | **Yes** | `42` (string or int) | Non-sensitive public identifier of the stream. |
| **Stellar Secret Key / Seed** | `SB...` / `SC...` | **NEVER (P0)** | `[REDACTED]` | Catastrophic credential compromise if leaked. |
| **Freighter / Wallet Signature** | Base64 signature bytes | **NEVER** | `[REDACTED]` | Cryptographic signatures belong on-chain only. |
| **Webhook Endpoint URL** | `https://api.acme.com/v1/hook?token=secret123` | **Masked** | `https://api.acme.com/***` | Strips all path credentials, tokens, and query parameters. |
| **Email Address** | `alice.smith@company.org` | **Masked** | `***@company.org` | Prevents email harvesting while allowing domain diagnosis. |
| **Telegram Chat ID** | `123456789` | **Masked** | `chat_***6789` (Last 4 digits only) | Prevents user tracking while verifying notification routing. |
| **Stream Deposit/Claim Amount** | `50000000` (5 XLM in stroops) | **NEVER** | `[OMITTED]` | Financial amounts and balances are omitted from traces to preserve transaction confidentiality. |
| **Error Messages / Stack Traces** | Revert message or RPC error | **Sanitized** | Filtered via `sanitizeError()` | Strips accidental keys, secrets, or bearer tokens. |

---

## 3. Enforcement in Code

Privacy rules are enforced **at the source** in the telemetry layer (`privacy.ts`) using automated sanitizers:

```typescript
// Truncates any Stellar address (G... or C...) to 8 characters + ellipsis
export function sanitizeAddress(address?: string | null): string {
  if (!address) return "unknown";
  const trimmed = address.trim();
  if (trimmed.length <= 8) return trimmed;
  return `${trimmed.slice(0, 8)}...`;
}

// Strips query parameters, tokens, and paths from webhook URLs
export function sanitizeWebhookUrl(rawUrl?: string | null): string {
  if (!rawUrl) return "unknown";
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}/***`;
  } catch {
    return "invalid_url";
  }
}
```

No raw Stellar address may ever be passed to `span.setAttribute()`. All instrumentation calls must pipe addresses through `sanitizeAddress()`.

---

## 4. Audit & Verification

The test harness (`test/telemetry/privacy.test.ts`) verifies:
1. Full 56-character addresses are never present in span attribute dumps.
2. Webhook credentials and query parameters are stripped.
3. Secret keys (`S...`) are detected and rejected.
4. Error stacks containing secret-like strings are sanitized before span status recording.

---

## 5. Offchain Data Retention, Redaction & Erasure

StreamPay provides operator-configurable retention windows and idempotent erasure/redaction jobs (`indexer/src/retention.ts`) for **offchain** data stores.

### Data-Class Inventory & Retention Table

| Data Class | Indexer DB Store | Frontend Storage | Logs / Exports | Default Retention | Minimum Retention | Action on Expiry |
|---|---|---|---|---:|---:|---|
| `telemetry` | `events.trace_id`, `events.span_id` | `localStorage:streampay:telemetryConsent`, `traceCorrelationRegistry` | OTLP span exports | 30 days | 1 day | **Redact** (`trace_id`/`span_id` set to `NULL`; core event projection preserved) |
| `webhook_logs` | `webhook_deliveries` (non-pending), `webhook_dead_letter`, `webhook_secret_rotations` | — | Webhook delivery logs | 90 days | 7 days | **Erase** expired rows |
| `notification_endpoints` | `webhook_endpoints` (disabled/inactive), `outbox_consumers` (disabled) | `localStorage:notificationPreferences` | Masked endpoint URLs | 180 days | 7 days | **Erase** inactive endpoints |
| `export_artifacts` | `export_artifacts` | `localStorage:streampay:*:streamIds` (user-clearable) | Audit/tax-lot manifests | 30 days | 1 day | **Erase** expired artifacts |

Configuration values below the documented minimum retention days are rejected by `validateRetentionConfig()`.

### Operator Workflow

- **Dry-run**: `POST /api/privacy/retention/run` with `{"dryRun": true}` (or `store.retention.run({ dryRun: true })`) reports exact per-class counts without mutating any records.
- **Execute**: `POST /api/privacy/retention/run` with `{"dryRun": false}` runs idempotently inside a SQLite transaction and records a counts-only entry in `retention_audit_log` (no erased payloads or PII are logged), attributed to the operator key (`trigger="manual"`, `actor="<tenant>/<key-id>"`). Retention config changes (`PUT`) are audited the same way (`action="config_update"`), and the destructive work and its audit entry commit in one transaction.
- **Scheduler**: the indexer entrypoint starts `RetentionScheduler` on boot — one sweep at startup, then every `RETENTION_INTERVAL_MS` (default 3600000, minimum 60000) — audited as `trigger="scheduler"`, `actor="system"`. Windows come from `RETENTION_TELEMETRY_DAYS` / `RETENTION_WEBHOOK_LOGS_DAYS` / `RETENTION_NOTIFICATION_ENDPOINTS_DAYS` / `RETENTION_EXPORT_ARTIFACTS_DAYS` (defaults 30/90/180/30); malformed values fail the boot. `RETENTION_RUN_ON_START=0` skips the startup sweep; `RETENTION_SCHEDULER_ENABLED=0` disables the automatic sweep entirely (manual operator runs only), which is logged as a warning.
- **Asset impact**: `GET /api/policy/asset-impact` aggregates live (active/paused, not fully withdrawn) stream counts per token from the `streams` projection for governance delisting preview. It is an `operator:admin` surface and fails closed (403) while API-key enforcement is off; clients must treat that as "unknown", never as zero impacted streams.
- **Operator Report**: `GET /api/privacy/retention` returns the data-class inventory, active config, pending dry-run counts, and recent audit entries.
- **Authorization**: Retention is an operator surface. With scoped API keys enabled (`INDEXER_API_KEYS_ENABLED=1`), every `/api/privacy/retention*` route requires an `operator:admin` key (401 without a key, 403 with a non-operator key). While enforcement is off, the destructive routes (`PUT /api/privacy/retention`, `POST /api/privacy/retention/run`) fail closed with 403 `retention_auth_not_configured` instead of running unauthenticated; enable API keys before using them over HTTP.
- **Active Streams**: Active stream projections (`streams`) and required event payloads are never deleted by retention jobs.

### What Cannot Be Erased (Onchain Immutability)

Stellar ledger history, Soroban contract state, stream parameters, and emitted contract events are **immutable public onchain records** and **cannot be erased or redacted**. Offchain retention controls and browser cache clearing apply exclusively to offchain indexer databases, logs, and local browser storage.

### Backup Handling Caveats

1. **SQLite WAL & Snapshots**: Erased or redacted rows may persist in SQLite write-ahead log (WAL) frames until a checkpoint (`PRAGMA wal_checkpoint(TRUNCATE)`) or in filesystem/cloud volume snapshots until those snapshots age out of the backup rotation window.
2. **Point-in-Time Recovery (PITR)**: Restoring an older database snapshot will reintroduce records that were erased after that snapshot was taken; operators should re-run `store.retention.run({ dryRun: false })` immediately after any PITR restore.
3. **External Trace & Log Sinks**: OTLP collectors (Jaeger/Tempo) and centralized log aggregators are governed by their own backend retention policies.

## 6. Off-Chain Travel-Rule Metadata & Analytics Cohort Suppression

- **Off-chain travel-rule packets** (`frontend/lib/travel-rule.ts`, see [TRAVEL_RULE.md](TRAVEL_RULE.md)): Originator/beneficiary metadata (names, postal addresses, national IDs, institution names/LEIs) is strictly off-chain and operator-managed. StreamPay stores none of it on-chain, in transaction memos/events, or in OpenTelemetry traces; packets correlate with streams solely via `stream_id` and `tx_hash`.
- **Template analytics cohort suppression** (`indexer/src/analytics/`, see [ANALYTICS.md](ANALYTICS.md)): Template adoption and outcome views aggregate by `(template_id, template_version, token)` only with no sender or recipient address dimensions. Cohorts below the small-cohort suppression threshold (`ANALYTICS_COHORT_MIN_SIZE`, default `5`) return an explicit `suppressed: true` marker rather than raw counts or zeroes that could leak small-group activity.

---

## Related documentation

- [DATA_PROCESSING_INVENTORY.md](./DATA_PROCESSING_INVENTORY.md) — per-category inventory mapping each data class to where it is processed, stored, retained, and redacted, grounded in source.
- [docs/PRIVACY_CLAIMS_ANALYSIS.md](./PRIVACY_CLAIMS_ANALYSIS.md) — privacy claims analysis.
