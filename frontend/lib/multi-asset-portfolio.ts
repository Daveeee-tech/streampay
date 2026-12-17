import { MAX_DURATION_SECONDS } from "./protocol-limits.ts";
import { StrKey } from "@stellar/stellar-sdk";

/**
 * Multi-asset portfolio streams (#796): coordinated streams in different
 * allowlisted assets under one shared label. Each leg is its own onchain
 * stream; the grouping is offchain metadata only. Pure and deterministic:
 * legs are planned against caller-supplied preflight facts, amounts are
 * bigint smallest units, and totals are never summed across assets — the
 * only cross-asset figure is {@link combinedValuation} from user rates.
 */

export interface PortfolioLegInput {
  assetId: string; assetCode?: string; recipient: string;
  deposit: bigint; // smallest units
  durationSeconds: bigint;
  startTime?: bigint; // unix seconds; omitted = start on create
}

/** Per-asset preflight facts keyed by assetId. `null` = unverified, always blocks. */
export interface AssetPreflight {
  assetAllowed: boolean | null; balance: bigint | null; trustline: boolean | null;
  policyOk?: boolean | null; policyError?: string;
}

export type LegErrorCode =
  | "invalid-asset" | "invalid-recipient" | "invalid-deposit" | "invalid-duration"
  | "invalid-start-time" | "duplicate-asset" | "preflight-missing"
  | "asset-not-allowlisted" | "allowlist-unknown" | "insufficient-balance"
  | "balance-unknown" | "missing-trustline" | "trustline-unknown" | "policy-rejected";

export interface LegError { code: LegErrorCode; message: string }

export interface PlannedLeg {
  sourceIndices: number[]; // input indices; >1 when duplicates merged
  assetId: string; assetCode?: string; recipient: string;
  deposit: bigint; durationSeconds: bigint; startTime?: bigint;
  status: "ready" | "failed" | "excluded"; errors: LegError[];
}

export interface PortfolioPlan {
  label: string; legs: PlannedLeg[];
  executableLegs: PlannedLeg[]; // empty while blocked, even if some legs ready
  excludedLegs: PlannedLeg[]; // explicitly excluded failures, never silently dropped
  totalsByAsset: Record<string, bigint>; // ready legs only, per asset
  canProceed: boolean;
  onLegFailure: "block-all" | "exclude-failed";
  duplicateAsset: "reject" | "merge" | "allow";
}

export interface PlanMultiAssetPortfolioInput {
  label: string; legs: PortfolioLegInput[];
  preflight: Record<string, AssetPreflight>;
  onLegFailure: PortfolioPlan["onLegFailure"];
  duplicateAsset: PortfolioPlan["duplicateAsset"];
}

const fail = (leg: PlannedLeg, code: LegErrorCode, message: string) =>
  leg.errors.push({ code, message });
const nameOf = (leg: PlannedLeg) => leg.assetCode ?? leg.assetId;

function validateLeg(leg: PlannedLeg, pre: AssetPreflight | undefined, assetTotal: bigint): void {
  const name = nameOf(leg);
  if (!leg.assetId) fail(leg, "invalid-asset", "Choose an asset for this leg.");
  if (!leg.recipient) fail(leg, "invalid-recipient", `Enter a recipient for the ${name} leg.`);
  else if (!StrKey.isValidEd25519PublicKey(leg.recipient) && !StrKey.isValidContract(leg.recipient))
    fail(leg, "invalid-recipient", `Recipient for the ${name} leg is not a valid Stellar G…/C… address (checksum checked).`);
  if (leg.deposit <= 0n) fail(leg, "invalid-deposit", `Deposit for ${name} must be greater than zero.`);
  if (leg.durationSeconds <= 0n || leg.durationSeconds > BigInt(MAX_DURATION_SECONDS))
    fail(leg, "invalid-duration", `Duration for ${name} must be between 1 second and 100 years.`);
  if (leg.startTime !== undefined && leg.startTime < 0n)
    fail(leg, "invalid-start-time", `Start time for ${name} cannot be negative.`);
  if (!leg.assetId) return;
  if (!pre) {
    fail(leg, "preflight-missing", `No preflight result for ${name}; re-run checks before creating.`);
    return;
  }
  if (pre.assetAllowed !== true && pre.assetAllowed !== false)
    fail(leg, "allowlist-unknown", `Could not verify ${name} against the allowlist; retry preflight.`);
  else if (pre.assetAllowed === false)
    fail(leg, "asset-not-allowlisted", `${name} is not on the allowlist (it may have been delisted); remove this leg or pick another asset.`);
  if (pre.trustline !== true && pre.trustline !== false)
    fail(leg, "trustline-unknown", `Could not verify the ${name} trustline; retry preflight.`);
  else if (pre.trustline === false)
    fail(leg, "missing-trustline", `No trustline for ${name}; add one before creating this leg.`);
  if (typeof pre.balance !== "bigint")
    fail(leg, "balance-unknown", `Could not read the ${name} balance; retry preflight.`);
  else if (pre.balance < assetTotal)
    fail(leg, "insufficient-balance", `Insufficient ${name} balance: need ${assetTotal} across all ${name} legs, have ${pre.balance} (short ${assetTotal - pre.balance}) smallest units.`);
  if (pre.policyOk === false || pre.policyError)
    fail(leg, "policy-rejected", pre.policyError ?? `${name} leg rejected by policy checks.`);
  else if (pre.policyOk !== undefined && pre.policyOk !== true)
    fail(leg, "policy-rejected", `Could not verify policy for ${name}; retry preflight.`);
}

/**
 * Plans a portfolio. Duplicate assets are rejected (every leg sharing the
 * asset is flagged), merged (matching recipient, duration and start time,
 * deposits summed), or allowed as separate legs (payroll: same asset to
 * different recipients). Balance is always checked against the summed
 * deposit per asset, never leg-by-leg. A
 * failing leg blocks everything (`block-all`) or is explicitly excluded
 * (`exclude-failed`). Throws on empty label or no legs.
 */
export function planMultiAssetPortfolio(input: PlanMultiAssetPortfolioInput): PortfolioPlan {
  const label = input.label.trim();
  if (!label) throw new Error("Portfolio label is required.");
  if (input.legs.length === 0) throw new Error("Add at least one portfolio leg.");

  let legs: PlannedLeg[] = input.legs.map((leg, index) => ({
    sourceIndices: [index], assetId: leg.assetId.trim(),
    assetCode: leg.assetCode?.trim() || undefined, recipient: leg.recipient.trim(),
    deposit: leg.deposit, durationSeconds: leg.durationSeconds, startTime: leg.startTime,
    status: "ready", errors: [],
  }));
  const byAsset = new Map<string, PlannedLeg[]>();
  for (const leg of legs)
    if (leg.assetId) byAsset.set(leg.assetId, [...(byAsset.get(leg.assetId) ?? []), leg]);

  if (input.duplicateAsset === "reject") {
    for (const group of byAsset.values())
      if (group.length > 1)
        for (const leg of group)
          fail(leg, "duplicate-asset", `${nameOf(leg)} appears ${group.length} times; keep one leg per asset or switch duplicate handling to merge.`);
  } else if (input.duplicateAsset === "merge") {
    const merged: PlannedLeg[] = [];
    for (const leg of legs) {
      const group = leg.assetId ? byAsset.get(leg.assetId)! : [leg];
      if (group.length < 2) { merged.push(leg); continue; }
      if (group[0] !== leg) continue; // folded into the first leg
      const first = group[0];
      const mergeable = group.every((o) => o.recipient === first.recipient &&
        o.durationSeconds === first.durationSeconds && o.startTime === first.startTime);
      if (!mergeable) {
        for (const other of group)
          fail(other, "duplicate-asset", `${nameOf(first)} legs cannot merge: recipient, duration and start time must match. Align them or keep one leg.`);
        merged.push(...group);
      } else {
        merged.push({ ...first, errors: [],
          sourceIndices: group.flatMap((o) => o.sourceIndices),
          deposit: group.reduce((sum, o) => sum + o.deposit, 0n) });
      }
    }
    legs = merged;
  }

  const assetTotals = new Map<string, bigint>();
  for (const leg of legs)
    if (leg.assetId && leg.deposit > 0n)
      assetTotals.set(leg.assetId, (assetTotals.get(leg.assetId) ?? 0n) + leg.deposit);
  for (const leg of legs) {
    validateLeg(leg, Object.hasOwn(input.preflight, leg.assetId) ? input.preflight[leg.assetId] : undefined,
      assetTotals.get(leg.assetId) ?? leg.deposit);
    leg.status = leg.errors.length > 0 ? "failed" : "ready";
  }
  const failed = legs.filter((leg) => leg.status === "failed");
  const ready = legs.filter((leg) => leg.status === "ready");
  const blocked = failed.length > 0 && input.onLegFailure === "block-all";
  const excludedLegs = blocked ? [] : failed;
  for (const leg of excludedLegs) leg.status = "excluded";
  const totalsMap = new Map<string, bigint>();
  for (const leg of ready)
    totalsMap.set(leg.assetId, (totalsMap.get(leg.assetId) ?? 0n) + leg.deposit);
  const totalsByAsset: Record<string, bigint> = Object.fromEntries(totalsMap);
  return { label, legs, executableLegs: blocked ? [] : ready, excludedLegs, totalsByAsset,
    canProceed: !blocked && ready.length > 0,
    onLegFailure: input.onLegFailure, duplicateAsset: input.duplicateAsset };
}

// --- Offchain grouping metadata (versioned schema) -------------------------

export interface PortfolioMetadataLeg {
  assetId: string; assetCode?: string; recipient: string;
  deposit: string; durationSeconds: string; startTime?: string; // decimal bigint strings
  streamId?: string; // onchain id once created; absent for planned/excluded legs
}

export interface PortfolioMetadata {
  version: 1; id: string; label: string;
  createdAt: string; // ISO-8601, caller-supplied to stay deterministic
  legs: PortfolioMetadataLeg[];
}

export class PortfolioMetadataError extends Error {
  readonly code: "malformed-json" | "invalid-schema" | "unsupported-version";
  constructor(code: PortfolioMetadataError["code"], message: string) {
    super(message);
    this.name = "PortfolioMetadataError";
    this.code = code;
  }
}

export function createPortfolioMetadata(input: {
  id: string; label: string; createdAt: string;
  legs: Array<PortfolioLegInput & { streamId?: string }>;
}): PortfolioMetadata {
  return validateMetadata({
    version: 1, id: input.id, label: input.label, createdAt: input.createdAt,
    legs: input.legs.map((leg) => ({
      assetId: leg.assetId, assetCode: leg.assetCode, recipient: leg.recipient,
      deposit: leg.deposit.toString(), durationSeconds: leg.durationSeconds.toString(),
      startTime: leg.startTime?.toString(), streamId: leg.streamId,
    })),
  });
}

export const serializePortfolioMetadata = (metadata: PortfolioMetadata): string =>
  JSON.stringify(validateMetadata(metadata));

export function deserializePortfolioMetadata(json: string): PortfolioMetadata {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch {
    throw new PortfolioMetadataError("malformed-json", "Stored portfolio metadata is not valid JSON.");
  }
  return validateMetadata(parsed);
}

function validateMetadata(value: unknown): PortfolioMetadata {
  const invalid = (message: string): never => {
    throw new PortfolioMetadataError("invalid-schema", `Invalid portfolio metadata: ${message}`);
  };
  if (typeof value !== "object" || value === null) invalid("expected an object.");
  const meta = value as Record<string, unknown>;
  if (typeof meta.version === "number" && meta.version > 1)
    throw new PortfolioMetadataError("unsupported-version",
      `Portfolio metadata version ${meta.version} is newer than supported version 1; upgrade the app to read it.`);
  if (meta.version !== 1) invalid("version must be 1.");
  const topText = (field: string): string => {
    const v = meta[field];
    if (typeof v !== "string" || !v.trim()) invalid(`${field} must be a non-empty string.`);
    return (v as string).trim();
  };
  const createdAt = topText("createdAt");
  if (Number.isNaN(Date.parse(createdAt))) invalid("createdAt must be an ISO-8601 date string.");
  if (!Array.isArray(meta.legs) || meta.legs.length === 0) invalid("legs must be a non-empty array.");

  const legs = (meta.legs as unknown[]).map((raw, index) => {
    if (typeof raw !== "object" || raw === null) invalid(`legs[${index}] must be an object.`);
    const leg = raw as Record<string, unknown>;
    const text = (field: string, required: boolean): string | undefined => {
      const v = leg[field];
      if (v === undefined && !required) return undefined;
      if (typeof v !== "string" || !v.trim()) invalid(`legs[${index}].${field} must be a non-empty string.`);
      return (v as string).trim();
    };
    const amount = (field: string, required: boolean): string | undefined => {
      const v = text(field, required);
      if (v !== undefined && (!/^\d+$/.test(v) || (required && BigInt(v) <= 0n)))
        invalid(`legs[${index}].${field} must be a positive whole number string.`);
      return v;
    };
    return { assetId: text("assetId", true)!, assetCode: text("assetCode", false),
      recipient: text("recipient", true)!, deposit: amount("deposit", true)!,
      durationSeconds: amount("durationSeconds", true)!,
      startTime: amount("startTime", false), streamId: text("streamId", false) };
  });
  return { version: 1, id: topText("id"), label: topText("label"), createdAt, legs };
}

// --- Reload: reconstruct grouping from metadata + onchain state ------------

export interface OnchainStream {
  id: string; assetId: string; recipient: string; deposit: bigint; status: string;
}

export interface ReconstructedLeg {
  metadataLeg: PortfolioMetadataLeg; stream?: OnchainStream;
  state: "matched" | "missing-onchain" | "not-created" | "mismatch"; issues: string[];
}

export interface ReconstructedPortfolio {
  id: string; label: string; createdAt: string; version: 1;
  legs: ReconstructedLeg[]; matchedCount: number; missingCount: number;
  totalsByAsset: Record<string, bigint>; // streams found onchain, by onchain assetId
}

/**
 * Matches stored legs to onchain streams by streamId. No streamId (planned
 * or explicitly excluded) is `not-created`; an unknown streamId is
 * `missing-onchain`; asset/recipient/deposit disagreement is `mismatch`.
 * Every metadata leg appears in the result — nothing is silently dropped.
 */
export function reconstructPortfolio(
  metadata: PortfolioMetadata, onchainStreams: OnchainStream[]
): ReconstructedPortfolio {
  const byId = new Map(onchainStreams.map((stream) => [stream.id, stream]));
  const claimed = new Set<string>();
  const totalsMap = new Map<string, bigint>();
  const legs = metadata.legs.map((metadataLeg): ReconstructedLeg => {
    if (!metadataLeg.streamId)
      return { metadataLeg, state: "not-created", issues: ["No onchain stream was created for this leg."] };
    const stream = byId.get(metadataLeg.streamId);
    if (!stream)
      return { metadataLeg, state: "missing-onchain",
        issues: [`Stream ${metadataLeg.streamId} was not found onchain; it may have been archived or never submitted.`] };
    const issues: string[] = [];
    if (claimed.has(stream.id)) issues.push(`Stream ${stream.id} is claimed by more than one leg.`);
    claimed.add(stream.id);
    if (stream.assetId !== metadataLeg.assetId)
      issues.push(`Asset mismatch: metadata ${metadataLeg.assetId}, onchain ${stream.assetId}.`);
    if (stream.recipient !== metadataLeg.recipient)
      issues.push(`Recipient mismatch: metadata ${metadataLeg.recipient}, onchain ${stream.recipient}.`);
    if (stream.deposit !== BigInt(metadataLeg.deposit))
      issues.push(`Deposit mismatch: metadata ${metadataLeg.deposit}, onchain ${stream.deposit}.`);
    totalsMap.set(stream.assetId, (totalsMap.get(stream.assetId) ?? 0n) + stream.deposit);
    return { metadataLeg, stream, state: issues.length > 0 ? "mismatch" : "matched", issues };
  });
  return { id: metadata.id, label: metadata.label, createdAt: metadata.createdAt, version: 1, legs,
    matchedCount: legs.filter((leg) => leg.state === "matched").length,
    missingCount: legs.filter((leg) => leg.state === "missing-onchain").length,
    totalsByAsset: Object.fromEntries(totalsMap) };
}

// --- Optional combined valuation (user-supplied rates only) ----------------

/**
 * Exact bigint ratio so no float touches money: 1 smallest unit of the asset
 * is worth numerator/denominator smallest units of `quoteAsset`. The user
 * owns decimal scaling between assets; per-asset values truncate toward zero.
 */
export interface UserRate { numerator: bigint; denominator: bigint; quoteAsset: string }

export interface CombinedValuation {
  amount: bigint; quoteAsset: string; source: "user-supplied";
  label: string; perAsset: Record<string, bigint>;
}

/**
 * Null without rates — per-asset totals must not be summed into a combined
 * figure without them. Throws on partial, inconsistent or non-positive
 * rates so a combined figure is never silently understated.
 */
export function combinedValuation(
  totalsByAsset: Record<string, bigint>, userRates?: Record<string, UserRate>
): CombinedValuation | null {
  if (!userRates || Object.keys(userRates).length === 0) return null;
  const assetIds = Object.keys(totalsByAsset);
  const missing = assetIds.filter((assetId) => !Object.hasOwn(userRates, assetId) || !userRates[assetId]);
  if (missing.length > 0) throw new Error(`Missing user-supplied rate for: ${missing.join(", ")}.`);
  const quoteAssets = new Set(assetIds.map((assetId) => userRates[assetId].quoteAsset));
  if (quoteAssets.size > 1) throw new Error("User-supplied rates must all quote the same asset.");
  const quoteAsset = [...quoteAssets][0] ?? Object.values(userRates)[0].quoteAsset;
  const perAssetMap = new Map<string, bigint>();
  let amount = 0n;
  for (const assetId of assetIds) {
    const rate = userRates[assetId];
    if (rate.numerator <= 0n || rate.denominator <= 0n)
      throw new Error(`User-supplied rate for ${assetId} must be positive.`);
    const value = (totalsByAsset[assetId] * rate.numerator) / rate.denominator;
    perAssetMap.set(assetId, value);
    amount += value;
  }
  return { amount, quoteAsset, source: "user-supplied", perAsset: Object.fromEntries(perAssetMap),
    label: `User-supplied valuation in ${quoteAsset} (not a market price)` };
}
