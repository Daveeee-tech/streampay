# Anchor integration runbook

Operator checklist for evaluating, smoke-testing, enabling, monitoring, and disabling a Stellar anchor. This procedure is anchor-agnostic and does not endorse a provider.

> Safety boundary: StreamPay handles the on-chain stream leg only. It does not custody fiat, collect/store KYC documents, or make KYC/AML decisions. Never request or attach KYC documents, SEP-10 challenge secrets, JWTs, API keys, or anchor credentials in tickets, chat, pull requests, or logs.

## 0. Implementation boundary

The repository contains an off-ramp recipe, but does not currently implement a central anchor registry, per-anchor feature flag, or dedicated anchor status/error-rate monitoring. Do not infer enablement from documentation. Production enablement is blocked until those controls exist and are reviewed. The recipe's hosts, assets, fees, and transaction IDs are illustrative, not a verified live-anchor directory.

## 1. Evaluate the anchor

Record provider identity/jurisdiction, operator, review date, environment, home domain, assets/corridors, support escalation path, and evidence references. Do not record credentials or customer data.

### 1.1 SEP-1 discovery

- [ ] Obtain the home domain from an independently verified provider source.
- [ ] Fetch https://<home-domain>/.well-known/stellar.toml over HTTPS. Reject HTTP downgrade, invalid TLS, unrelated redirects, or unexpected hosts.
- [ ] Parse the TOML and confirm TRANSFER_SERVER_SEP0024 points to the expected HTTPS origin.
- [ ] Validate the advertised signing key as a Stellar public key and verify ownership using the provider's documented process. A key pasted only in chat is not evidence.
- [ ] Record retrieval time and public document evidence. Re-check domain, endpoint, and key before enablement and after any domain change.

No-go if SEP-24 is absent, endpoint is not HTTPS, domain mismatches, signing key is invalid, or key ownership cannot be independently verified.

### 1.2 SEP-10 authentication

Using a dedicated test account, perform the provider-documented SEP-10 challenge flow. Verify challenge source, sequence, time bounds, network, web_auth_domain, signature, account, and token audience/domain. Confirm wrong account/domain, invalid signature, expired challenge, and replay are rejected. Keep secrets, JWTs, and signed XDR out of evidence and logs.

This SEP-24 workflow requires both SEP-24 and SEP-10. If either is missing or fails, mark NO-GO. Do not bypass authentication.

### 1.3 SEP-24 /info review

Use the exact TRANSFER_SERVER_SEP0024 origin from verified TOML, not a guessed hostname:

    GET <TRANSFER_SERVER_SEP0024>/info

For every intended withdrawal corridor, record asset code plus issuer/network, enabled status, fixed and percentage fees, min/max amounts, KYC/interactive requirements, supported countries/currencies, settlement expectations, rate limits, and provider escalation route. Do not identify an asset by code alone. Save a dated public-information snapshot; fees and limits are provider-controlled and can change.

## 2. Smoke test

- [ ] Use testnet where supported. Any mainnet test requires separate risk/compliance approval and a genuinely small value.
- [ ] Complete SEP-10 using a dedicated test account.
- [ ] Initiate SEP-24 interactive withdrawal using the anchor-hosted customer journey. StreamPay must not proxy or store KYC documents.
- [ ] Verify asset, amount, fees, limits, and destination before confirmation.
- [ ] Send only to the destination and memo returned for that transaction; verify the transaction on the correct Stellar network.
- [ ] Poll the documented transaction status endpoint at the provider's permitted interval.
- [ ] Test a negative path and record status plus support procedure.
- [ ] Run at least two independent successful end-to-end tests, preferably using separate test accounts, plus a negative-path test. One happy-path success is never sufficient.
- [ ] If status remains pending_anchor beyond the provider's documented SLA, mark NO-GO. Record transaction reference and timestamps only; escalate through secure provider support.

A testnet pass does not prove mainnet liquidity, regulatory coverage, uptime, or settlement guarantees.

## 3. Registry and enablement

There is no registry schema or per-anchor feature flag in the current repository. The fields below are a proposed review record, not an existing configuration format. Do not invent a production config or environment variable.

| Proposed field | Evidence |
|---|---|
| anchor_id | Stable unique internal identifier |
| home_domain | Independently verified HTTPS domain |
| sep24_endpoint | Exact endpoint from verified SEP-1 TOML |
| sep10_signing_key | Verified public key only |
| assets | Asset code, issuer, network, corridor |
| environment | Explicit testnet/mainnet scope |
| reviewed_at / reviewer | Dated independent review |
| status | Proposed / disabled / enabled / suspended |
| evidence_ref | Access-controlled reference to public evidence and test results |

Before any future registry/flag is used, validate its actual schema in code, require disabled-by-default behavior, fail closed for unknown anchors, scope enablement to reviewed asset/environment, and obtain independent operator/security/compliance approval. Never put secrets, JWTs, KYC data, or bank details in registry records.

## 4. Go / no-go

GO only when every gate is PASS with evidence: (1) HTTPS SEP-1 TOML, SEP-24 endpoint and signing key independently verified; (2) SEP-10 positive and negative cases pass; (3) intended asset/issuer is enabled and fees/limits/corridor accepted; (4) at least two independent successful end-to-end smoke tests plus a negative path; (5) both successful transactions reach documented terminal states within provider SLA; (6) monitoring owner and provider escalation path are documented; (7) registry/flag code is implemented, reviewed, and independently approved. Any failed, unknown, stale, or unverified gate is NO-GO. No conditional production enablement.

## 5. Enable and monitor

Only follow the code-defined procedure after registry/flag controls have been implemented and reviewed. This document intentionally does not invent a command, endpoint, or environment variable.

During canary, review daily: SEP-10 authentication failures, SEP-24 initiation/status-polling errors by anchor/asset/environment; count and age of pending_anchor transactions; reconciliation between initiated, on-chain transferred, completed, and failed transactions; and SEP-1 TOML plus SEP-24 /info changes. Re-fetch TOML and /info daily during canary and before expansion. Unexpected domain/key changes, disabled assets, fee/limit changes outside approved bounds, auth regressions, or growing overdue pending_anchor backlog trigger stop-and-review. Never log tokens, challenge XDR, credentials, KYC documents, or bank details.

## 6. Rollback / disablement

Disabling an anchor prevents new use; it cannot reverse a public Stellar payment or cancel an already submitted anchor transaction.

1. Stop new selections using the actual registry/flag control once implemented. If no control exists, the integration is not production-ready; coordinate an application release/traffic stop rather than inventing a flag.
2. Record disable time, reason, environment/assets, operator, and non-sensitive transaction references.
3. Keep status polling active for in-flight transactions. Do not delete pending records or assume disabling cancels them.
4. Continue polling at the provider's documented rate until terminal state. Escalate overdue pending_anchor transactions securely.
5. Reconcile on-chain transfers with anchor terminal statuses. Never retry blindly; establish whether the original transfer was received first.
6. Tell users new withdrawals through this anchor are temporarily unavailable, existing withdrawals remain under tracking, and settlement timing depends on the anchor. Do not promise reversal or a specific settlement time without evidence.
7. Re-enable only after root cause is understood, SEP-1 and /info are re-verified, smoke tests pass again, and independent approval is recorded.

## 7. Second-reader sign-off

Attach completed checklist, evidence references, test transaction references, decision, reviewer, and next review date. A second operator/maintainer must walk through the procedure against current code and provider documentation before first production enablement.

Related: [Anchor off-ramp recipe](./ANCHOR_OFFRAMP_RECIPE.md), [operations runbook](./RUNBOOK.md), [mainnet canary runbook](./CANARY_RUNBOOK.md).
