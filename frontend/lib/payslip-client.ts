/**
 * Browser client for period payslips (issue #783 wiring).
 *
 * The indexer endpoint (`POST /api/payslips`, `indexer/src/payslip-api.ts`)
 * only serves a payslip to a wallet that signs the exact request: the
 * employee wallet for their own payslip, or the employer sender for its
 * run. This module builds that canonical payload — byte-for-byte the shape
 * the indexer verifies — and posts it through the same-origin proxy
 * (`app/api/payslip/route.ts`) so the indexer URL and any API key stay
 * server-side. The signature itself is produced by the panel via Freighter
 * `signMessage` (SEP-53); nothing here can forge it, and the signed payload
 * binds role, both parties, roster id, period, format, a single-use nonce
 * and a five-minute expiry.
 */

import type { PayslipDownloadFormat } from "./payslip-download";

export const PAYSLIP_REQUEST_DOMAIN = "StreamPayPayslip:v1";
export const PAYSLIP_REQUEST_ACTION = "STREAM_PAYSLIP_REQUEST";
/** Signature lifetime; the indexer refuses anything longer than 600s. */
export const PAYSLIP_REQUEST_TTL_SECONDS = 300;

export type PayslipRole = "employee" | "employer";

/** The exact fields the wallet signs. Mirrored by `indexer/src/payslip-api.ts`. */
export interface PayslipRequestPayload {
  action: typeof PAYSLIP_REQUEST_ACTION;
  version: "1";
  domain: typeof PAYSLIP_REQUEST_DOMAIN;
  network: string;
  role: PayslipRole;
  requester: string;
  employee_wallet: string;
  employer_sender: string;
  roster_id: string;
  payroll_run_id: string | null;
  period_start: number;
  period_end: number;
  format: PayslipDownloadFormat;
  nonce: string;
  expires_at: number;
}

export interface PayslipRequestInput {
  networkPassphrase: string;
  role: PayslipRole;
  /** Connected wallet; must be the employee or the employer, per role. */
  requester: string;
  employeeWallet: string;
  employerSender: string;
  rosterId: string;
  payrollRunId?: string | null;
  periodStart: number;
  periodEnd: number;
  format: PayslipDownloadFormat;
  /** Injectable for tests; defaults to a fresh random nonce. */
  nonce?: string;
  /** Injectable clock (unix seconds) for tests. */
  nowSeconds?: number;
}

export function randomPayslipNonce(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function buildPayslipRequestPayload(input: PayslipRequestInput): PayslipRequestPayload {
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  return {
    action: PAYSLIP_REQUEST_ACTION,
    version: "1",
    domain: PAYSLIP_REQUEST_DOMAIN,
    network: input.networkPassphrase,
    role: input.role,
    requester: input.requester,
    employee_wallet: input.employeeWallet,
    employer_sender: input.employerSender,
    roster_id: input.rosterId,
    payroll_run_id: input.payrollRunId ?? null,
    period_start: input.periodStart,
    period_end: input.periodEnd,
    format: input.format,
    nonce: input.nonce ?? randomPayslipNonce(),
    expires_at: nowSeconds + PAYSLIP_REQUEST_TTL_SECONDS,
  };
}

/** Canonical JSON: sorted keys, no whitespace — same bytes the indexer hashes. */
export function canonicalPayslipRequestMessage(payload: PayslipRequestPayload): string {
  const entries = Object.entries(payload).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(",")}}`;
}

export interface PayslipDownload {
  content: string;
  filename: string;
  payslipId: string | null;
  contentHash: string | null;
}

function filenameFromDisposition(header: string | null, format: PayslipDownloadFormat): string {
  const match = header?.match(/filename="([^"]+)"/);
  const name = match?.[1]?.replace(/[^A-Za-z0-9._-]+/g, "-");
  return name && name.endsWith(`.${format}`) ? name : `payslip.${format}`;
}

/**
 * Post the signed request to the same-origin proxy and return the rendered
 * file. A non-2xx answer is the indexer's honest refusal (bad signature,
 * unfinished period, unmodelled history, …) and is surfaced verbatim —
 * never replaced with a locally fabricated payslip.
 */
export async function fetchPayslip(
  payload: PayslipRequestPayload,
  signature: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<PayslipDownload> {
  let response: Response;
  try {
    response = await fetchImpl("/api/payslip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, signature }),
      signal,
    });
  } catch (cause) {
    if (signal?.aborted) throw cause;
    throw new Error("Payslip service is unreachable. No payslip was downloaded.");
  }
  const content = await response.text();
  if (!response.ok) {
    let message = `Payslip request failed (HTTP ${response.status}).`;
    try {
      const parsed = JSON.parse(content) as { error?: unknown };
      if (typeof parsed.error === "string" && parsed.error) message = parsed.error;
    } catch {
      // Non-JSON refusal: keep the status-based message.
    }
    throw new Error(message);
  }
  return {
    content,
    filename: filenameFromDisposition(response.headers.get("content-disposition"), payload.format),
    payslipId: response.headers.get("x-payslip-id"),
    contentHash: response.headers.get("x-payslip-content-hash"),
  };
}
