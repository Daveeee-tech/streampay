/**
 * Catalog registry and the compile-time contract between a message key and the
 * parameters its call sites must supply.
 */

import type { Locale } from "../locales.ts";
import { en, type MessageKey } from "./en.ts";
import { de } from "./de.ts";
import { es } from "./es.ts";

export { en, de, es };
export type { MessageKey };

/**
 * Every supported locale must provide a full catalog: `Record<MessageKey, string>`
 * means an untranslated or renamed key is a type error, not a runtime fallback.
 */
export const CATALOGS: Record<Locale, Record<MessageKey, string>> = { en, de, es };

/** A brand no object literal can satisfy, so parameterless keys need no argument. */
declare const noParameters: unique symbol;
export type NoParameters = { readonly [noParameters]: never };

/**
 * A stream id reaches the UI as a `bigint` from the contract read, a `number`
 * from the CLI fixtures, or a `string` from a URL segment; the message renders
 * `#{id}` and ICU stringifies all three identically.
 */
export type StreamId = string | number | bigint;

/**
 * Keys that interpolate values, and the shape each call site must pass.
 * A key absent here is required to be parameterless; the catalog gate in
 * lib/i18n/catalog.spec.ts fails the test run if a message contains a
 * `{placeholder}` that is missing from this map, so the two stay in step.
 */
export interface MessageParams {
  "chrome.networkLive": { network: string };
  "chrome.networkText": { network: string };
  "chrome.contractLabel": { shortId: string };
  "chrome.contractAria": { contractId: string };
  "chrome.walletOnNetwork": { network: string };
  "chrome.appSignsFor": { network: string };
  "toast.dismiss": { type: string };
  "home.connectedAs": { address: string };
  "home.discovered": { count: number };
  "home.streamLoaded": { id: StreamId };
  "home.created": { id: StreamId };
  "home.batchCreated": { count: number; ids: string };
  "home.noFundsClaimAll": { count: number };
  "home.claimAllSuccess": { amounts: string; count: number };
  "home.claimAllSkipped": { count: number };
  "home.claimAllMore": { offset: number };
  "home.lastLiveEvent": { time: string };
  "home.batchClaimSummary": { count: number; total: string; skipped: number };
  "claimAll.buttonRunning": { current: number; total: number };
  "claimAll.preflight.summary": { streams: number; transactions: number };
  "claimAll.preflight.confirmLabel": { count: number };
  "claimAll.progress.transactions": { confirmed: number; total: number };
  "claimAll.progress.settled": { count: number };
  "claimAll.progress.skipped": { count: number };
  "claimAll.chunk.label": { index: number; total: number };
  "claimAll.chunk.streams": { count: number };
  "claimAll.chunk.status": { status: string };
  "claimAll.chunk.outcome": { settled: number; skipped: number };
  "claimAll.chunk.failure": { kind: string };
  "claimAll.paused.body": { confirmed: number; total: number; next: number };
  "claimAll.paused.noProgress": { next: number };
  "claimAll.failures.line": { id: StreamId; reason: string };
  "claimAll.failures.retryableSummary": { count: number };
  "claimAll.reason.unknown": { code: number };
  "claimAll.completed.summary": { settled: number; confirmed: number; total: number };
  "claimAll.toast.paused": { next: number; total: number };
  "claimAll.toast.singleFailed": { reason: string };
  "home.withdrew": { amount: string; id: StreamId };
  "home.claimed": { amount: string; id: StreamId };
  "home.toppedUp": { amount: string; id: StreamId };
  "home.cancelled": { id: StreamId };
  "home.statusChanged": { id: StreamId; status: string };
  "home.streamEvent": { id: StreamId; event: string };
  "stream.sponsoredClaimed": { amount: string; txHash: string };
  "stream.amountExceedsAvailable": { amount: string };
  "address.accrualUpdated": { count: number };
  "txBuilder.simulated": { functionName: string };
  "txBuilder.executed": { functionName: string; hash: string };
  "passkey.registered": { key: string };
  "home.walletFailed": { reason: string };
  "pay.invoice.title": { id: StreamId };
  "pay.invoice.progress": { percent: string };
  "pay.invoice.total": { amount: string; unit: string };
  "pay.action.claim": { amount: string };
  "meta.pay.title": { status: string; amount: string; unit: string; brand: string };
  "meta.pay.description": { amount: string; unit: string };
  "form.amountGroupedOnly": { separator: string };
  "form.amountTooPrecise": { decimals: number };
  "form.amountAmbiguous": { input: string; group: string; decimal: string };
  "form.nativeContractNote": { contractId: string };
  "form.amountsNote": { decimals: number; code: string };
  "form.policyDepositLow": { min: string };
  "form.multisigSender": { threshold: number; signers: number };
  "form.multisigRecipient": { threshold: number; signers: number };
  "form.multisigCancel": { count: number };
  "form.policyDurationLow": { actual: number; min: number };
  "form.policyDurationHigh": { actual: number; max: number };
  "form.policyRateLow": { rate: string; min: string };
  "form.policyRateHigh": { rate: string; max: string };
  "form.durationTooLong": { max: number };
  "form.depositTooSmallForDuration": { min: string };
  "form.batchTooLarge": { max: number };
  "form.batchRowIssue": { row: number; detail: string };
  "notFound.stream.malformedBody": { id: string };
  "notFound.address.malformedBody": { address: string };
  "settings.theme.current": { theme: string };
  "timeline.ledgerTime": { time: string };
  "timeline.snapshotTime": { time: string };
  "timeline.stale": { ledger: number };
  "timeline.totals": { withdrawn: string; claimable: string; refundable: string };
  "timeline.snapshotTotals": { deposit: string; withdrawn: string };
  "timeline.segment": { amount: string; seconds: number };
  "timeline.page": { page: number; pages: number };
  "timeline.kind": { kind: string };
  "onboarding.progress": { done: number; total: number };
  "fx.introStream": { streamId: string; sendAsset: string };
  "fx.derived": { minReceived: string; tolerance: string; status: string };
  "fx.signingAllowed": { deviation: string; minReceived: string };
  "fx.signingBlocked": { reason: string };
  "fx.repreview": { amount: string };
  "offramp.intro": { streamId: string };
  "offramp.introWithAmount": { streamId: string; amount: string; asset: string };
  "offramp.refundAmount": { asset: string };
  "offramp.moneyIs": { headline: string; location: string };
  "offramp.refundedTotal": { total: string; asset: string; count: number; offrampId: string };
  "anchor.liveConfigured": { domain: string };
  "anchor.liveQuoteResult": { buyAmount: string; price: string; expiresAt: string };
  "anchor.liveSource": { time: string };
  "travel.status": { status: string };
  "templateAnalytics.freshness": { ledger: number; lagSeconds: number; events: number; status: string };
  "templateAnalytics.version": { id: number; version: number };
  "templateAnalytics.suppressed": { minCohort: number };
  "payrollReport.currencyAria": { token: string };
  "payrollReport.unitPriceAria": { token: string };
  "payrollReport.sourceAria": { token: string };
  "payrollReport.asOfAria": { token: string };
  "payrollReport.combined": { currency: string; source: string; date: string; funded: string; claimed: string; refunded: string };
  "payrollReport.missing": { missing: string };
  "analytics.payrollUnavailable": { error: string };
  "payrollBudgets.intro": { period: string };
  "payrollBudgets.alert": { department: string; pct: number; threshold: number };
  "governance.timelockSeconds": { seconds: string };
  "governance.activeCount": { count: number };
  "payrollPlanning.runwayEnds": { date: string };
  "governance.timelockExpiresIn": { time: string };
  "governance.remaining": { time: string };
  "payslip.done": { filename: string };
  "templateHistory.pageTitle": { id: number };
  "templateHistory.summary": { latest: string; count: number };
  "templateHistory.gaps": { versions: string };
  "templateHistory.version": { version: number };
  "templateHistory.createdAt": { time: string };
  "templateHistory.missingIntermediate": { version: number };
  "templateJson.metadataNote": { id: number; version: number };
}

export type ParamsOf<K extends MessageKey> = K extends keyof MessageParams
  ? MessageParams[K]
  : NoParameters;

/** `()` for a parameterless key, `(params)` for one that interpolates. */
export type MessageArgs<K extends MessageKey> = ParamsOf<K> extends NoParameters
  ? []
  : [params: ParamsOf<K>];

export function catalogFor(locale: Locale): Record<MessageKey, string> {
  return CATALOGS[locale];
}

/**
 * Sample values for every parameterized key. They are the fixtures for the
 * per-locale snapshot suite *and* the runtime list of keys that interpolate:
 * the mapped type makes it a compile error to add a key to `MessageParams`
 * without adding a sample here, so the two can never drift apart.
 */
export const MESSAGE_SAMPLES: { [K in keyof MessageParams]: MessageParams[K] } = {
  "chrome.networkLive": { network: "Testnet" },
  "chrome.networkText": { network: "Testnet" },
  "chrome.contractLabel": { shortId: "CAAP…AB4D" },
  "chrome.contractAria": { contractId: "CAAP5FRQ…AB4D" },
  "chrome.walletOnNetwork": { network: "Public Network (mainnet)" },
  "chrome.appSignsFor": { network: "Testnet" },
  "toast.dismiss": { type: "success" },
  "home.connectedAs": { address: "GABC1234" },
  "home.discovered": { count: 3 },
  "home.streamLoaded": { id: 42 },
  "home.created": { id: 42 },
  "home.batchCreated": { count: 2, ids: "#41, #42" },
  "home.noFundsClaimAll": { count: 2 },
  "home.claimAllSuccess": { amounts: "1,5 XLM", count: 2 },
  "home.claimAllSkipped": { count: 1 },
  "home.claimAllMore": { offset: 20 },
  "home.lastLiveEvent": { time: "12:00:00" },
  "home.batchClaimSummary": { count: 2, total: "1000", skipped: 1 },
  "claimAll.buttonRunning": { current: 2, total: 3 },
  "claimAll.preflight.summary": { streams: 25, transactions: 2 },
  "claimAll.preflight.confirmLabel": { count: 2 },
  "claimAll.progress.transactions": { confirmed: 1, total: 2 },
  "claimAll.progress.settled": { count: 18 },
  "claimAll.progress.skipped": { count: 2 },
  "claimAll.chunk.label": { index: 1, total: 2 },
  "claimAll.chunk.streams": { count: 20 },
  "claimAll.chunk.status": { status: "confirmed" },
  "claimAll.chunk.outcome": { settled: 18, skipped: 2 },
  "claimAll.chunk.failure": { kind: "signatureRejected" },
  "claimAll.paused.body": { confirmed: 1, total: 2, next: 2 },
  "claimAll.paused.noProgress": { next: 1 },
  "claimAll.failures.line": { id: 42, reason: "Nothing was claimable on this stream." },
  "claimAll.failures.retryableSummary": { count: 1 },
  "claimAll.reason.unknown": { code: 99 },
  "claimAll.completed.summary": { settled: 18, confirmed: 2, total: 2 },
  "claimAll.toast.paused": { next: 2, total: 3 },
  "claimAll.toast.singleFailed": { reason: "Signature was rejected in the wallet." },
  "home.withdrew": { amount: "1,5", id: 42 },
  "home.claimed": { amount: "1,5", id: 42 },
  "home.toppedUp": { amount: "1,5", id: 42 },
  "home.cancelled": { id: 42 },
  "home.statusChanged": { id: 42, status: "cancelled" },
  "home.streamEvent": { id: 42, event: "withdrawn" },
  "stream.sponsoredClaimed": { amount: "1,5", txHash: "abc123" },
  "stream.amountExceedsAvailable": { amount: "1,5 XLM" },
  "address.accrualUpdated": { count: 2 },
  "txBuilder.simulated": { functionName: "create_stream" },
  "txBuilder.executed": { functionName: "create_stream", hash: "abc123" },
  "passkey.registered": { key: "a1b2c3d4" },
  "home.walletFailed": { reason: "user rejected" },
  "pay.invoice.title": { id: 42 },
  "pay.invoice.progress": { percent: "35%" },
  "pay.invoice.total": { amount: "1.000", unit: "tokens" },
  "pay.action.claim": { amount: "0,0000001" },
  "meta.pay.title": { status: "Active Stream", amount: "1.000", unit: "Tokens", brand: "StreamPay" },
  "meta.pay.description": { amount: "1.000", unit: "Tokens" },
  "form.amountGroupedOnly": { separator: "." },
  "form.amountTooPrecise": { decimals: 7 },
  "form.amountAmbiguous": { input: "1,234.56", group: ".", decimal: "," },
  "form.nativeContractNote": { contractId: "CAAP…AB4D" },
  "form.amountsNote": { decimals: 7, code: "XLM" },
  "form.policyDepositLow": { min: "1000" },
  "form.multisigSender": { threshold: 2, signers: 3 },
  "form.multisigRecipient": { threshold: 2, signers: 3 },
  "form.multisigCancel": { count: 1 },
  "form.policyDurationLow": { actual: 60, min: 300 },
  "form.policyDurationHigh": { actual: 60, max: 300 },
  "form.policyRateLow": { rate: "1", min: "10" },
  "form.policyRateHigh": { rate: "100", max: "10" },
  "form.durationTooLong": { max: 3155760000 },
  "form.depositTooSmallForDuration": { min: "2,592" },
  "form.batchTooLarge": { max: 25 },
  "form.batchRowIssue": { row: 2, detail: "Enter a valid Stellar address." },
  "notFound.stream.malformedBody": { id: "abc" },
  "notFound.address.malformedBody": { address: "GABC" },
  "settings.theme.current": { theme: "Dark" },
  "timeline.ledgerTime": { time: "2026-01-01T00:00:00Z" },
  "timeline.snapshotTime": { time: "2026-01-01T00:00:00Z" },
  "timeline.stale": { ledger: 123456 },
  "timeline.totals": { withdrawn: "1,5", claimable: "0,5", refundable: "2,0" },
  "timeline.snapshotTotals": { deposit: "3,0", withdrawn: "1,5" },
  "timeline.segment": { amount: "0,5", seconds: 3600 },
  "timeline.page": { page: 1, pages: 3 },
  "timeline.kind": { kind: "withdrawn" },
  "onboarding.progress": { done: 3, total: 6 },
  "fx.introStream": { streamId: "42", sendAsset: "USDC" },
  "fx.derived": { minReceived: "900", tolerance: "50", status: "Confirmed" },
  "fx.signingAllowed": { deviation: "12", minReceived: "900" },
  "fx.signingBlocked": { reason: "deviation" },
  "fx.repreview": { amount: "1000" },
  "offramp.intro": { streamId: "42" },
  "offramp.introWithAmount": { streamId: "42", amount: "12.5", asset: "USDC" },
  "offramp.refundAmount": { asset: "USDC" },
  "offramp.moneyIs": { headline: "Refunded", location: "wallet" },
  "offramp.refundedTotal": { total: "12.5", asset: "USDC", count: 1, offrampId: "anchor-1" },
  "anchor.liveConfigured": { domain: "anchor.example.com" },
  "anchor.liveQuoteResult": { buyAmount: "15005", price: "1500", expiresAt: "2026-12-18T12:05:00Z" },
  "anchor.liveSource": { time: "2026-12-18T12:00:00Z" },
  "travel.status": { status: "Below operator threshold" },
  "templateAnalytics.freshness": { ledger: 123456, lagSeconds: 5, events: 2, status: "In SLO" },
  "templateAnalytics.version": { id: 3, version: 2 },
  "templateAnalytics.suppressed": { minCohort: 5 },
  "payrollReport.currencyAria": { token: "USDC" },
  "payrollReport.unitPriceAria": { token: "USDC" },
  "payrollReport.sourceAria": { token: "USDC" },
  "payrollReport.asOfAria": { token: "USDC" },
  "payrollReport.combined": { currency: "USD", source: "Manual", date: "2026-01-01", funded: "100", claimed: "40", refunded: "5" },
  "payrollReport.missing": { missing: "EURC" },
  "analytics.payrollUnavailable": { error: "indexer down" },
  "payrollBudgets.intro": { period: "2026-06" },
  "payrollBudgets.alert": { department: "eng", pct: 85, threshold: 80 },
  "governance.timelockSeconds": { seconds: "86400" },
  "governance.activeCount": { count: 3 },
  "payrollPlanning.runwayEnds": { date: "2026-01-01T00:00:00Z" },
  "governance.timelockExpiresIn": { time: "1h 2m" },
  "governance.remaining": { time: "1h 2m" },
  "payslip.done": { filename: "payslip_emp-1_2026-11-01_2026-12-01_ab12cd34.html" },
  "templateHistory.pageTitle": { id: 7 },
  "templateHistory.summary": { latest: "3", count: 2 },
  "templateHistory.gaps": { versions: "2" },
  "templateHistory.version": { version: 2 },
  "templateHistory.createdAt": { time: "2026-01-01T00:00:00Z" },
  "templateHistory.missingIntermediate": { version: 1 },
  "templateJson.metadataNote": { id: 7, version: 3 },
};

/** Every key, in catalog order. Used by the snapshot suite and the CI check. */
export const MESSAGE_KEYS = Object.keys(en) as MessageKey[];

/** The keys that interpolate, derived from the sample map above. */
export const PARAMETERIZED_KEYS = Object.keys(MESSAGE_SAMPLES) as (keyof MessageParams)[];
