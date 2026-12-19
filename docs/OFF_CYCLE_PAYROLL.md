# Off-Cycle Payroll Payments & Duplicate Protection (Issue #785)

## Lifecycle & Governance

- Every off-cycle payment requires a structured `reasonCode` (`bonus | correction | advance | termination | other`) and a mandatory `relatedPeriod` (`YYYY-MM`). Free-text-only payments are rejected.
- State machine: `draft -> approved -> executed | failed` with maker-checker enforcement (`approver !== requestedBy`).
- **Termination semantics**: Termination payouts require an explicit `finalAccrualRule` (`cancel_immediately` vs `run_to_end`).

## Duplicate Protection & Idempotent Execution

- Near-duplicates are fingerprinted over `(recipient, asset, amount, reasonCode, relatedPeriod)` within a configurable window (`warn` or `block` policy). Legitimate duplicate payments (e.g., two identical bonuses) require an audited approver override comment.
- Execution is strictly idempotent by `idempotencyKey`: retrying after an ambiguous network outcome never double-pays.

## Advance Recovery & Department Reporting

- Salary advances (`reasonCode: "advance"`) create an explicit recovery schedule across future periods. Deductions are shown transparently on payslips and never produce negative net pay (unrecovered balances roll forward to the next period).
- Executed off-cycle payments export directly into department actuals (`toDepartmentActuals`) and flag restatements when correcting an already-reported period.

- **Concurrent execution**: The idempotency key is reserved synchronously before any await, so two concurrent `execute()` calls with the same key pay exactly once; the second joins the in-flight execution and is reported deduplicated. Draft creation/approval is wired into the payroll planning panel; execution is not wired to a payment rail there.
