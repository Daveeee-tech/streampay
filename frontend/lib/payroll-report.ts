export const PAYROLL_REPORT_SCHEMA_VERSION = "1.0.0";

export type PayrollPeriod = "day" | "week" | "month";

export interface PayrollAggregateRow {
  token: string;
  period: PayrollPeriod;
  period_start_ms: number;
  period_end_ms: number;
  period_start_utc: string;
  period_end_utc: string;
  timezone: "UTC";
  funded: string;
  claimed: string;
  refunded: string;
  streams_created: string;
}

export interface AssetValuationInput {
  token: string;
  currency: string;
  unitPrice: string; // Decimal string e.g. "1.00", "0.125"
  decimals: number;
  source: string;
  asOfDate: string; // ISO date e.g. "2026-12-17"
}

export interface PayrollReportEntry extends PayrollAggregateRow {
  valued_currency: string | null;
  valued_funded: string | null;
  valued_claimed: string | null;
  valued_refunded: string | null;
  valuation_source: string | null;
  valuation_as_of_date: string | null;
}

export interface CombinedValuationSummary {
  currency: string;
  source_summary: string;
  as_of_date: string;
  total_funded: string;
  total_claimed: string;
  total_refunded: string;
}

export interface PayrollReport {
  schema_version: string;
  timezone: "UTC";
  generated_at: string;
  entries: PayrollReportEntry[];
  combined: CombinedValuationSummary | null;
  missing_valuations: string[];
}

function parseDecimalToScaled(value: string, scaleDecimals = 8): bigint | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const [intPart, fracPart = ""] = trimmed.split(".");
  const paddedFrac = (fracPart + "0".repeat(scaleDecimals)).slice(0, scaleDecimals);
  return BigInt(intPart) * 10n ** BigInt(scaleDecimals) + BigInt(paddedFrac);
}

function formatScaled(value: bigint, scaleDecimals = 8): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(scaleDecimals);
  const intPart = abs / base;
  const fracPart = (abs % base).toString().padStart(scaleDecimals, "0");
  return `${neg ? "-" : ""}${intPart}.${fracPart}`;
}

function computeValuedAmount(
  baseUnitsStr: string,
  tokenDecimals: number,
  unitPriceScaled8: bigint
): bigint {
  const baseUnits = BigInt(baseUnitsStr);
  const denom = 10n ** BigInt(tokenDecimals);
  const numerator = baseUnits * unitPriceScaled8;
  // Half-up rounding
  return (numerator + denom / 2n) / denom;
}

/**
 * Builds a multi-currency payroll report client-side.
 * Combined totals are omitted (null) if ANY asset in `rows` lacks a valid valuation
 * or if valuations use mismatched currencies.
 */
export function buildPayrollReport(
  rows: PayrollAggregateRow[],
  valuations: AssetValuationInput[],
  generatedAt = new Date().toISOString()
): PayrollReport {
  const valMap = new Map<string, AssetValuationInput & { priceScaled: bigint }>();
  for (const v of valuations) {
    const priceScaled = parseDecimalToScaled(v.unitPrice, 8);
    if (
      priceScaled !== null &&
      v.currency.trim().length > 0 &&
      v.source.trim().length > 0 &&
      v.asOfDate.trim().length > 0
    ) {
      valMap.set(v.token, { ...v, priceScaled });
    }
  }

  const distinctTokens = [...new Set(rows.map((r) => r.token))].sort();
  const missingValuations = distinctTokens.filter((t) => !valMap.has(t));

  const currencies = new Set(
    distinctTokens.map((t) => valMap.get(t)?.currency.trim().toUpperCase()).filter(Boolean)
  );
  const allValuedSameCurrency =
    distinctTokens.length > 0 && missingValuations.length === 0 && currencies.size === 1;

  let totalFundedScaled = 0n;
  let totalClaimedScaled = 0n;
  let totalRefundedScaled = 0n;

  const entries: PayrollReportEntry[] = rows.map((row) => {
    const val = valMap.get(row.token);
    if (!val) {
      return {
        ...row,
        valued_currency: null,
        valued_funded: null,
        valued_claimed: null,
        valued_refunded: null,
        valuation_source: null,
        valuation_as_of_date: null,
      };
    }

    const vf = computeValuedAmount(row.funded, val.decimals, val.priceScaled);
    const vc = computeValuedAmount(row.claimed, val.decimals, val.priceScaled);
    const vr = computeValuedAmount(row.refunded, val.decimals, val.priceScaled);
    if (allValuedSameCurrency) {
      totalFundedScaled += vf;
      totalClaimedScaled += vc;
      totalRefundedScaled += vr;
    }

    return {
      ...row,
      valued_currency: val.currency.trim().toUpperCase(),
      valued_funded: formatScaled(vf, 8),
      valued_claimed: formatScaled(vc, 8),
      valued_refunded: formatScaled(vr, 8),
      valuation_source: val.source.trim(),
      valuation_as_of_date: val.asOfDate.trim(),
    };
  });

  const combined: CombinedValuationSummary | null = allValuedSameCurrency
    ? {
        currency: [...currencies][0]!,
        source_summary: distinctTokens
          .map((t) => `${t}:${valMap.get(t)!.source.trim()}`)
          .join("; "),
        as_of_date: distinctTokens
          .map((t) => valMap.get(t)!.asOfDate.trim())
          .sort()
          .pop()!,
        total_funded: formatScaled(totalFundedScaled, 8),
        total_claimed: formatScaled(totalClaimedScaled, 8),
        total_refunded: formatScaled(totalRefundedScaled, 8),
      }
    : null;

  return {
    schema_version: PAYROLL_REPORT_SCHEMA_VERSION,
    timezone: "UTC",
    generated_at: generatedAt,
    entries,
    combined,
    missing_valuations: missingValuations,
  };
}

export function serializePayrollReportJson(report: PayrollReport): string {
  return JSON.stringify(report, null, 2) + "\n";
}

export function parsePayrollReportJson(raw: string): PayrollReport {
  const parsed = JSON.parse(raw) as PayrollReport;
  if (parsed.schema_version !== PAYROLL_REPORT_SCHEMA_VERSION) {
    throw new Error(`Unsupported payroll report schema_version: ${parsed.schema_version}`);
  }
  if (!Array.isArray(parsed.entries)) {
    throw new Error("Invalid payroll report: entries must be an array.");
  }
  return parsed;
}

const CSV_COLUMNS = [
  "schema_version",
  "timezone",
  "token",
  "period",
  "period_start_ms",
  "period_end_ms",
  "period_start_utc",
  "period_end_utc",
  "funded",
  "claimed",
  "refunded",
  "streams_created",
  "valued_currency",
  "valued_funded",
  "valued_claimed",
  "valued_refunded",
  "valuation_source",
  "valuation_as_of_date",
] as const;

function escapeCsvCell(value: string | number | null): string {
  const s = value === null ? "" : String(value);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function serializePayrollReportCsv(report: PayrollReport): string {
  const lines: string[] = [CSV_COLUMNS.join(",")];
  for (const e of report.entries) {
    lines.push(
      [
        report.schema_version,
        report.timezone,
        e.token,
        e.period,
        e.period_start_ms,
        e.period_end_ms,
        e.period_start_utc,
        e.period_end_utc,
        e.funded,
        e.claimed,
        e.refunded,
        e.streams_created,
        e.valued_currency,
        e.valued_funded,
        e.valued_claimed,
        e.valued_refunded,
        e.valuation_source,
        e.valuation_as_of_date,
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  return lines.join("\n") + "\n";
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

export function parsePayrollReportCsv(raw: string): {
  schema_version: string;
  entries: PayrollReportEntry[];
} {
  const lines = raw.trim().split(/\r?\n/);
  if (lines.length === 0) {
    throw new Error("Empty CSV payroll report.");
  }
  const header = splitCsvLine(lines[0]);
  if (header.join(",") !== CSV_COLUMNS.join(",")) {
    throw new Error("Unexpected payroll report CSV header.");
  }

  let schemaVersion = PAYROLL_REPORT_SCHEMA_VERSION;
  const entries: PayrollReportEntry[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cols = splitCsvLine(lines[i]);
    if (cols.length !== CSV_COLUMNS.length) {
      throw new Error(`CSV row ${i} has ${cols.length} columns (expected ${CSV_COLUMNS.length}).`);
    }
    schemaVersion = cols[0];
    if (schemaVersion !== PAYROLL_REPORT_SCHEMA_VERSION) {
      throw new Error(`Unsupported payroll report schema_version: ${schemaVersion}`);
    }
    entries.push({
      token: cols[2],
      period: cols[3] as PayrollPeriod,
      period_start_ms: Number(cols[4]),
      period_end_ms: Number(cols[5]),
      period_start_utc: cols[6],
      period_end_utc: cols[7],
      timezone: "UTC",
      funded: cols[8],
      claimed: cols[9],
      refunded: cols[10],
      streams_created: cols[11],
      valued_currency: cols[12] || null,
      valued_funded: cols[13] || null,
      valued_claimed: cols[14] || null,
      valued_refunded: cols[15] || null,
      valuation_source: cols[16] || null,
      valuation_as_of_date: cols[17] || null,
    });
  }
  return { schema_version: schemaVersion, entries };
}
