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
  "claimAll.buttonRunningChunk": { chunk: number; total: number };
  "claimAll.preflightSummary": { streams: number; transactions: number };
  "claimAll.preflightEstimate": { amounts: string };
  "claimAll.chunkLabel": { index: number; total: number };
  "claimAll.totals": { settled: number; skipped: number };
  "claimAll.completedSummary": { amounts: string; settled: number };
  "claimAll.completedNone": { skipped: number };
  "claimAll.remaining": { offset: number };
  "claimAll.retryableSubset": { items: string };
  "claimAll.streamLine": { id: StreamId; reason: string };
  "claimAll.resume": { index: number };
  "claimAll.pausedNotice": { index: number };
  "claimAll.failed.rejected": { index: number };
  "claimAll.failed.rpc": { message: string };
  "claimAll.failed.contract": { message: string };
  "claimAll.failed.interrupted": { index: number };
  "claimAll.failed.unknown": { message: string };
  "claimAll.failed.accountChanged": { address: string; index: number };
  "claimAll.failed.disconnected": { index: number };
  "claimAll.halted.accountChanged": { address: string };
  "claimAll.reason.unknown": { code: number };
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
  "claimAll.buttonRunningChunk": { chunk: 2, total: 3 },
  "claimAll.preflightSummary": { streams: 55, transactions: 3 },
  "claimAll.preflightEstimate": { amounts: "1,5 XLM" },
  "claimAll.chunkLabel": { index: 2, total: 3 },
  "claimAll.totals": { settled: 2, skipped: 1 },
  "claimAll.completedSummary": { amounts: "1,5 XLM", settled: 2 },
  "claimAll.completedNone": { skipped: 2 },
  "claimAll.remaining": { offset: 50 },
  "claimAll.retryableSubset": { items: "#7, #8" },
  "claimAll.streamLine": { id: 42, reason: "Nothing to withdraw" },
  "claimAll.resume": { index: 2 },
  "claimAll.pausedNotice": { index: 2 },
  "claimAll.failed.rejected": { index: 2 },
  "claimAll.failed.rpc": { message: "Timed out" },
  "claimAll.failed.contract": { message: "ContractFrozen" },
  "claimAll.failed.interrupted": { index: 2 },
  "claimAll.failed.unknown": { message: "Unexpected" },
  "claimAll.failed.accountChanged": { address: "GABC1234", index: 2 },
  "claimAll.failed.disconnected": { index: 2 },
  "claimAll.halted.accountChanged": { address: "GABC1234" },
  "claimAll.reason.unknown": { code: 99 },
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
};

/** Every key, in catalog order. Used by the snapshot suite and the CI check. */
export const MESSAGE_KEYS = Object.keys(en) as MessageKey[];

/** The keys that interpolate, derived from the sample map above. */
export const PARAMETERIZED_KEYS = Object.keys(MESSAGE_SAMPLES) as (keyof MessageParams)[];
