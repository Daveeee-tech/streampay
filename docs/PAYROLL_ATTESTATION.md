# Proof-of-Payroll Attestations (Issue #808)

## Commitment Specification (`v1.0.0`)

- **Placement**: Off-chain in `indexer/tools/payroll-attestation.ts` (zero changes to `contracts/streaming-payments`, preserving the 130,048 B core Wasm budget).
- **Per-asset isolation**: Commitments are scoped strictly to `(period, asset)`. Cross-asset amounts are never summed into a single leaf or root.
- **Leaf encoding**: `SHA-256("streampay:payroll-leaf:v1|" + period + "|" + asset + "|" + recipient + "|" + streamId + "|" + amountSmallestUnits)`.
- **Canonical ordering**: Leaves are sorted lexicographically by `(recipient, streamId, amount)` before tree construction so regenerating from the same indexed events always yields the identical root.
- **Cancelled stream rule**: Cancelled streams are excluded by default (`includeCancelled: false`); enabling inclusion is recorded explicitly in the commitment metadata.
- **Privacy**: An inclusion proof bundle reveals only the verifier's own leaf and sibling hashes — never any other recipient's address or salary.

## What This Attestation Proves — and Does NOT Prove

- **Proves**: That a specific `(period, asset, recipient, streamId, amount)` record is included in the operator's committed payroll set for that period and asset.
- **Does NOT prove**: Employment status, legal identity of the recipient address, tax withholding/remittance, or off-chain fiat payout settlement.

- **CLI**: `cd indexer && npm run attestation:commit -- <records.json> <period> <asset> [recipient streamId]` prints the commitment and, optionally, a verified inclusion proof for one recipient.
