/**
 * Proof-of-payroll attestation CLI (#808).
 *
 * Usage:
 *   npm run attestation:commit -- <records.json> <period YYYY-MM> <asset> [recipient streamId]
 *
 * records.json is a JSON array of PayrollLeafRecord
 * ({period, asset, recipient, streamId, amount, status?}) exported from the
 * indexer. Prints the per-(period, asset) Merkle commitment; with a
 * recipient + streamId it also prints that recipient's inclusion proof
 * bundle (only their own leaf + sibling hashes) and verifies it offline.
 */
import { readFileSync } from "node:fs";
import {
  generateInclusionProof,
  generatePayrollCommitment,
  verifyInclusionProof,
  type PayrollLeafRecord,
} from "./payroll-attestation.ts";

const [file, period, asset, recipient, streamId] = process.argv.slice(2);
if (!file || !period || !asset) {
  console.error(
    "Usage: attestation:commit -- <records.json> <period YYYY-MM> <asset> [recipient streamId]",
  );
  process.exit(2);
}

const records = JSON.parse(readFileSync(file, "utf8")) as PayrollLeafRecord[];
if (!Array.isArray(records)) {
  console.error("records.json must be a JSON array of payroll leaf records.");
  process.exit(2);
}

const commitment = generatePayrollCommitment({ period, asset, records });
console.log(
  JSON.stringify(
    {
      version: commitment.version,
      period: commitment.period,
      asset: commitment.asset,
      includeCancelled: commitment.includeCancelled,
      leafCount: commitment.leafCount,
      totalAmount: commitment.totalAmount,
      merkleRoot: commitment.merkleRoot,
    },
    null,
    2,
  ),
);

if (recipient && streamId) {
  const proof = generateInclusionProof(commitment, { recipient, streamId });
  console.log(JSON.stringify(proof, null, 2));
  console.log(`inclusion proof verified: ${verifyInclusionProof(proof).valid}`);
}
