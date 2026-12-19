# Multi-Currency Payroll Reporting (#802)

StreamPay's payroll reporting provides per-asset, per-period totals (`funded`, `claimed`, `refunded`, `streams_created`) without ever summing across distinct assets on the server.

## Server-Side Aggregation (`GET /api/analytics/payroll-report`)

- **Source**: Aggregates `analytics_accrual_buckets` grouped by `(token, period_start_ms)`.
- **Clock & Boundaries**: Ledger timestamps (`event_ms`) are the authoritative clock. Period boundaries (`day`, `week`, `month`) are computed strictly in **UTC** (`timezone: "UTC"`).
- **Exact Precision**: All amounts are accumulated in `BigInt` base units and serialized as decimal `TEXT` strings. Distinct assets are never summed server-side.

## Client-Side Valuation & Export (`frontend/lib/payroll-report.ts`)

- **Schema Version**: `1.0.0` (`PAYROLL_REPORT_SCHEMA_VERSION`).
- **User-Supplied Valuation**: Users supply per-asset `unitPrice`, `currency`, `source`, and `asOfDate` locally in the browser. Valuations are never POSTed to any server.
- **Combined Totals**: Combined `total_funded`, `total_claimed`, and `total_refunded` are computed (half-up to 8 decimal places) **only** when every asset in the report has a valid valuation in the same currency. Missing valuation for any asset blocks the combined total while preserving the per-asset report.
- **Export Formats**: Both JSON (`serializePayrollReportJson` / `parsePayrollReportJson`) and RFC-4180 CSV (`serializePayrollReportCsv` / `parsePayrollReportCsv`) are generated client-side and round-trip losslessly.
