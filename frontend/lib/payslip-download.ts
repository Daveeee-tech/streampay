/**
 * Browser download helper for period payslips (issue #783).
 *
 * Payslips are generated off-chain by the indexer (`indexer/src/payslips.ts`,
 * docs/PAYSLIPS.md) and delivered to the authenticated employee/employer as
 * a JSON envelope. This module only turns that envelope into a local file
 * download — JSON and CSV are rebuilt deterministically in the browser from
 * the envelope, and the printable HTML rendered by the indexer can be
 * downloaded as-is. Nothing is POSTed anywhere and no public URL is
 * created: the fallback path uses a same-document Blob URL that is revoked
 * immediately, mirroring `tax-lot-download.ts`.
 *
 * The filename/content builders are pure and DOM-free so they can be unit
 * tested without a browser.
 */

export type PayslipDownloadFormat = "json" | "csv" | "html";

/** Structural mirror of the indexer payslip envelope (amounts are strings). */
export interface PayslipEnvelope {
  payslip_id: string;
  content_hash: string;
  generated_at: string;
  content: {
    schema_version: string;
    tenant_id: string;
    payroll_run_id: string | null;
    employee: { roster_id: string; display_name: string | null; wallet_address: string };
    employer: { sender_address: string; display_name: string | null };
    period: { start: number; end: number; label: string | null; boundary: string };
    data_as_of_ledger: number;
    lines: Array<{
      stream_id: string;
      asset: string;
      rate_per_second: string | null;
      accrued_in_period: string;
      claimed_in_period: string;
      settlement_in_period: string;
      fees_in_period: string;
      outstanding_at_period_end: string;
      annotations: string[];
    }>;
    totals_by_asset: Array<{
      asset: string;
      stream_count: number;
      accrued_in_period: string;
      claimed_in_period: string;
      settlement_in_period: string;
      fees_in_period: string;
      outstanding_at_period_end: string;
    }>;
  };
  attestation?: unknown;
  verification?: { instructions?: string[] };
}

const FALLBACK_MAX_BYTES = 8 * 1024 * 1024;

export const PAYSLIP_MIME_TYPES: Record<PayslipDownloadFormat, string> = {
  json: "application/json;charset=utf-8",
  csv: "text/csv;charset=utf-8",
  html: "text/html;charset=utf-8",
};

function sanitizeFilenamePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "employee" : cleaned.slice(0, 64);
}

function isoDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

/**
 * Deterministic, filesystem-safe filename, e.g.
 * `payslip_emp-1_2026-12-01_2027-01-01_ab12cd34.json`. The short hash
 * suffix ties the file to its content hash without exposing the full
 * document identity in a directory listing.
 */
export function payslipFilename(envelope: PayslipEnvelope, format: PayslipDownloadFormat): string {
  const { content } = envelope;
  return [
    "payslip",
    sanitizeFilenamePart(content.employee.roster_id),
    isoDate(content.period.start),
    isoDate(content.period.end),
    envelope.content_hash.slice(0, 8),
  ].join("_") + `.${format}`;
}

/** JSON with recursively sorted keys: same envelope, same bytes. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

export function buildPayslipJsonContent(envelope: PayslipEnvelope): string {
  return `${stableStringify(envelope)}\n`;
}

function csvCell(value: string | number | null): string {
  const text = value === null ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Same rectangular layout the indexer renders: line, total, verification rows. */
export function buildPayslipCsvContent(envelope: PayslipEnvelope): string {
  const { content } = envelope;
  const base = [
    envelope.payslip_id, envelope.content_hash, content.tenant_id, content.payroll_run_id,
    content.employee.roster_id, content.employee.wallet_address, content.employer.sender_address,
    content.period.start, content.period.end, content.data_as_of_ledger,
  ];
  const rows: string[] = [[
    "row_type", "payslip_id", "content_hash", "tenant_id", "payroll_run_id",
    "employee_roster_id", "employee_wallet", "employer_sender",
    "period_start", "period_end", "data_as_of_ledger",
    "stream_id", "asset", "rate_per_second",
    "accrued_in_period", "claimed_in_period", "settlement_in_period",
    "fees_in_period", "outstanding_at_period_end", "note",
  ].join(",")];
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
  for (const instruction of envelope.verification?.instructions ?? []) {
    rows.push(["verification", ...base, null, null, null, null, null, null, null, null, instruction].map(csvCell).join(","));
  }
  return `${rows.join("\n")}\n`;
}

/**
 * Pure content builder for the machine formats. Printable HTML is rendered
 * by the indexer (single rendering implementation, escaped there); pass
 * that string to {@link downloadPayslipFile} with format "html".
 */
export function buildPayslipDownloadContent(
  envelope: PayslipEnvelope,
  format: "json" | "csv",
): { filename: string; mimeType: string; content: string } {
  return {
    filename: payslipFilename(envelope, format),
    mimeType: PAYSLIP_MIME_TYPES[format],
    content: format === "json" ? buildPayslipJsonContent(envelope) : buildPayslipCsvContent(envelope),
  };
}

interface FileWritable {
  write(data: string): Promise<void>;
  close(): Promise<void>;
}

interface SaveFilePicker {
  showSaveFilePicker?: (options: {
    suggestedName: string;
    types: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<{ createWritable(): Promise<FileWritable> }>;
}

export interface PayslipDownloadResult {
  bytes: number;
  streamed: boolean;
  filename: string;
}

/**
 * Download already-built payslip content (JSON/CSV from the builders above,
 * or indexer-rendered HTML). Uses the File System Access picker when
 * available, else a capped Blob download — same pattern as tax lots.
 */
export async function downloadPayslipFile(
  content: string,
  format: PayslipDownloadFormat,
  filename: string,
  signal?: AbortSignal,
): Promise<PayslipDownloadResult> {
  const bytes = new TextEncoder().encode(content).byteLength;
  const picker = (window as unknown as SaveFilePicker).showSaveFilePicker;
  if (picker) {
    const handle = await picker.call(window, {
      suggestedName: filename,
      types: [{
        description: `Payslip ${format.toUpperCase()}`,
        accept: { [PAYSLIP_MIME_TYPES[format].split(";")[0]!]: [`.${format}`] },
      }],
    });
    const writable = await handle.createWritable();
    try {
      signal?.throwIfAborted();
      await writable.write(content);
      await writable.close();
    } catch (error) {
      await writable.close().catch(() => undefined);
      throw error;
    }
    return { bytes, streamed: true, filename };
  }

  if (bytes > FALLBACK_MAX_BYTES) {
    throw new Error(
      "This browser cannot stream large files. Use a File System Access browser or download a single payslip.",
    );
  }
  signal?.throwIfAborted();
  const blob = new Blob([content], { type: PAYSLIP_MIME_TYPES[format] });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return { bytes, streamed: false, filename };
}

/** Convenience: build + download a payslip envelope as JSON or CSV. */
export async function downloadPayslip(
  envelope: PayslipEnvelope,
  format: "json" | "csv",
  signal?: AbortSignal,
): Promise<PayslipDownloadResult> {
  const { filename, content } = buildPayslipDownloadContent(envelope, format);
  return downloadPayslipFile(content, format, filename, signal);
}
