# Department Budgets & Cost-Centre Variance Reporting (Issue #784)

## Policy Scope & Trust Model

- **Off-chain policy**: Budget caps, warn/block run-approval gates, and override audit logs are enforced in off-chain payroll approval workflows (`frontend/lib/payroll/department-budgets.ts`), **not** on-chain in `contracts/streaming-payments`.
- **Integer smallest units (`bigint`)**: Every budget, accrued, claimed, actual, forecast, and variance amount is computed in integer smallest units (`bigint`) end-to-end with zero JS `number` floating-point arithmetic.
- **No invented FX**: Budgets set in asset A and actuals in asset B are reported as distinct `(departmentId, asset)` rows.
- **Effective-dated history**: Reassignments effective in a future period (`effectiveFromPeriod`) never rewrite prior-period variance reports; deleted/merged departments remain reproducible.
- **Explicit unallocated bucket**: Streams/run lines without an effective allocation are reported under `UNALLOCATED` so `sum(department actuals) + unallocated === total payroll actuals` for every asset.
- **Single computation path for exports**: `exportVarianceReportCsv` and `exportVarianceReportJson` serialize the exact `DepartmentVarianceRow[]` produced for the UI dashboard.

- **UI wiring**: The payroll planning panel shows department cost from the saved roster for the current period, with per-department/asset budget inputs, variance, threshold alerts, and CSV/JSON export from the same computation path.
