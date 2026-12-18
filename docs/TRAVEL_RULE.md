# Off-Chain Travel-Rule Metadata Exchange (#805)

## What This Feature Is (and Isn't)

- **It is a data-format aid only.** `frontend/lib/travel-rule.ts` provides a versioned JSON schema (`1.0.0`), field-level validation, and JSON export/import for operators who must exchange originator and beneficiary metadata with counterparties.
- **It is NOT legal or regulatory compliance.** StreamPay does not determine whether a transfer is subject to FATF Recommendation 16, FinCEN, MiCA/TFR, or any local travel-rule regime. Operators must consult their own compliance counsel.
- **No hard-coded jurisdiction.** Threshold checks (`shouldCollectTravelRuleData`) are strictly operator-configured (`enabled`, `threshold_amount`, optional `threshold_currency`). No jurisdiction or statutory threshold is hard-coded as authoritative.

## Data Minimization & Storage Boundary

- **Disabled by default:** No originator or beneficiary fields are collected unless the operator explicitly enables the feature in the UI (`TravelRulePanel`, mounted on the stream detail page `/stream/[id]` with the stream id, asset code, and available amount prefilled from real stream data; tx hash and party fields are operator-entered).
- **Zero on-chain storage:** Personal and institutional metadata is **never** written into Soroban transaction memos, contract call arguments, or emitted on-chain events.
- **Zero default server-side storage:** StreamPay does not persist travel-rule packets on its servers by default.
- **Reference-only binding:** Packets bind to a stream strictly by public reference (`stream_id` + `tx_hash`).

## Operator Channel & Encryption-in-Transit Responsibility

StreamPay exports a validated JSON packet locally in the browser. Transmission to a counterparty VASP, anchor, or payroll partner happens **outside** StreamPay through an operator-chosen channel.

Operators are solely responsible for:
1. **Encryption-in-transit** (e.g., mutual TLS, PGP/age encryption, SFTP, or a Travel Rule Protocol such as TRP/OpenVASP).
2. **Counterparty authentication** before transmitting PII.
3. **Retention and deletion** of exported packets in accordance with applicable privacy laws.

See [docs/PRIVACY.md](PRIVACY.md) for telemetry and identifier-handling rules.
