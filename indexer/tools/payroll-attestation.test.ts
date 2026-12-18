import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  generatePayrollCommitment,
  generateInclusionProof,
  verifyInclusionProof,
  type PayrollLeafRecord,
} from "./payroll-attestation.ts";

describe("Proof-of-Payroll Attestations (#808)", () => {
  const fixtureRecords: PayrollLeafRecord[] = [
    { period: "2026-06", asset: "USDC", recipient: "G_BOB", streamId: "s_2", amount: "2500000000", status: "claimed" },
    { period: "2026-06", asset: "USDC", recipient: "G_ALICE", streamId: "s_1", amount: "1000000000", status: "claimed" },
    // Duplicate recipient with a second stream in the same period
    { period: "2026-06", asset: "USDC", recipient: "G_ALICE", streamId: "s_3", amount: "500000000", status: "claimed" },
    // Cancelled stream excluded by default
    { period: "2026-06", asset: "USDC", recipient: "G_CAROL", streamId: "s_4", amount: "999999999", status: "cancelled" },
    // Different asset never mixed into USDC commitment
    { period: "2026-06", asset: "XLM", recipient: "G_ALICE", streamId: "s_5", amount: "300000000", status: "claimed" },
  ];

  it("generates deterministic Merkle root regardless of input order and verifies valid inclusion proofs", () => {
    const c1 = generatePayrollCommitment({ period: "2026-06", asset: "USDC", records: fixtureRecords });
    const c2 = generatePayrollCommitment({
      period: "2026-06",
      asset: "USDC",
      records: [...fixtureRecords].reverse(),
    });

    assert.equal(c1.merkleRoot, c2.merkleRoot, "regeneration yields identical root");
    assert.equal(c1.leafCount, 3, "cancelled stream and XLM record excluded");
    assert.equal(c1.totalAmount, "4000000000");

    const proofAlice1 = generateInclusionProof(c1, { recipient: "G_ALICE", streamId: "s_1" });
    const proofAlice3 = generateInclusionProof(c1, { recipient: "G_ALICE", streamId: "s_3" });
    assert.equal(verifyInclusionProof(proofAlice1, c1.merkleRoot).valid, true);
    assert.equal(verifyInclusionProof(proofAlice3, c1.merkleRoot).valid, true);

    // Proof reveals only verifier's own leaf (no other recipient addresses in bundle)
    assert.equal(JSON.stringify(proofAlice1).includes("G_BOB"), false);
  });

  it("rejects tampered amount/recipient and non-included records", () => {
    const commitment = generatePayrollCommitment({ period: "2026-06", asset: "USDC", records: fixtureRecords });
    const proof = generateInclusionProof(commitment, { recipient: "G_BOB", streamId: "s_2" });

    // Tampered amount fails verification
    const tamperedAmount = { ...proof, leaf: { ...proof.leaf, amount: "2500000001" } };
    assert.equal(verifyInclusionProof(tamperedAmount, commitment.merkleRoot).valid, false);

    // Tampered recipient fails verification
    const tamperedRecipient = { ...proof, leaf: { ...proof.leaf, recipient: "G_EVE" } };
    assert.equal(verifyInclusionProof(tamperedRecipient, commitment.merkleRoot).valid, false);

    // Non-included record cannot produce a proof
    assert.throws(() =>
      generateInclusionProof(commitment, { recipient: "G_CAROL", streamId: "s_4" }),
    );
  });

  it("handles single-leaf and empty payroll commitments deterministically", () => {
    const empty = generatePayrollCommitment({ period: "2026-07", asset: "USDC", records: [] });
    assert.equal(empty.leafCount, 0);
    assert.equal(empty.totalAmount, "0");
    assert.equal(empty.merkleRoot.length, 64);

    const single = generatePayrollCommitment({
      period: "2026-07",
      asset: "USDC",
      records: [{ period: "2026-07", asset: "USDC", recipient: "G_SOLO", streamId: "s_99", amount: "42" }],
    });
    assert.equal(single.leafCount, 1);
    const singleProof = generateInclusionProof(single, { recipient: "G_SOLO", streamId: "s_99" });
    assert.equal(singleProof.proof.length, 0);
    assert.equal(verifyInclusionProof(singleProof, single.merkleRoot).valid, true);
  });
});

