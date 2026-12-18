/**
 * Payslip HTTP API (issue #783 wiring).
 *
 * `payslips.ts` is a pure generator: it never reads a store and never
 * authenticates anyone. This module is the missing API layer around it:
 *
 * - Authentication is a wallet signature, because the payslip access model
 *   (`authorizePayslipAccess`) is keyed on the employee/employer wallet and
 *   the indexer's scoped API keys carry only a tenant label, never a wallet.
 *   The caller signs a canonical request payload with Freighter
 *   `signMessage` (SEP-53: Ed25519 over
 *   `sha256("Stellar Signed Message:\n" + message)` — the same scheme
 *   `frontend/lib/payroll-approvals.ts` verifies). The payload binds the
 *   network, role, both party addresses, roster id, period, format, a
 *   single-use nonce and a short expiry, so a captured signature cannot be
 *   replayed for another payslip, another format, or after it expires.
 *   When API-key enforcement is on, the route additionally requires a
 *   `streams:read` key (see `apikeys/middleware.ts`); the key is a transport
 *   gate only and never substitutes for the wallet signature. With
 *   enforcement off the signature is still required — this route fails
 *   closed unlike the public read surfaces.
 * - History supply folds the event journal (`store.getStreamHistory`) for
 *   every stream from the employer to the employee into the
 *   `PayslipStreamInput` shape: creation, top-ups, rate-change segments,
 *   pause intervals, withdrawals, cancellation settlement and journalled
 *   `fee_charged` events. Anything the fold cannot model exactly — a party
 *   transfer, a split/merge, an advance, a dispute, a rate change while
 *   paused, inconsistent totals — refuses the whole payslip with
 *   `422 history_unsupported` instead of emitting a document that might be
 *   wrong. The same applies when the indexer cannot certify complete event
 *   history (`analytics.snapshot().history_ready`) or the period has not
 *   finished yet: no partial payslips.
 * - The response is the rendered file (JSON envelope, CSV or printable
 *   HTML from `payslips.ts`) as an attachment with `Cache-Control:
 *   no-store`. There are no public or shareable URLs: every download is a
 *   fresh signed POST.
 *
 * Known limits, stated plainly: the roster id is a caller-supplied label
 * bound into the signature and the content hash — the indexer holds no
 * payroll roster to verify it against. `fee_charged` is journalled only
 * from the deployment that subscribes to it (see `run()` in `index.ts`), so
 * fees on streams created before that subscription are absent, not zero by
 * proof. A contract (`C…`) wallet cannot produce an Ed25519 signature, so
 * a contract-wallet employee's payslip can only be fetched by the employer
 * signing as employer. The nonce store is per-process memory; a
 * multi-instance deployment would need a shared store to make single-use
 * hold across instances (the short expiry still bounds replay).
 */
import { createHash } from "node:crypto";
import type express from "express";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

import type { StreamStore } from "./store.js";
import {
  PayslipError,
  authorizePayslipAccess,
  canonicalPayslipJson,
  generatePayslip,
  renderPayslipCsv,
  renderPayslipHtml,
  renderPayslipJson,
  type PayslipClaim,
  type PayslipPauseInterval,
  type PayslipRateSegment,
  type PayslipStreamInput,
} from "./payslips.js";

export const PAYSLIP_REQUEST_DOMAIN = "StreamPayPayslip:v1";
export const PAYSLIP_REQUEST_ACTION = "STREAM_PAYSLIP_REQUEST";
/** SEP-53 prefix Freighter prepends before hashing a `signMessage` payload. */
export const SEP53_MESSAGE_PREFIX = "Stellar Signed Message:\n";
/** A signed request is valid for at most this long after it is issued. */
export const PAYSLIP_REQUEST_MAX_TTL_SECONDS = 600;
/** Periods longer than this are refused rather than folded unboundedly. */
export const PAYSLIP_MAX_PERIOD_SECONDS = 2 * 366 * 24 * 60 * 60;
export const PAYSLIP_MAX_STREAMS = 500;

export type PayslipFormat = "json" | "csv" | "html";
export type PayslipRole = "employee" | "employer";

/** The exact fields the wallet signs. Mirrored by `frontend/lib/payslip-client.ts`. */
export interface PayslipRequestPayload {
  action: typeof PAYSLIP_REQUEST_ACTION;
  version: "1";
  domain: typeof PAYSLIP_REQUEST_DOMAIN;
  /** Network passphrase the request is for; cross-network signatures never count. */
  network: string;
  role: PayslipRole;
  /** Wallet that signed; must be the employee (role employee) or sender (role employer). */
  requester: string;
  employee_wallet: string;
  employer_sender: string;
  roster_id: string;
  payroll_run_id: string | null;
  period_start: number;
  period_end: number;
  format: PayslipFormat;
  nonce: string;
  /** Unix seconds; the signature is dead at and after this time. */
  expires_at: number;
}

export interface PayslipApiConfig {
  /** Passphrase signatures must name. Without it the route answers 503. */
  networkPassphrase: string;
  /** Injectable clock (epoch ms) for expiry tests. */
  now?: () => number;
}

/** Canonical message bytes the wallet signs (sorted keys, no whitespace). */
export function buildPayslipRequestMessage(payload: PayslipRequestPayload): string {
  return canonicalPayslipJson(payload);
}

class PayslipApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PayslipApiError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new PayslipApiError(status, code, message);
}

// ------------------------------------------------------------ validation --

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textField(body: Record<string, unknown>, field: string, max = 256): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    fail(400, "invalid_request", `${field} must be a non-empty string of at most ${max} characters`);
  }
  return value as string;
}

function intField(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(400, "invalid_request", `${field} must be a non-negative integer`);
  }
  return value as number;
}

function partyAddress(body: Record<string, unknown>, field: string): string {
  const value = textField(body, field, 56);
  if (!StrKey.isValidEd25519PublicKey(value) && !StrKey.isValidContract(value)) {
    fail(400, "invalid_request", `${field} must be a Stellar account or contract address`);
  }
  return value;
}

function parseRequest(body: unknown): { payload: PayslipRequestPayload; signature: string } {
  if (!isRecord(body)) fail(400, "invalid_request", "request body must be a JSON object");
  const role = body.role;
  if (role !== "employee" && role !== "employer") {
    fail(400, "invalid_request", 'role must be "employee" or "employer"');
  }
  const format = body.format;
  if (format !== "json" && format !== "csv" && format !== "html") {
    fail(400, "invalid_request", 'format must be "json", "csv" or "html"');
  }
  const payrollRunId = body.payroll_run_id ?? null;
  if (payrollRunId !== null && (typeof payrollRunId !== "string" || payrollRunId.trim() === "" || payrollRunId.length > 128)) {
    fail(400, "invalid_request", "payroll_run_id must be null or a non-empty string of at most 128 characters");
  }
  const nonce = textField(body, "nonce", 128);
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
    fail(400, "invalid_request", "nonce must be 16-128 characters of [A-Za-z0-9_-]");
  }
  const payload: PayslipRequestPayload = {
    action: PAYSLIP_REQUEST_ACTION,
    version: "1",
    domain: PAYSLIP_REQUEST_DOMAIN,
    network: textField(body, "network", 128),
    role: role as PayslipRole,
    requester: partyAddress(body, "requester"),
    employee_wallet: partyAddress(body, "employee_wallet"),
    employer_sender: partyAddress(body, "employer_sender"),
    roster_id: textField(body, "roster_id", 128),
    payroll_run_id: payrollRunId as string | null,
    period_start: intField(body, "period_start"),
    period_end: intField(body, "period_end"),
    format: format as PayslipFormat,
    nonce,
    expires_at: intField(body, "expires_at"),
  };
  const signature = textField(body, "signature", 256);
  return { payload, signature };
}

// --------------------------------------------------------- history supply --

type HistoryRow = ReturnType<StreamStore["getStreamHistory"]>[number];

/** Events that change nothing a payslip prices; journalled but ignorable. */
const IGNORABLE_EVENTS: ReadonlySet<string> = new Set([
  "stream_refund_target_changed", // where the sender refund lands, not employee accrual
  "template_instantiated",
  "rate_change_proposed", // only acceptance moves the schedule
  "stream_policy_set",
]);

function payloadRecord(row: HistoryRow): Record<string, unknown> {
  return isRecord(row.payload) ? row.payload : {};
}

/** Journal payload numbers arrive as strings (bigints are stringified). */
function amount(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function second(value: unknown): number | null {
  const parsed = amount(value);
  if (parsed === null || parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(parsed);
}

function ledgerSecond(row: HistoryRow): number {
  const parsed = Date.parse(row.ledger_closed_at);
  if (Number.isNaN(parsed)) {
    fail(422, "history_unsupported", `stream ${row.stream_id} event ${row.id} has no usable ledger timestamp`);
  }
  return Math.floor(parsed / 1000);
}

interface StreamFold {
  input: PayslipStreamInput;
  /** Wall-clock end after pause shifts; the schedule itself stays in stream time. */
  endWall: number;
  cancelledAt: number | null;
}

function unsupported(streamId: string, detail: string): never {
  return fail(422, "history_unsupported", `stream ${streamId}: ${detail}; refusing to emit a payslip that might be wrong`);
}

/**
 * Fold one stream's journal into payslip input. Segment times are stream
 * time (the unshifted schedule); pause intervals are wall clock — exactly
 * the coordinate split `payslips.ts` accrual expects.
 */
function foldStreamHistory(
  streamId: string,
  rows: readonly HistoryRow[],
  employeeWallet: string,
  employerSender: string,
): StreamFold {
  let created: {
    asset: string;
    deposit: bigint;
    startTime: number;
    endTime: number;
  } | null = null;
  let deposit = 0n;
  let segments: PayslipRateSegment[] | null = null;
  const pauses: PayslipPauseInterval[] = [];
  let openPause: number | null = null;
  let endWall = 0;
  let cancelledAt: number | null = null;
  const claims: PayslipClaim[] = [];
  const fees: Array<{ timestamp: number; amount: bigint }> = [];
  let withdrawnCumulative = 0n;

  const pausedBefore = (wall: number): number =>
    pauses.reduce((total, pause) => {
      const end = pause.resumedAt ?? wall;
      return total + Math.max(0, Math.min(wall, end) - pause.pausedAt);
    }, 0) + (openPause !== null && wall > openPause ? wall - openPause : 0);

  for (const row of rows) {
    const data = payloadRecord(row);
    if (IGNORABLE_EVENTS.has(row.event_type)) continue;
    if (cancelledAt !== null) {
      unsupported(streamId, `event ${row.event_type} is journalled after cancellation`);
    }
    switch (row.event_type) {
      case "stream_created": {
        if (created) unsupported(streamId, "duplicate stream_created event");
        const sender = data.sender;
        const recipient = data.recipient;
        const asset = data.token;
        const createdDeposit = amount(data.deposit);
        const startTime = second(data.start_time);
        const endTime = second(data.end_time);
        if (
          typeof sender !== "string" || typeof recipient !== "string" ||
          typeof asset !== "string" || asset === "" ||
          createdDeposit === null || createdDeposit < 0n ||
          startTime === null || endTime === null || endTime <= startTime
        ) {
          unsupported(streamId, "stream_created event is incomplete");
        }
        if (sender !== employerSender || recipient !== employeeWallet) {
          unsupported(streamId, "journal parties do not match the requested employer/employee");
        }
        created = { asset: asset as string, deposit: createdDeposit, startTime, endTime };
        deposit = createdDeposit;
        endWall = endTime;
        break;
      }
      case "fee_charged": {
        if (!created) unsupported(streamId, "fee_charged before stream_created");
        const feeAmount = amount(data.amount);
        if (feeAmount === null || feeAmount < 0n || data.token !== created.asset || data.payer !== employerSender) {
          unsupported(streamId, "fee_charged event does not match the stream asset/payer");
        }
        fees.push({ timestamp: ledgerSecond(row), amount: feeAmount });
        break;
      }
      case "stream_topped_up": {
        if (!created) unsupported(streamId, "stream_topped_up before stream_created");
        const topUp = amount(data.amount);
        const newDeposit = amount(data.new_deposit);
        if (topUp === null || topUp <= 0n) unsupported(streamId, "stream_topped_up amount is missing");
        if (newDeposit !== null && newDeposit !== deposit + topUp) {
          unsupported(streamId, "stream_topped_up new_deposit does not reconcile");
        }
        deposit += topUp;
        // Mirror the analytics fold: added funds grow the tail segment of a
        // renegotiated schedule; an unrenegotiated stream reprices its
        // single window via the larger deposit.
        if (segments && segments.length > 0) {
          const tail = segments[segments.length - 1]!;
          segments[segments.length - 1] = { ...tail, allocation: tail.allocation + topUp };
        }
        break;
      }
      case "withdrawn": {
        if (!created) unsupported(streamId, "withdrawn before stream_created");
        const claimAmount = amount(data.amount);
        const withdrawnTotal = amount(data.withdrawn_total);
        if (claimAmount === null || claimAmount < 0n || data.recipient !== employeeWallet) {
          unsupported(streamId, "withdrawn event does not match the employee wallet");
        }
        withdrawnCumulative += claimAmount;
        if (withdrawnTotal !== null && withdrawnTotal !== withdrawnCumulative) {
          unsupported(streamId, "withdrawn_total does not reconcile with withdrawal amounts");
        }
        claims.push({
          timestamp: ledgerSecond(row),
          amount: claimAmount,
          kind: "withdrawal",
          txHash: row.tx_hash ?? undefined,
          ledger: row.ledger,
        });
        break;
      }
      case "stream_paused": {
        if (!created) unsupported(streamId, "stream_paused before stream_created");
        const pausedAt = second(data.paused_at);
        if (pausedAt === null || openPause !== null) {
          unsupported(streamId, "stream_paused while already paused or without paused_at");
        }
        openPause = pausedAt;
        break;
      }
      case "stream_resumed": {
        if (!created || openPause === null) unsupported(streamId, "stream_resumed without an open pause");
        const newEnd = second(data.new_end_time);
        if (newEnd === null || newEnd <= endWall) {
          unsupported(streamId, "stream_resumed new_end_time does not extend the stream");
        }
        // The contract shifts the end by exactly the pause length, so the
        // resume second is recoverable exactly; the ledger timestamp is
        // only a sanity check against a journal that disagrees.
        const resumedAt = openPause + (newEnd - endWall);
        if (Math.abs(resumedAt - ledgerSecond(row)) > 300) {
          unsupported(streamId, "stream_resumed timing does not reconcile with its ledger");
        }
        pauses.push({ pausedAt: openPause, resumedAt });
        openPause = null;
        endWall = newEnd;
        break;
      }
      case "rate_change_accepted": {
        if (!created) unsupported(streamId, "rate_change_accepted before stream_created");
        if (openPause !== null) unsupported(streamId, "rate change accepted while paused is not modelled");
        const effectiveFrom = second(data.effective_from);
        const reserved = amount(data.reserved_at_new_rate);
        const newDeposit = amount(data.deposit);
        if (effectiveFrom === null || reserved === null || reserved < 0n || newDeposit === null || newDeposit < 0n) {
          unsupported(streamId, "rate_change_accepted event is incomplete");
        }
        const effectiveStream = effectiveFrom - pausedBefore(effectiveFrom);
        if (effectiveStream <= created.startTime || effectiveStream >= created.endTime) {
          unsupported(streamId, "rate change effective time is outside the stream window");
        }
        const current: PayslipRateSegment[] = segments ?? [{
          startTime: created.startTime,
          endTime: created.endTime,
          allocation: deposit,
          basisSeconds: created.endTime - created.startTime,
        }];
        const kept = current
          .map((segment) => ({ ...segment, endTime: Math.min(segment.endTime, effectiveStream) }))
          .filter((segment) => segment.endTime > segment.startTime);
        kept.push({
          startTime: effectiveStream,
          endTime: created.endTime,
          allocation: reserved,
          basisSeconds: created.endTime - effectiveStream,
        });
        segments = kept;
        deposit = newDeposit;
        break;
      }
      case "stream_cancelled": {
        if (!created) unsupported(streamId, "stream_cancelled before stream_created");
        const recipientAmount = amount(data.recipient_amount);
        if (recipientAmount === null || recipientAmount < 0n) {
          unsupported(streamId, "stream_cancelled recipient_amount is missing");
        }
        cancelledAt = ledgerSecond(row);
        claims.push({
          timestamp: cancelledAt,
          amount: recipientAmount,
          kind: "cancellation_settlement",
          txHash: row.tx_hash ?? undefined,
          ledger: row.ledger,
        });
        break;
      }
      default:
        unsupported(streamId, `event ${row.event_type} is not modelled by payslip history supply`);
    }
  }

  if (!created) unsupported(streamId, "no stream_created event in the journal");
  if (openPause !== null) pauses.push({ pausedAt: openPause, resumedAt: null });

  return {
    endWall,
    cancelledAt,
    input: {
      streamId,
      asset: created.asset,
      sender: employerSender,
      recipient: employeeWallet,
      deposit,
      startTime: created.startTime,
      endTime: created.endTime,
      status: cancelledAt !== null ? "cancelled" : openPause !== null ? "paused" : "active",
      ...(segments ? { segments } : {}),
      pauseIntervals: pauses,
      ...(cancelledAt !== null ? { cancelledAt } : {}),
      claims,
      fees,
    },
  };
}

function overlapsPeriod(fold: StreamFold, periodStart: number, periodEnd: number): boolean {
  const { input } = fold;
  const windowEnd = fold.cancelledAt ?? fold.endWall;
  if (input.startTime < periodEnd && windowEnd > periodStart) return true;
  const inPeriod = (timestamp: number) => timestamp >= periodStart && timestamp < periodEnd;
  return (input.claims ?? []).some((claim) => inPeriod(claim.timestamp)) ||
    (input.fees ?? []).some((fee) => inPeriod(fee.timestamp));
}

// ----------------------------------------------------------------- route --

const CONTENT_TYPES: Record<PayslipFormat, string> = {
  json: "application/json;charset=utf-8",
  csv: "text/csv;charset=utf-8",
  html: "text/html;charset=utf-8",
};

function filenamePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "employee" : cleaned.slice(0, 64);
}

/**
 * Register `POST /api/payslips`. Always registered so an unconfigured
 * deployment answers an honest 503 instead of a misleading 404; the wallet
 * signature is required in every configuration.
 */
export function registerPayslipRoutes(
  app: express.Express,
  store: StreamStore,
  config: PayslipApiConfig | undefined,
): void {
  const now = config?.now ?? Date.now;
  /** Single-use nonces, kept only until the signature that carried them expires. */
  const spentNonces = new Map<string, number>();

  app.post("/api/payslips", (req, res) => {
    const sendError = (status: number, code: string, error: string) => {
      res.setHeader("Cache-Control", "no-store");
      return res.status(status).json({ code, error });
    };
    try {
      if (!config) {
        return sendError(503, "payslip_unavailable", "payslip generation is not configured on this indexer (no network passphrase bound)");
      }
      const { payload, signature } = parseRequest(req.body);
      const nowSeconds = Math.floor(now() / 1000);

      if (payload.network !== config.networkPassphrase) {
        return sendError(401, "unauthorized", "signed request is for a different network");
      }
      if (payload.expires_at <= nowSeconds || payload.expires_at > nowSeconds + PAYSLIP_REQUEST_MAX_TTL_SECONDS) {
        return sendError(401, "unauthorized", "signed request is expired or expires too far in the future");
      }
      if (!StrKey.isValidEd25519PublicKey(payload.requester)) {
        return sendError(401, "unauthorized", "requester must be an account (G…) wallet that can sign; contract wallets cannot");
      }
      const party = payload.role === "employee" ? payload.employee_wallet : payload.employer_sender;
      if (payload.requester !== party) {
        return sendError(403, "not_party", `a ${payload.role} payslip request must be signed by the ${payload.role === "employee" ? "employee wallet" : "employer sender"}`);
      }
      if (payload.period_end <= payload.period_start) {
        return sendError(400, "invalid_request", "period_end must be after period_start (half-open [start, end))");
      }
      if (payload.period_end - payload.period_start > PAYSLIP_MAX_PERIOD_SECONDS) {
        return sendError(400, "invalid_request", "period is longer than the supported maximum");
      }
      if (payload.period_end > nowSeconds) {
        return sendError(422, "period_not_complete", "the period has not finished yet; a payslip for it would be partial");
      }

      const signatureBytes = Buffer.from(signature, "base64");
      if (signatureBytes.length !== 64 || signatureBytes.toString("base64") !== signature) {
        return sendError(401, "unauthorized", "signature must be base64 for a 64-byte Ed25519 signature");
      }
      const digest = createHash("sha256")
        .update(SEP53_MESSAGE_PREFIX, "utf8")
        .update(buildPayslipRequestMessage(payload), "utf8")
        .digest();
      let verified = false;
      try {
        verified = Keypair.fromPublicKey(payload.requester).verify(digest, signatureBytes);
      } catch {
        verified = false;
      }
      if (!verified) {
        return sendError(401, "unauthorized", "wallet signature does not verify for this payslip request");
      }

      // Replay guard, checked only after the signature proves the nonce is
      // the signer's to spend — otherwise anyone could burn a victim's nonce.
      for (const [nonce, expiry] of spentNonces) {
        if (expiry <= nowSeconds) spentNonces.delete(nonce);
      }
      if (spentNonces.has(payload.nonce)) {
        return sendError(401, "unauthorized", "signed request nonce has already been used");
      }
      if (spentNonces.size >= 10_000) {
        return sendError(503, "payslip_unavailable", "too many outstanding payslip requests; retry shortly");
      }
      spentNonces.set(payload.nonce, payload.expires_at);

      if (!store.analytics.snapshot().history_ready) {
        return sendError(503, "history_unavailable", "the indexer cannot certify complete event history, so no payslip can be generated from it");
      }
      const lastLedgerRaw = store.getState("lastLedger");
      const dataAsOfLedger = lastLedgerRaw === undefined ? NaN : Number(lastLedgerRaw);
      if (!Number.isSafeInteger(dataAsOfLedger) || dataAsOfLedger < 0) {
        return sendError(503, "history_unavailable", "the indexer has not recorded an indexed-through ledger yet");
      }

      const matching = store
        .listStreamsByRecipient(payload.employee_wallet)
        .filter((stream) => stream.sender === payload.employer_sender);
      if (matching.length > PAYSLIP_MAX_STREAMS) {
        return sendError(422, "history_unsupported", `more than ${PAYSLIP_MAX_STREAMS} streams match this employer/employee pair`);
      }
      const folds = matching.map((stream) =>
        foldStreamHistory(stream.streamId, store.getStreamHistory(stream.streamId), payload.employee_wallet, payload.employer_sender),
      );
      const streams = folds
        .filter((fold) => overlapsPeriod(fold, payload.period_start, payload.period_end))
        .map((fold) => fold.input);
      if (streams.length === 0) {
        // Same answer whether the pair has no streams at all or none in the
        // period: existence of other pairs' streams is never revealed.
        return sendError(404, "payslip_not_found", "no indexed streams from this employer to this employee overlap the period");
      }

      const document = generatePayslip({
        employee: { rosterId: payload.roster_id, walletAddress: payload.employee_wallet },
        employer: { senderAddress: payload.employer_sender },
        payrollRunId: payload.payroll_run_id ?? undefined,
        period: { start: payload.period_start, end: payload.period_end },
        dataAsOfLedger,
        generatedAt: new Date(now()).toISOString(),
        streams,
      });
      const decision = authorizePayslipAccess(
        { walletAddress: payload.requester, role: payload.role },
        document,
      );
      if (!decision.allowed) {
        return sendError(404, "payslip_not_found", "no payslip is available to this requester");
      }

      const body = payload.format === "json"
        ? renderPayslipJson(document)
        : payload.format === "csv"
          ? renderPayslipCsv(document)
          : renderPayslipHtml(document);
      const filename = [
        "payslip",
        filenamePart(payload.roster_id),
        new Date(payload.period_start * 1000).toISOString().slice(0, 10),
        new Date(payload.period_end * 1000).toISOString().slice(0, 10),
        document.content_hash.slice(0, 8),
      ].join("_") + `.${payload.format}`;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", CONTENT_TYPES[payload.format]);
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("X-Payslip-Id", document.payslip_id);
      res.setHeader("X-Payslip-Content-Hash", document.content_hash);
      return res.status(200).send(body);
    } catch (error) {
      if (error instanceof PayslipApiError) {
        return sendError(error.status, error.code, error.message);
      }
      if (error instanceof PayslipError) {
        return sendError(422, "payslip_generation_failed", `${error.code}: ${error.message}`);
      }
      return sendError(500, "internal_error", "payslip generation failed");
    }
  });
}
