import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPayrollReport,
  parsePayrollReportCsv,
  parsePayrollReportJson,
  serializePayrollReportCsv,
  serializePayrollReportJson,
  PAYROLL_REPORT_SCHEMA_VERSION,
  type PayrollAggregateRow,
} from "./payroll-report.ts";

const FIXTURE_ROWS: PayrollAggregateRow[] = [
  {
    token: "USDC",
    period: "month",
    period_start_ms: Date.UTC(2026, 0, 1),
    period_end_ms: Date.UTC(2026, 1, 1),
    period_start_utc: "2026-01-01T00:00:00.000Z",
    period_end_utc: "2026-02-01T00:00:00.000Z",
    timezone: "UTC",
    funded: "100000000", // 10.0000000 USDC (7 decimals)
    claimed: "40000000",
    refunded: "0",
    streams_created: "2",
  },
  {
    token: "XLM",
    period: "month",
    period_start_ms: Date.UTC(2026, 0, 1),
    period_end_ms: Date.UTC(2026, 1, 1),
    period_start_utc: "2026-01-01T00:00:00.000Z",
    period_end_utc: "2026-02-01T00:00:00.000Z",
    timezone: "UTC",
    funded: "500000000", // 50.0000000 XLM
    claimed: "200000000",
    refunded: "50000000",
    streams_created: "1",
  },
  {
    token: "USDC",
    period: "month",
    period_start_ms: Date.UTC(2026, 1, 1),
    period_end_ms: Date.UTC(2026, 2, 1),
    period_start_utc: "2026-02-01T00:00:00.000Z",
    period_end_utc: "2026-03-01T00:00:00.000Z",
    timezone: "UTC",
    funded: "200000000",
    claimed: "100000000",
    refunded: "0",
    streams_created: "1",
  },
  {
    token: "XLM",
    period: "month",
    period_start_ms: Date.UTC(2026, 2, 1),
    period_end_ms: Date.UTC(2026, 3, 1),
    period_start_utc: "2026-03-01T00:00:00.000Z",
    period_end_utc: "2026-04-01T00:00:00.000Z",
    timezone: "UTC",
    funded: "100000000",
    claimed: "100000000",
    refunded: "0",
    streams_created: "1",
  },
];

describe("payroll-report (#802)", () => {
  it("blocks combined total when one asset is missing valuation, while keeping per-asset report", () => {
    const report = buildPayrollReport(FIXTURE_ROWS, [
      {
        token: "USDC",
        currency: "USD",
        unitPrice: "1.00",
        decimals: 7,
        source: "Circle",
        asOfDate: "2026-03-31",
      },
    ]);

    assert.equal(report.schema_version, PAYROLL_REPORT_SCHEMA_VERSION);
    assert.equal(report.entries.length, 4);
    assert.equal(report.combined, null);
    assert.deepEqual(report.missing_valuations, ["XLM"]);
    assert.equal(report.entries[0].valued_funded, "10.00000000");
    assert.equal(report.entries[1].valued_funded, null);
  });

  it("computes combined total when all assets are valued in the same currency and round-trips CSV/JSON", () => {
    const report = buildPayrollReport(
      FIXTURE_ROWS,
      [
        {
          token: "USDC",
          currency: "USD",
          unitPrice: "1.00",
          decimals: 7,
          source: "Circle",
          asOfDate: "2026-03-31",
        },
        {
          token: "XLM",
          currency: "USD",
          unitPrice: "0.20",
          decimals: 7,
          source: "CoinGecko",
          asOfDate: "2026-03-31",
        },
      ],
      "2026-04-01T00:00:00.000Z"
    );

    assert.ok(report.combined !== null);
    assert.equal(report.combined.currency, "USD");
    // USDC funded: 10 + 20 = 30 USD; XLM funded: (50 + 10) * 0.20 = 12 USD -> 42.00000000
    assert.equal(report.combined.total_funded, "42.00000000");

    const jsonRoundTrip = parsePayrollReportJson(serializePayrollReportJson(report));
    assert.deepEqual(jsonRoundTrip, report);

    const csvRoundTrip = parsePayrollReportCsv(serializePayrollReportCsv(report));
    assert.equal(csvRoundTrip.schema_version, PAYROLL_REPORT_SCHEMA_VERSION);
    assert.deepEqual(csvRoundTrip.entries, report.entries);
  });
});
