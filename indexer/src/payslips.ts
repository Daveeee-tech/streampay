/**
 * Period payslips from indexed stream history (issue #783).
 *
 * Off-chain only: this module turns already-indexed stream facts (the shapes
 * the history/analytics layers carry — stream id, sender, recipient, token,
 * deposit, start/end, rate segments, pause/cancel actuals, withdrawal
 * events) into a deterministic, printable payslip document. It never reads
 * a store and never touches the contract; callers supply the history slice
 * for one employee and one employer, plus the ledger the slice is as-of.
 *
 * Rules that define the document (see docs/PAYSLIPS.md for the full text):
 *
 * - Periods are half-open `[start, end)` in unix seconds. A claim whose
 *   ledger timestamp is exactly `start` is in the period; one exactly at
 *   `end` belongs to the next period and is excluded from claimed-in-period
 *   and from the outstanding-at-period-end snapshot (taken just before
 *   `end`).
 * - Accrual mirrors `frontend/lib/accrual.ts`: linear
 *   `floor(allocation * clamp(elapsed, 0, window) / basis)` per rate
 *   segment (a stream with no segments is the single
 *   `[startTime, endTime)` window funded with `deposit`), capped at the
 *   allocation. All amounts are bigint smallest units end to end and are
 *   serialized as decimal strings; never JS numbers.
 * - Actuals, not schedule: pause intervals freeze accrual (wall-clock time
 *   is mapped to stream time by subtracting paused duration, so a resume
 *   shifts the remaining schedule exactly as the contract's end-time shift
 *   does), and cancellation stops accrual at `cancelledAt`. A rate
 *   amendment is represented by the segment schedule: the stream line
 *   carries a per-segment breakdown of rate and accrued-in-period and is
 *   annotated, rather than silently blending rates.
 * - Totals are per asset and are NEVER summed across assets.
 * - The content hash is a domain-separated SHA-256 over the canonical JSON
 *   of the payslip content. `generatedAt` (wall clock) and any attestation
 *   linkage live OUTSIDE the hashed content, so regenerating from the same
 *   indexed data yields the identical hash and payslip id.
 * - Access: an employee may fetch only their own payslip (wallet identity
 *   passed in by the authenticated caller); an employer may fetch payslips
 *   for runs/periods where it is the sender. There are no public URLs in
 *   this model — {@link authorizePayslipAccess} and
 *   {@link filterPayslipsForRequester} are the gate every read must pass.
 */
import { createHash } from "node:crypto";

export const PAYSLIP_SCHEMA_VERSION = "streampay.payslip/v1";
export const PAYSLIP_ATTESTATION_SCHEMA_VERSION = "streampay.payslip-attestation/v1";
/** Domain separator for the content hash, in the style of proof.ts prefixes. */
export const PAYSLIP_HASH_PREFIX = "STREAMPAY_PAYSLIP_V1\0";

export type PayslipErrorCode =
  | "invalid_period"
  | "invalid_input"
  | "stream_party_mismatch"
  | "claim_exceeds_accrued"
  | "negative_outstanding"
  | "duplicate_employee";

export class PayslipError extends Error {
  constructor(
    readonly code: PayslipErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PayslipError";
  }
}

// ------------------------------------------------------------------ inputs --

export interface PayslipEmployeeRef {
  /** Roster reference (operator-chosen id from the payroll roster, #782). */
  rosterId: string;
  displayName?: string;
  /** Wallet the streams pay; the employee's authenticated identity. */
  walletAddress: string;
}

export interface PayslipEmployerRef {
  /** Stream sender address; also the tenant boundary unless tenantId is set. */
  senderAddress: string;
  displayName?: string;
}

export interface PayslipPeriod {
  /** Unix seconds, inclusive. */
  start: number;
  /** Unix seconds, exclusive. */
  end: number;
  label?: string;
}

/** One window of a renegotiated rate schedule (mirrors accrual.ts RateSegmentSnapshot). */
export interface PayslipRateSegment {
  startTime: number;
  endTime: number;
  allocation: bigint;
  basisSeconds: number;
}

/**
 * A wall-clock interval during which accrual was frozen. `resumedAt: null`
 * means still paused at the data-as-of ledger: accrual stays frozen.
 */
export interface PayslipPauseInterval {
  pausedAt: number;
  resumedAt: number | null;
}

export interface PayslipClaim {
  /** Ledger close time of the withdrawal/settlement, unix seconds. */
  timestamp: number;
  /** Gross amount paid to the employee, smallest units. */
  amount: bigint;
  /** Fee taken on this claim, same asset, smallest units, when present. */
  fee?: bigint;
  kind?: "withdrawal" | "cancellation_settlement";
  txHash?: string;
  ledger?: number;
}

/** Indexed history facts for one stream, as supplied by the caller. */
export interface PayslipStreamInput {
  streamId: string;
  /** Asset identifier (token contract address or symbol); totals key on it. */
  asset: string;
  sender: string;
  recipient: string;
  deposit: bigint;
  startTime: number;
  endTime: number;
  status?: string;
  /** Rate-amendment schedule; absent/empty = single deposit window. */
  segments?: readonly PayslipRateSegment[];
  pauseIntervals?: readonly PayslipPauseInterval[];
  /** Wall-clock second accrual stopped due to cancellation, when cancelled. */
  cancelledAt?: number;
  /** Every claim on the stream up to the data-as-of ledger (any period). */
  claims?: readonly PayslipClaim[];
  /** Standalone fees in the stream's asset (not attached to a claim). */
  fees?: readonly { timestamp: number; amount: bigint }[];
}

export interface PayslipInput {
  employee: PayslipEmployeeRef;
  employer: PayslipEmployerRef;
  /** Tenant boundary; defaults to the employer sender address. */
  tenantId?: string;
  payrollRunId?: string;
  period: PayslipPeriod;
  /** Ledger the supplied history is complete as of. Part of hashed content. */
  dataAsOfLedger: number;
  /**
   * Wall-clock generation timestamp (ISO 8601). Recorded on the document
   * envelope only — excluded from the content hash by construction.
   */
  generatedAt: string;
  streams: readonly PayslipStreamInput[];
}

// ----------------------------------------------------------------- content --

/** All amounts below are decimal strings of smallest units. */
export interface PayslipSegmentLine {
  start_time: number;
  end_time: number;
  allocation: string;
  basis_seconds: number;
  /** floor(allocation / basis_seconds), smallest units per second. */
  rate_per_second: string;
  /** Exact rate as a fraction, so flooring never hides the schedule. */
  rate_fraction: { numerator: string; denominator: string };
  accrued_in_period: string;
}

export interface PayslipLine {
  stream_id: string;
  asset: string;
  status: string | null;
  /** floor rate when the stream has one schedule window, else null (see segments). */
  rate_per_second: string | null;
  segments: PayslipSegmentLine[];
  accrued_in_period: string;
  /** Gross claims with timestamp in [period.start, period.end). */
  claimed_in_period: string;
  /** Portion of claimed_in_period paid as cancellation settlement. */
  settlement_in_period: string;
  fees_in_period: string;
  /** Accrued minus claimed, snapshot just before period.end. */
  outstanding_at_period_end: string;
  annotations: string[];
}

export interface PayslipAssetTotals {
  asset: string;
  stream_count: number;
  accrued_in_period: string;
  claimed_in_period: string;
  settlement_in_period: string;
  fees_in_period: string;
  outstanding_at_period_end: string;
}

/** The hashed content. No wall-clock fields, no hash, no attestation. */
export interface PayslipContent {
  schema_version: typeof PAYSLIP_SCHEMA_VERSION;
  tenant_id: string;
  payroll_run_id: string | null;
  employee: { roster_id: string; display_name: string | null; wallet_address: string };
  employer: { sender_address: string; display_name: string | null };
  period: { start: number; end: number; label: string | null; boundary: "[start,end)" };
  data_as_of_ledger: number;
  lines: PayslipLine[];
  /** One entry per asset, sorted by asset; never summed across assets. */
  totals_by_asset: PayslipAssetTotals[];
}

/**
 * Optional linkage to the metadata-attestation scheme (docs/ATTESTATION.md):
 * a detached Ed25519 signature by the employer over the exact bytes of
 * {@link buildPayslipAttestationPayload}, stored beside the document the
 * same way `attestation.json.sig` sits beside `attestation.json`. It lives
 * outside the hashed content because it signs the content hash.
 */
export interface PayslipAttestationLinkage {
  schema_version: typeof PAYSLIP_ATTESTATION_SCHEMA_VERSION;
  /** SHA-256 hex of the attestation payload bytes that were signed. */
  payload_sha256: string;
  signer_public_key?: string;
  /** Detached Ed25519 signature, base64, when the employer has signed. */
  signature?: string;
}

export interface PayslipDocument {
  /** Deterministic: derived from the content hash. */
  payslip_id: string;
  content_hash: string;
  /** Wall clock; outside the hashed content. */
  generated_at: string;
  content: PayslipContent;
  attestation?: PayslipAttestationLinkage;
}

// --------------------------------------------------------------- validation --

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new PayslipError("invalid_input", `${field} must be a non-empty string`);
  }
  return value;
}

function requireSecond(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PayslipError("invalid_input", `${field} must be a non-negative integer unix second`);
  }
  return value;
}

function requireAmount(value: unknown, field: string): bigint {
  if (typeof value !== "bigint" || value < 0n) {
    throw new PayslipError("invalid_input", `${field} must be a non-negative bigint smallest-units amount`);
  }
  return value;
}

// ----------------------------------------------------------------- accrual --

interface NormalizedSegment {
  startTime: number;
  endTime: number;
  allocation: bigint;
  basisSeconds: number;
}

function segmentsOf(stream: PayslipStreamInput): NormalizedSegment[] {
  const raw = stream.segments ?? [];
  if (raw.length === 0) {
    return [{
      startTime: stream.startTime,
      endTime: stream.endTime,
      allocation: stream.deposit,
      basisSeconds: stream.endTime - stream.startTime,
    }];
  }
  return raw
    .map((segment, i) => {
      requireSecond(segment.startTime, `segments[${i}].startTime`);
      requireSecond(segment.endTime, `segments[${i}].endTime`);
      requireAmount(segment.allocation, `segments[${i}].allocation`);
      if (!Number.isSafeInteger(segment.basisSeconds) || segment.basisSeconds <= 0) {
        throw new PayslipError("invalid_input", `segments[${i}].basisSeconds must be a positive integer`);
      }
      if (segment.endTime <= segment.startTime) {
        throw new PayslipError("invalid_input", `segments[${i}] endTime must be after startTime`);
      }
      return { ...segment };
    })
    .sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
}

function pausesOf(stream: PayslipStreamInput): PayslipPauseInterval[] {
  const pauses = [...(stream.pauseIntervals ?? [])].sort((a, b) => a.pausedAt - b.pausedAt);
  let previousEnd = -1;
  for (const [i, pause] of pauses.entries()) {
    requireSecond(pause.pausedAt, `pauseIntervals[${i}].pausedAt`);
    if (pause.resumedAt !== null) {
      requireSecond(pause.resumedAt, `pauseIntervals[${i}].resumedAt`);
      if (pause.resumedAt <= pause.pausedAt) {
        throw new PayslipError("invalid_input", `pauseIntervals[${i}] resumedAt must be after pausedAt`);
      }
    }
    if (pause.pausedAt < previousEnd) {
      throw new PayslipError("invalid_input", "pause intervals must not overlap");
    }
    previousEnd = pause.resumedAt ?? Number.POSITIVE_INFINITY;
  }
  return pauses;
}

/**
 * Map wall-clock time to stream time: subtract paused duration elapsed
 * before `t`. While paused (including a still-open pause) stream time is
 * frozen at the pause point; after a resume the remaining schedule is
 * shifted by the pause length, matching the contract's end-time shift.
 */
function streamTimeAt(pauses: readonly PayslipPauseInterval[], t: number): number {
  let pausedTotal = 0;
  for (const pause of pauses) {
    if (t <= pause.pausedAt) break;
    const pauseEnd = pause.resumedAt ?? Number.POSITIVE_INFINITY;
    pausedTotal += Math.min(t, pauseEnd) - pause.pausedAt;
    if (t < pauseEnd) break;
  }
  return t - pausedTotal;
}

/** accrual.ts `segmentAccrualAt`: floor, clamp elapsed to the window, cap at allocation. */
function segmentAccruedAt(segment: NormalizedSegment, streamTime: number): bigint {
  const elapsed = streamTime <= segment.startTime
    ? 0
    : streamTime >= segment.endTime
      ? segment.endTime - segment.startTime
      : streamTime - segment.startTime;
  if (elapsed === 0 || segment.allocation === 0n) return 0n;
  const basis = BigInt(Math.max(1, segment.basisSeconds));
  const accrued = (segment.allocation * BigInt(elapsed)) / basis;
  return accrued > segment.allocation ? segment.allocation : accrued;
}

/** Cumulative accrued at wall-clock `t`, honouring pauses and cancellation. */
function accruedAt(
  segments: readonly NormalizedSegment[],
  pauses: readonly PayslipPauseInterval[],
  cancelledAt: number | undefined,
  t: number,
): bigint {
  const effective = cancelledAt === undefined ? t : Math.min(t, cancelledAt);
  const streamTime = streamTimeAt(pauses, effective);
  let total = 0n;
  for (const segment of segments) total += segmentAccruedAt(segment, streamTime);
  return total;
}

// ------------------------------------------------------------------ hashing --

/** JSON with recursively sorted keys and bigints as strings: one byte shape per value. */
export function canonicalPayslipJson(value: unknown): string {
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalPayslipJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalPayslipJson(item)}`).join(",")}}`;
}

export function computePayslipContentHash(content: PayslipContent): string {
  return createHash("sha256").update(PAYSLIP_HASH_PREFIX).update(canonicalPayslipJson(content)).digest("hex");
}

export function verifyPayslipContentHash(document: PayslipDocument): boolean {
  return computePayslipContentHash(document.content) === document.content_hash;
}

/**
 * The exact payload an employer signs to attest a payslip, following the
 * release-attestation pattern in docs/ATTESTATION.md: the signature covers
 * these exact bytes (canonical JSON, no re-canonicalization at verify time)
 * and is stored detached, base64. Signing itself is the employer's key
 * operation and deliberately not done here.
 */
export function buildPayslipAttestationPayload(document: PayslipDocument): string {
  return canonicalPayslipJson({
    schema: PAYSLIP_ATTESTATION_SCHEMA_VERSION,
    payslip_id: document.payslip_id,
    content_hash: document.content_hash,
    tenant_id: document.content.tenant_id,
    employee_roster_id: document.content.employee.roster_id,
    employer_sender: document.content.employer.sender_address,
    period_start: document.content.period.start,
    period_end: document.content.period.end,
    data_as_of_ledger: document.content.data_as_of_ledger,
  });
}

export function payslipAttestationLinkage(
  document: PayslipDocument,
  signer?: { signerPublicKey: string; signature: string },
): PayslipAttestationLinkage {
  const payload = buildPayslipAttestationPayload(document);
  return {
    schema_version: PAYSLIP_ATTESTATION_SCHEMA_VERSION,
    payload_sha256: createHash("sha256").update(payload).digest("hex"),
    ...(signer ? { signer_public_key: signer.signerPublicKey, signature: signer.signature } : {}),
  };
}

export const PAYSLIP_VERIFICATION_INSTRUCTIONS: readonly string[] = [
  "Recompute the content hash: SHA-256 over the domain prefix \"STREAMPAY_PAYSLIP_V1\\0\" followed by the canonical JSON of the content object (object keys sorted recursively, amounts as decimal strings). It must equal content_hash. generated_at and any attestation are outside the hashed content and must be excluded.",
  "Check payslip_id equals \"payslip_\" followed by the first 32 hex characters of content_hash.",
  "If an attestation is attached, verify its detached Ed25519 signature over the canonical attestation payload (schema streampay.payslip-attestation/v1, naming this payslip_id and content_hash) against the employer's pinned public key, and check payload_sha256 is the SHA-256 of those payload bytes.",
  "Amounts are smallest token units per asset and are never summed across assets. The period is half-open [start, end): a claim timestamped exactly at end belongs to the next period.",
  "Cross-check claimed totals against the indexer analytics payroll report for the same sender and period (withdrawals only; cancellation settlements are reported separately), and the data_as_of_ledger against the indexer history the payslip was generated from.",
];

// ---------------------------------------------------------------- generation --

function buildLine(input: PayslipInput, stream: PayslipStreamInput): PayslipLine {
  requireText(stream.streamId, "streamId");
  requireText(stream.asset, "asset");
  requireAmount(stream.deposit, "deposit");
  requireSecond(stream.startTime, "startTime");
  requireSecond(stream.endTime, "endTime");
  if (stream.endTime <= stream.startTime) {
    throw new PayslipError("invalid_input", `stream ${stream.streamId} endTime must be after startTime`);
  }
  if (stream.sender !== input.employer.senderAddress || stream.recipient !== input.employee.walletAddress) {
    throw new PayslipError(
      "stream_party_mismatch",
      `stream ${stream.streamId} sender/recipient do not match the payslip employer/employee`,
    );
  }
  if (stream.cancelledAt !== undefined) requireSecond(stream.cancelledAt, "cancelledAt");

  const { start, end } = input.period;
  const segments = segmentsOf(stream);
  const pauses = pausesOf(stream);
  const annotations: string[] = [];

  const segmentLines: PayslipSegmentLine[] = segments.map((segment) => {
    const accrued = segmentAccruedAt(segment, streamTimeAt(pauses, stream.cancelledAt === undefined ? end : Math.min(end, stream.cancelledAt)))
      - segmentAccruedAt(segment, streamTimeAt(pauses, stream.cancelledAt === undefined ? start : Math.min(start, stream.cancelledAt)));
    return {
      start_time: segment.startTime,
      end_time: segment.endTime,
      allocation: segment.allocation.toString(),
      basis_seconds: segment.basisSeconds,
      rate_per_second: (segment.allocation / BigInt(Math.max(1, segment.basisSeconds))).toString(),
      rate_fraction: { numerator: segment.allocation.toString(), denominator: String(segment.basisSeconds) },
      accrued_in_period: accrued.toString(),
    };
  });
  if (segments.length > 1) {
    annotations.push("rate amended: per-segment rate and accrued amounts are listed under segments; claimed, fees and outstanding are stream-level");
  }
  const pausedInPeriod = pauses.some((p) => p.pausedAt < end && (p.resumedAt === null || p.resumedAt > start));
  if (pausedInPeriod) annotations.push("stream paused during period: accrual reflects actual frozen intervals, not the original schedule");
  if (stream.cancelledAt !== undefined && stream.cancelledAt >= start && stream.cancelledAt < end) {
    annotations.push("stream cancelled during period: accrual stops at cancellation");
  }

  const accruedInPeriod = accruedAt(segments, pauses, stream.cancelledAt, end)
    - accruedAt(segments, pauses, stream.cancelledAt, start);

  let claimedInPeriod = 0n;
  let settlementInPeriod = 0n;
  let claimedBeforeEnd = 0n;
  let feesInPeriod = 0n;
  const claims = [...(stream.claims ?? [])].sort((a, b) => a.timestamp - b.timestamp);
  let claimedCumulative = 0n;
  for (const claim of claims) {
    requireSecond(claim.timestamp, "claim.timestamp");
    requireAmount(claim.amount, "claim.amount");
    if (claim.fee !== undefined) requireAmount(claim.fee, "claim.fee");
    claimedCumulative += claim.amount;
    // A claim can never pay out more than had accrued by its ledger time
    // (a settlement at cancellation pays exactly the accrued remainder).
    if (claimedCumulative > accruedAt(segments, pauses, stream.cancelledAt, claim.timestamp)) {
      throw new PayslipError(
        "claim_exceeds_accrued",
        `stream ${stream.streamId} claims exceed accrued amount at ${claim.timestamp}`,
      );
    }
    if (claim.timestamp < end) claimedBeforeEnd += claim.amount;
    if (claim.timestamp >= start && claim.timestamp < end) {
      claimedInPeriod += claim.amount;
      if (claim.kind === "cancellation_settlement") settlementInPeriod += claim.amount;
      feesInPeriod += claim.fee ?? 0n;
    }
  }
  for (const fee of stream.fees ?? []) {
    requireSecond(fee.timestamp, "fee.timestamp");
    requireAmount(fee.amount, "fee.amount");
    if (fee.timestamp >= start && fee.timestamp < end) feesInPeriod += fee.amount;
  }

  const outstanding = accruedAt(segments, pauses, stream.cancelledAt, end) - claimedBeforeEnd;
  if (outstanding < 0n) {
    throw new PayslipError("negative_outstanding", `stream ${stream.streamId} outstanding is negative at period end`);
  }

  return {
    stream_id: stream.streamId,
    asset: stream.asset,
    status: stream.status ?? null,
    rate_per_second: segments.length === 1 ? segmentLines[0]!.rate_per_second : null,
    segments: segmentLines,
    accrued_in_period: accruedInPeriod.toString(),
    claimed_in_period: claimedInPeriod.toString(),
    settlement_in_period: settlementInPeriod.toString(),
    fees_in_period: feesInPeriod.toString(),
    outstanding_at_period_end: outstanding.toString(),
    annotations,
  };
}

/** Generate one payslip document. Pure and deterministic in `input` minus `generatedAt`. */
export function generatePayslip(input: PayslipInput): PayslipDocument {
  requireText(input.employee.rosterId, "employee.rosterId");
  requireText(input.employee.walletAddress, "employee.walletAddress");
  requireText(input.employer.senderAddress, "employer.senderAddress");
  requireText(input.generatedAt, "generatedAt");
  requireSecond(input.period.start, "period.start");
  requireSecond(input.period.end, "period.end");
  if (input.period.end <= input.period.start) {
    throw new PayslipError("invalid_period", "period end must be after period start (half-open [start, end))");
  }
  if (!Number.isSafeInteger(input.dataAsOfLedger) || input.dataAsOfLedger < 0) {
    throw new PayslipError("invalid_input", "dataAsOfLedger must be a non-negative integer");
  }

  const lines = input.streams
    .map((stream) => buildLine(input, stream))
    .sort((a, b) => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : a.stream_id < b.stream_id ? -1 : a.stream_id > b.stream_id ? 1 : 0));

  const totals = new Map<string, PayslipAssetTotals & { accrued: bigint; claimed: bigint; settlement: bigint; fees: bigint; outstanding: bigint }>();
  for (const line of lines) {
    let row = totals.get(line.asset);
    if (!row) {
      row = {
        asset: line.asset, stream_count: 0,
        accrued_in_period: "0", claimed_in_period: "0", settlement_in_period: "0",
        fees_in_period: "0", outstanding_at_period_end: "0",
        accrued: 0n, claimed: 0n, settlement: 0n, fees: 0n, outstanding: 0n,
      };
      totals.set(line.asset, row);
    }
    row.stream_count += 1;
    row.accrued += BigInt(line.accrued_in_period);
    row.claimed += BigInt(line.claimed_in_period);
    row.settlement += BigInt(line.settlement_in_period);
    row.fees += BigInt(line.fees_in_period);
    row.outstanding += BigInt(line.outstanding_at_period_end);
  }
  const totalsByAsset: PayslipAssetTotals[] = [...totals.values()]
    .sort((a, b) => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0))
    .map((row) => ({
      asset: row.asset,
      stream_count: row.stream_count,
      accrued_in_period: row.accrued.toString(),
      claimed_in_period: row.claimed.toString(),
      settlement_in_period: row.settlement.toString(),
      fees_in_period: row.fees.toString(),
      outstanding_at_period_end: row.outstanding.toString(),
    }));

  const content: PayslipContent = {
    schema_version: PAYSLIP_SCHEMA_VERSION,
    tenant_id: input.tenantId ?? input.employer.senderAddress,
    payroll_run_id: input.payrollRunId ?? null,
    employee: {
      roster_id: input.employee.rosterId,
      display_name: input.employee.displayName ?? null,
      wallet_address: input.employee.walletAddress,
    },
    employer: {
      sender_address: input.employer.senderAddress,
      display_name: input.employer.displayName ?? null,
    },
    period: { start: input.period.start, end: input.period.end, label: input.period.label ?? null, boundary: "[start,end)" },
    data_as_of_ledger: input.dataAsOfLedger,
    lines,
    totals_by_asset: totalsByAsset,
  };
  const contentHash = computePayslipContentHash(content);
  return {
    payslip_id: `payslip_${contentHash.slice(0, 32)}`,
    content_hash: contentHash,
    generated_at: input.generatedAt,
    content,
  };
}

// -------------------------------------------------------------------- access --

export interface PayslipRequester {
  /** Wallet-authenticated identity of the caller; never a bare roster id. */
  walletAddress: string;
  role: "employee" | "employer";
  /** When set, must match the payslip tenant or access is denied. */
  tenantId?: string;
}

export type PayslipAccessDecision =
  | { allowed: true; as: "employee" | "employer" }
  | { allowed: false; reason: "not_employee" | "not_employer" | "tenant_mismatch" };

/**
 * The access model, in one place: an employee sees only payslips paying
 * their own wallet; an employer sees payslips where it is the sender
 * (its run/period sets). A tenant mismatch denies both. Denials carry no
 * payslip data, so callers can answer 404 without leaking existence.
 */
export function authorizePayslipAccess(
  requester: PayslipRequester,
  payslip: PayslipDocument,
): PayslipAccessDecision {
  if (requester.tenantId !== undefined && requester.tenantId !== payslip.content.tenant_id) {
    return { allowed: false, reason: "tenant_mismatch" };
  }
  if (requester.role === "employee") {
    return requester.walletAddress === payslip.content.employee.wallet_address
      ? { allowed: true, as: "employee" }
      : { allowed: false, reason: "not_employee" };
  }
  return requester.walletAddress === payslip.content.employer.sender_address
    ? { allowed: true, as: "employer" }
    : { allowed: false, reason: "not_employer" };
}

export interface PayslipListFilter {
  payrollRunId?: string;
  periodStart?: number;
  periodEnd?: number;
}

/**
 * Tenant-scoped batch/list filtering: authorization first, then the
 * run/period filter, so a list can never surface another tenant's or
 * another employee's payslips (or their count).
 */
export function filterPayslipsForRequester(
  requester: PayslipRequester,
  payslips: readonly PayslipDocument[],
  filter: PayslipListFilter = {},
): PayslipDocument[] {
  return payslips.filter((payslip) => {
    if (!authorizePayslipAccess(requester, payslip).allowed) return false;
    if (filter.payrollRunId !== undefined && payslip.content.payroll_run_id !== filter.payrollRunId) return false;
    if (filter.periodStart !== undefined && payslip.content.period.start !== filter.periodStart) return false;
    if (filter.periodEnd !== undefined && payslip.content.period.end !== filter.periodEnd) return false;
    return true;
  });
}

// --------------------------------------------------------------------- batch --

export interface PayslipBatchProgress {
  completed: number;
  total: number;
  succeeded: number;
  failed: number;
  employee_roster_id: string | null;
  status: "generated" | "failed";
}

export interface PayslipBatchFailure {
  index: number;
  employee_roster_id: string | null;
  code: PayslipErrorCode | "unexpected";
  message: string;
}

export interface PayslipBatchResult {
  payslips: PayslipDocument[];
  failures: PayslipBatchFailure[];
  total: number;
  succeeded: number;
  failed: number;
}

/**
 * Batch generation for one payroll run/period. One bad employee record
 * never blocks the batch: it lands in `failures` with its error code and
 * generation continues. A second payslip for the same roster id in one
 * batch is a failure (one payslip per employee per run), not an overwrite.
 */
export function generatePayslipBatch(
  inputs: readonly PayslipInput[],
  options: { onProgress?: (progress: PayslipBatchProgress) => void } = {},
): PayslipBatchResult {
  const payslips: PayslipDocument[] = [];
  const failures: PayslipBatchFailure[] = [];
  const seenRosterIds = new Set<string>();
  inputs.forEach((input, index) => {
    const rosterId = typeof input?.employee?.rosterId === "string" ? input.employee.rosterId : null;
    try {
      if (rosterId !== null && seenRosterIds.has(rosterId)) {
        throw new PayslipError("duplicate_employee", `duplicate payslip for roster id ${rosterId} in one batch`);
      }
      const payslip = generatePayslip(input);
      if (rosterId !== null) seenRosterIds.add(rosterId);
      payslips.push(payslip);
      options.onProgress?.({
        completed: index + 1, total: inputs.length,
        succeeded: payslips.length, failed: failures.length,
        employee_roster_id: rosterId, status: "generated",
      });
    } catch (error) {
      failures.push({
        index,
        employee_roster_id: rosterId,
        code: error instanceof PayslipError ? error.code : "unexpected",
        message: error instanceof Error ? error.message : String(error),
      });
      options.onProgress?.({
        completed: index + 1, total: inputs.length,
        succeeded: payslips.length, failed: failures.length,
        employee_roster_id: rosterId, status: "failed",
      });
    }
  });
  return { payslips, failures, total: inputs.length, succeeded: payslips.length, failed: failures.length };
}

// --------------------------------------------------------------- reconcile --

/**
 * Analytics-shaped payroll totals (indexer `PayrollReportRow`): per token,
 * per UTC period. `claimed` there is withdrawals only — cancellation
 * payouts fold into `settled`, which the payroll report does not carry, so
 * `settled` is optional here and compared only when supplied.
 */
export interface AnalyticsPayrollTotalsRow {
  token: string;
  period_start_ms: number;
  period_end_ms: number;
  claimed: bigint | string;
  settled?: bigint | string;
}

export interface PayslipReconciliationRow {
  asset: string;
  /** Withdrawals claimed in period across the reconciled payslips. */
  payslip_claimed_withdrawals: string;
  analytics_claimed: string;
  claimed_difference: string;
  payslip_settlement: string;
  analytics_settled: string | null;
  settlement_difference: string | null;
  match: boolean;
}

export interface PayslipReconciliation {
  ok: boolean;
  sender: string;
  period: { start: number; end: number };
  payslips_reconciled: number;
  /** Payslips skipped because they belong to another sender or period. */
  payslips_excluded: number;
  rows: PayslipReconciliationRow[];
}

/**
 * Reconcile a sender's payslip set for one period against analytics payroll
 * totals for the same period. Accrued/outstanding have no analytics
 * counterpart (analytics prices cash events, not accrual), so the checkable
 * overlap is claimed withdrawals — and settlement when analytics supplies
 * it. Assets present on only one side appear with a zero on the other and
 * fail the match unless both are zero.
 */
export function reconcilePayslipsWithAnalytics(
  payslips: readonly PayslipDocument[],
  analyticsRows: readonly AnalyticsPayrollTotalsRow[],
  scope: { sender: string; periodStart: number; periodEnd: number },
): PayslipReconciliation {
  const inScope = payslips.filter(
    (p) => p.content.employer.sender_address === scope.sender
      && p.content.period.start === scope.periodStart
      && p.content.period.end === scope.periodEnd,
  );
  const payslipByAsset = new Map<string, { withdrawals: bigint; settlement: bigint }>();
  for (const payslip of inScope) {
    for (const totals of payslip.content.totals_by_asset) {
      const row = payslipByAsset.get(totals.asset) ?? { withdrawals: 0n, settlement: 0n };
      row.settlement += BigInt(totals.settlement_in_period);
      row.withdrawals += BigInt(totals.claimed_in_period) - BigInt(totals.settlement_in_period);
      payslipByAsset.set(totals.asset, row);
    }
  }
  const analyticsByAsset = new Map<string, { claimed: bigint; settled: bigint | null }>();
  for (const row of analyticsRows) {
    if (row.period_start_ms !== scope.periodStart * 1000 || row.period_end_ms !== scope.periodEnd * 1000) continue;
    const existing = analyticsByAsset.get(row.token) ?? { claimed: 0n, settled: null };
    existing.claimed += BigInt(row.claimed);
    if (row.settled !== undefined) existing.settled = (existing.settled ?? 0n) + BigInt(row.settled);
    analyticsByAsset.set(row.token, existing);
  }

  const assets = [...new Set([...payslipByAsset.keys(), ...analyticsByAsset.keys()])].sort();
  const rows: PayslipReconciliationRow[] = assets.map((asset) => {
    const payslip = payslipByAsset.get(asset) ?? { withdrawals: 0n, settlement: 0n };
    const analytics = analyticsByAsset.get(asset) ?? { claimed: 0n, settled: null };
    const claimedDifference = payslip.withdrawals - analytics.claimed;
    const settlementDifference = analytics.settled === null ? null : payslip.settlement - analytics.settled;
    return {
      asset,
      payslip_claimed_withdrawals: payslip.withdrawals.toString(),
      analytics_claimed: analytics.claimed.toString(),
      claimed_difference: claimedDifference.toString(),
      payslip_settlement: payslip.settlement.toString(),
      analytics_settled: analytics.settled?.toString() ?? null,
      settlement_difference: settlementDifference?.toString() ?? null,
      match: claimedDifference === 0n && (settlementDifference === null || settlementDifference === 0n),
    };
  });
  return {
    ok: rows.every((row) => row.match),
    sender: scope.sender,
    period: { start: scope.periodStart, end: scope.periodEnd },
    payslips_reconciled: inScope.length,
    payslips_excluded: payslips.length - inScope.length,
    rows,
  };
}

// ----------------------------------------------------------------- rendering --

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function csvCell(value: string | number | null): string {
  const text = value === null ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Machine-readable envelope: hashed content plus hash, generation time, instructions. */
export function renderPayslipJson(document: PayslipDocument): string {
  return `${JSON.stringify({
    payslip_id: document.payslip_id,
    content_hash: document.content_hash,
    generated_at: document.generated_at,
    content: document.content,
    ...(document.attestation ? { attestation: document.attestation } : {}),
    verification: {
      algorithm: "sha256",
      domain_prefix: "STREAMPAY_PAYSLIP_V1\\0",
      hashed: "content only; generated_at and attestation are excluded",
      instructions: PAYSLIP_VERIFICATION_INSTRUCTIONS,
    },
  }, null, 2)}\n`;
}

export const PAYSLIP_CSV_COLUMNS = [
  "row_type", "payslip_id", "content_hash", "tenant_id", "payroll_run_id",
  "employee_roster_id", "employee_wallet", "employer_sender",
  "period_start", "period_end", "data_as_of_ledger",
  "stream_id", "asset", "rate_per_second",
  "accrued_in_period", "claimed_in_period", "settlement_in_period",
  "fees_in_period", "outstanding_at_period_end", "note",
] as const;

/**
 * One header row, then `line` rows, `total` rows (per asset), and
 * `verification` rows carrying the instructions — a single rectangular
 * table a spreadsheet or parser can read without comment conventions.
 */
export function renderPayslipCsv(document: PayslipDocument): string {
  const { content } = document;
  const base = [
    document.payslip_id, document.content_hash, content.tenant_id, content.payroll_run_id,
    content.employee.roster_id, content.employee.wallet_address, content.employer.sender_address,
    content.period.start, content.period.end, content.data_as_of_ledger,
  ];
  const rows: string[] = [PAYSLIP_CSV_COLUMNS.join(",")];
  for (const line of content.lines) {
    rows.push([
      "line", ...base, line.stream_id, line.asset, line.rate_per_second,
      line.accrued_in_period, line.claimed_in_period, line.settlement_in_period,
      line.fees_in_period, line.outstanding_at_period_end, line.annotations.join("; "),
    ].map(csvCell).join(","));
  }
  for (const totals of content.totals_by_asset) {
    rows.push([
      "total", ...base, null, totals.asset, null,
      totals.accrued_in_period, totals.claimed_in_period, totals.settlement_in_period,
      totals.fees_in_period, totals.outstanding_at_period_end,
      `total across ${totals.stream_count} stream(s) in ${totals.asset}; never summed across assets`,
    ].map(csvCell).join(","));
  }
  for (const instruction of PAYSLIP_VERIFICATION_INSTRUCTIONS) {
    rows.push(["verification", ...base, null, null, null, null, null, null, null, null, instruction].map(csvCell).join(","));
  }
  return `${rows.join("\n")}\n`;
}

/**
 * Deterministic printable HTML (PDF-ready via the browser print path): no
 * scripts, no external resources, every identifier escaped. The same
 * document always renders byte-identically.
 */
export function renderPayslipHtml(document: PayslipDocument): string {
  const { content } = document;
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const lineRows = content.lines.map((line) => {
    const segments = line.segments.length > 1
      ? `<br><span class="muted">${line.segments.map((s) => `${escapeHtml(iso(s.start_time))} – ${escapeHtml(iso(s.end_time))}: rate ${escapeHtml(s.rate_per_second)}/s (${escapeHtml(s.rate_fraction.numerator)}/${escapeHtml(s.rate_fraction.denominator)}), accrued ${escapeHtml(s.accrued_in_period)}`).join("<br>")}</span>`
      : "";
    const notes = line.annotations.length > 0
      ? `<br><span class="muted">${line.annotations.map(escapeHtml).join("; ")}</span>`
      : "";
    return `<tr><td>${escapeHtml(line.stream_id)}${segments}${notes}</td><td>${escapeHtml(line.asset)}</td><td class="num">${line.rate_per_second === null ? "see segments" : escapeHtml(line.rate_per_second)}</td><td class="num">${escapeHtml(line.accrued_in_period)}</td><td class="num">${escapeHtml(line.claimed_in_period)}</td><td class="num">${escapeHtml(line.fees_in_period)}</td><td class="num">${escapeHtml(line.outstanding_at_period_end)}</td></tr>`;
  }).join("\n");
  const totalRows = content.totals_by_asset.map((totals) =>
    `<tr class="total"><td>Total (${totals.stream_count} stream${totals.stream_count === 1 ? "" : "s"})</td><td>${escapeHtml(totals.asset)}</td><td class="num"></td><td class="num">${escapeHtml(totals.accrued_in_period)}</td><td class="num">${escapeHtml(totals.claimed_in_period)}</td><td class="num">${escapeHtml(totals.fees_in_period)}</td><td class="num">${escapeHtml(totals.outstanding_at_period_end)}</td></tr>`,
  ).join("\n");
  const attestation = document.attestation
    ? `<p>Attestation (${escapeHtml(document.attestation.schema_version)}): payload SHA-256 <code>${escapeHtml(document.attestation.payload_sha256)}</code>${document.attestation.signer_public_key ? `, signer <code>${escapeHtml(document.attestation.signer_public_key)}</code>` : ""}${document.attestation.signature ? `, signature <code>${escapeHtml(document.attestation.signature)}</code>` : " (unsigned linkage)"}.</p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Payslip ${escapeHtml(document.payslip_id)}</title>
<style>
body{font-family:system-ui,sans-serif;margin:2rem;color:#111}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #999;padding:.4rem .6rem;text-align:left;vertical-align:top}
.num{text-align:right;font-variant-numeric:tabular-nums}
.total{font-weight:700;background:#eee}
.muted{color:#555;font-size:.85em}
code{word-break:break-all}
@media print{body{margin:1rem}}
</style>
</head>
<body>
<h1>Payslip</h1>
<p>Employee: ${escapeHtml(content.employee.display_name ?? content.employee.roster_id)} (${escapeHtml(content.employee.roster_id)})<br>
Wallet: <code>${escapeHtml(content.employee.wallet_address)}</code><br>
Employer (sender): ${content.employer.display_name ? `${escapeHtml(content.employer.display_name)} ` : ""}<code>${escapeHtml(content.employer.sender_address)}</code><br>
Period: ${escapeHtml(iso(content.period.start))} to ${escapeHtml(iso(content.period.end))} (half-open [start, end))${content.period.label ? ` — ${escapeHtml(content.period.label)}` : ""}<br>
${content.payroll_run_id ? `Payroll run: ${escapeHtml(content.payroll_run_id)}<br>\n` : ""}Data as of ledger: ${content.data_as_of_ledger}<br>
Generated at: ${escapeHtml(document.generated_at)} (outside the content hash)<br>
Payslip id: <code>${escapeHtml(document.payslip_id)}</code><br>
Content hash (SHA-256): <code>${escapeHtml(document.content_hash)}</code></p>
<table>
<thead><tr><th>Stream</th><th>Asset</th><th class="num">Rate /s</th><th class="num">Accrued in period</th><th class="num">Claimed in period</th><th class="num">Fees</th><th class="num">Outstanding at period end</th></tr></thead>
<tbody>
${lineRows}
${totalRows}
</tbody>
</table>
<p class="muted">Amounts are smallest token units. Totals are per asset and are never summed across assets. Claimed includes cancellation settlement where noted in the machine-readable document.</p>
${attestation}<h2>Verification</h2>
<ol>
${PAYSLIP_VERIFICATION_INSTRUCTIONS.map((instruction) => `<li>${escapeHtml(instruction)}</li>`).join("\n")}
</ol>
</body>
</html>
`;
}
