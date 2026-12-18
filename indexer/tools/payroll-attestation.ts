/**
 * Proof-of-Payroll Attestations — Verifiable Period Payroll Commitments (Issue #808)
 *
 * Builds deterministic per-(period, asset) Merkle commitments over indexed
 * stream/claim payroll records and generates/verifies privacy-preserving
 * per-recipient inclusion proofs offline.
 *
 * Specification (v1):
 * - Leaf preimage: `streampay:payroll-leaf:v1|<period>|<asset>|<recipient>|<streamId>|<amountSmallestUnits>`
 * - Leaf hash:     `SHA-256(leafPreimage)` (32-byte hex)
 * - Leaf ordering: lexicographical sort by `(recipient, streamId, amountSmallestUnits)` before hashing
 * - Internal node: `SHA-256("streampay:payroll-node:v1|" + leftHex + "|" + rightHex)`
 * - Odd layer:     last node duplicated (`hashNode(x, x)`)
 * - Empty set:     `SHA-256("streampay:payroll-empty:v1|" + period + "|" + asset)`
 * - Cross-asset:   NEVER summed into one leaf; each asset has its own commitment root.
 * - Cancelled rule: excluded by default (`includeCancelled: false`); only settled/claimed
 *   amounts are committed unless explicitly enabled and recorded in the bundle metadata.
 */

import { createHash } from "node:crypto";

export const PAYROLL_ATTESTATION_VERSION = "1.0.0";

export interface PayrollLeafRecord {
  period: string;
  asset: string;
  recipient: string;
  streamId: string;
  /** Integer smallest units as decimal string (bigint). */
  amount: string;
  status?: "claimed" | "active" | "cancelled";
}

export interface PayrollCommitment {
  version: string;
  period: string;
  asset: string;
  includeCancelled: boolean;
  leafCount: number;
  totalAmount: string;
  merkleRoot: string;
  leaves: PayrollLeafRecord[];
  leafHashes: string[];
}

export interface MerkleProofStep {
  position: "left" | "right";
  hash: string;
}

export interface PayrollInclusionProofBundle {
  version: string;
  period: string;
  asset: string;
  merkleRoot: string;
  leaf: PayrollLeafRecord;
  leafHash: string;
  proof: MerkleProofStep[];
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function hashPayrollLeaf(leaf: PayrollLeafRecord): string {
  if (!/^\d+$/.test(leaf.amount)) {
    throw new Error(`Invalid integer smallest-units amount '${leaf.amount}' for stream ${leaf.streamId}`);
  }
  const preimage = [
    "streampay:payroll-leaf:v1",
    leaf.period.trim(),
    leaf.asset.trim().toUpperCase(),
    leaf.recipient.trim(),
    leaf.streamId.trim(),
    leaf.amount.trim(),
  ].join("|");
  return sha256Hex(preimage);
}

export function hashMerkleNode(leftHex: string, rightHex: string): string {
  return sha256Hex(`streampay:payroll-node:v1|${leftHex}|${rightHex}`);
}

export function hashEmptyCommitment(period: string, asset: string): string {
  return sha256Hex(`streampay:payroll-empty:v1|${period.trim()}|${asset.trim().toUpperCase()}`);
}

function canonicalSortLeaves(leaves: PayrollLeafRecord[]): PayrollLeafRecord[] {
  return [...leaves].sort((a, b) => {
    if (a.recipient !== b.recipient) return a.recipient.localeCompare(b.recipient);
    if (a.streamId !== b.streamId) return a.streamId.localeCompare(b.streamId);
    return BigInt(a.amount) < BigInt(b.amount) ? -1 : BigInt(a.amount) > BigInt(b.amount) ? 1 : 0;
  });
}

function buildMerkleLayers(leafHashes: string[]): string[][] {
  const layers: string[][] = [leafHashes];
  let current = leafHashes;
  while (current.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i];
      const right = i + 1 < current.length ? current[i + 1] : current[i];
      next.push(hashMerkleNode(left, right));
    }
    layers.push(next);
    current = next;
  }
  return layers;
}

/**
 * Generates a deterministic Merkle commitment for a single (period, asset) payroll slice.
 */
export function generatePayrollCommitment(params: {
  period: string;
  asset: string;
  records: readonly PayrollLeafRecord[];
  includeCancelled?: boolean;
}): PayrollCommitment {
  const period = params.period.trim();
  const asset = params.asset.trim().toUpperCase();
  const includeCancelled = params.includeCancelled ?? false;

  const filtered = params.records
    .filter((r) => {
      if (r.period.trim() !== period) return false;
      if (r.asset.trim().toUpperCase() !== asset) return false;
      if (!includeCancelled && r.status === "cancelled") return false;
      return true;
    })
    .map((r) => ({
      period,
      asset,
      recipient: r.recipient.trim(),
      streamId: r.streamId.trim(),
      amount: r.amount.trim(),
      status: r.status,
    }));

  const sorted = canonicalSortLeaves(filtered);
  let total = 0n;
  for (const r of sorted) {
    total += BigInt(r.amount);
  }

  if (sorted.length === 0) {
    return {
      version: PAYROLL_ATTESTATION_VERSION,
      period,
      asset,
      includeCancelled,
      leafCount: 0,
      totalAmount: "0",
      merkleRoot: hashEmptyCommitment(period, asset),
      leaves: [],
      leafHashes: [],
    };
  }

  const leafHashes = sorted.map(hashPayrollLeaf);
  const layers = buildMerkleLayers(leafHashes);
  const merkleRoot = layers[layers.length - 1][0];

  return {
    version: PAYROLL_ATTESTATION_VERSION,
    period,
    asset,
    includeCancelled,
    leafCount: sorted.length,
    totalAmount: total.toString(),
    merkleRoot,
    leaves: sorted,
    leafHashes,
  };
}

/**
 * Generates a privacy-preserving inclusion proof bundle for a single leaf (recipient + streamId).
 * Reveals ONLY the verifier's own leaf and sibling hashes — never other recipients' records.
 */
export function generateInclusionProof(
  commitment: PayrollCommitment,
  target: { recipient: string; streamId: string },
): PayrollInclusionProofBundle {
  const index = commitment.leaves.findIndex(
    (l) => l.recipient === target.recipient.trim() && l.streamId === target.streamId.trim(),
  );
  if (index === -1) {
    throw new Error(
      `Record (recipient=${target.recipient}, streamId=${target.streamId}) is not included in commitment ${commitment.merkleRoot}.`,
    );
  }

  const layers = buildMerkleLayers(commitment.leafHashes);
  const proof: MerkleProofStep[] = [];
  let idx = index;

  for (let level = 0; level < layers.length - 1; level++) {
    const layer = layers[level];
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : idx + 1;
    const siblingHash = siblingIdx < layer.length ? layer[siblingIdx] : layer[idx];
    proof.push({
      position: isRight ? "left" : "right",
      hash: siblingHash,
    });
    idx = Math.floor(idx / 2);
  }

  return {
    version: commitment.version,
    period: commitment.period,
    asset: commitment.asset,
    merkleRoot: commitment.merkleRoot,
    leaf: commitment.leaves[index],
    leafHash: commitment.leafHashes[index],
    proof,
  };
}

/**
 * Standalone offline verifier for a PayrollInclusionProofBundle.
 * Recomputes the leaf hash from `bundle.leaf` (never trusting `bundle.leafHash`)
 * and folds sibling hashes up to `expectedRoot`.
 */
export function verifyInclusionProof(
  bundle: PayrollInclusionProofBundle,
  expectedRoot: string = bundle.merkleRoot,
): { valid: boolean; reason?: string } {
  try {
    if (bundle.leaf.period.trim() !== bundle.period.trim()) {
      return { valid: false, reason: "Leaf period does not match commitment period." };
    }
    if (bundle.leaf.asset.trim().toUpperCase() !== bundle.asset.trim().toUpperCase()) {
      return { valid: false, reason: "Leaf asset does not match commitment asset." };
    }

    const computedLeafHash = hashPayrollLeaf(bundle.leaf);
    if (computedLeafHash !== bundle.leafHash) {
      return { valid: false, reason: "Leaf hash mismatch (leaf data was altered)." };
    }

    let current = computedLeafHash;
    for (const step of bundle.proof) {
      current =
        step.position === "left"
          ? hashMerkleNode(step.hash, current)
          : hashMerkleNode(current, step.hash);
    }

    if (current !== expectedRoot) {
      return { valid: false, reason: "Recomputed Merkle root does not match expected root." };
    }

    return { valid: true };
  } catch (err: unknown) {
    return { valid: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

