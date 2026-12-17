import { describe, expect, it } from "vitest";
import {
  combinedValuation, createPortfolioMetadata, deserializePortfolioMetadata,
  planMultiAssetPortfolio, PortfolioMetadataError, reconstructPortfolio,
  serializePortfolioMetadata, type AssetPreflight, type PortfolioLegInput,
} from "./multi-asset-portfolio.ts";

const RECIPIENT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const OTHER = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57"; // valid checksum
const DAY = 86_400n;
const ok = (balance: bigint): AssetPreflight =>
  ({ assetAllowed: true, balance, trustline: true, policyOk: true });

const legs: PortfolioLegInput[] = [
  { assetId: "native", assetCode: "XLM", recipient: RECIPIENT, deposit: 500n, durationSeconds: 30n * DAY },
  { assetId: "USDC:issuer", assetCode: "USDC", recipient: RECIPIENT, deposit: 1_200n, durationSeconds: 30n * DAY },
  { assetId: "EURC:issuer", assetCode: "EURC", recipient: OTHER, deposit: 900n, durationSeconds: 14n * DAY, startTime: 1_800_000_000n },
];
const preflight = { native: ok(10_000n), "USDC:issuer": ok(10_000n), "EURC:issuer": ok(10_000n) };
const plan = (over: Partial<Parameters<typeof planMultiAssetPortfolio>[0]> = {}) =>
  planMultiAssetPortfolio({ label: "December payroll", legs, preflight,
    onLegFailure: "block-all", duplicateAsset: "reject", ...over });

describe("planMultiAssetPortfolio", () => {
  it("plans three coordinated streams with per-asset totals, never summed", () => {
    const result = plan({ label: " December payroll " });
    expect(result.label).toBe("December payroll");
    expect(result.canProceed).toBe(true);
    expect(result.excludedLegs).toEqual([]);
    expect(result.executableLegs.map((l) => [l.assetId, l.recipient, l.deposit, l.durationSeconds])).toEqual([
      ["native", RECIPIENT, 500n, 30n * DAY],
      ["USDC:issuer", RECIPIENT, 1_200n, 30n * DAY],
      ["EURC:issuer", OTHER, 900n, 14n * DAY],
    ]);
    expect(result.executableLegs[2].startTime).toBe(1_800_000_000n);
    expect(result.totalsByAsset).toEqual({ native: 500n, "USDC:issuer": 1_200n, "EURC:issuer": 900n });
  });

  it("blocks everything when a leg fails under block-all", () => {
    const result = plan({ preflight: { ...preflight, "USDC:issuer": ok(1_000n) } });
    expect(result.canProceed).toBe(false);
    expect(result.executableLegs).toEqual([]);
    expect(result.excludedLegs).toEqual([]);
    const failed = result.legs.find((l) => l.assetId === "USDC:issuer");
    expect(failed?.status).toBe("failed");
    expect(failed?.errors.map((e) => e.code)).toEqual(["insufficient-balance"]);
    expect(failed?.errors[0].message).toContain("short 200");
    expect(result.legs.filter((l) => l.status === "ready")).toHaveLength(2);
  });

  it("explicitly excludes only the failed (delisted) leg under exclude-failed", () => {
    const result = plan({ onLegFailure: "exclude-failed",
      preflight: { ...preflight, "EURC:issuer": { assetAllowed: false, balance: 10_000n, trustline: true } } });
    expect(result.canProceed).toBe(true);
    expect(result.executableLegs.map((l) => l.assetId)).toEqual(["native", "USDC:issuer"]);
    expect(result.excludedLegs).toHaveLength(1);
    expect(result.excludedLegs[0].status).toBe("excluded");
    expect(result.excludedLegs[0].errors.map((e) => e.code)).toEqual(["asset-not-allowlisted"]);
    expect(result.totalsByAsset).toEqual({ native: 500n, "USDC:issuer": 1_200n });
  });

  it("treats unverified preflight facts as blocking, not ok", () => {
    const result = plan({ legs: [legs[0]], onLegFailure: "exclude-failed",
      preflight: { native: { assetAllowed: null, balance: null, trustline: false } } });
    expect(result.canProceed).toBe(false);
    expect(result.excludedLegs[0].errors.map((e) => e.code))
      .toEqual(["allowlist-unknown", "missing-trustline", "balance-unknown"]);
  });

  it("rejects the same asset twice under duplicateAsset reject", () => {
    const result = plan({ legs: [legs[0], { ...legs[0], deposit: 250n }] });
    expect(result.canProceed).toBe(false);
    expect(result.legs.map((l) => l.errors.map((e) => e.code)))
      .toEqual([["duplicate-asset"], ["duplicate-asset"]]);
  });

  it("merges matching duplicates and balance-checks the summed deposit", () => {
    const dup = [legs[0], { ...legs[0], deposit: 250n }];
    const merged = plan({ legs: dup, duplicateAsset: "merge", preflight: { native: ok(750n) } });
    expect(merged.canProceed).toBe(true);
    expect(merged.executableLegs).toHaveLength(1);
    expect(merged.executableLegs[0].deposit).toBe(750n);
    expect(merged.executableLegs[0].sourceIndices).toEqual([0, 1]);
    expect(merged.totalsByAsset).toEqual({ native: 750n });
    // Each leg alone fits 600; the merged 750 does not.
    const short = plan({ legs: dup, duplicateAsset: "merge", preflight: { native: ok(600n) } });
    expect(short.canProceed).toBe(false);
    expect(short.legs[0].errors.map((e) => e.code)).toEqual(["insufficient-balance"]);
  });

  it("allows same asset to different recipients, balance-checking the sum", () => {
    const dup = [legs[0], { ...legs[0], recipient: OTHER, deposit: 250n }];
    const okPlan = plan({ legs: dup, duplicateAsset: "allow", preflight: { native: ok(750n) } });
    expect(okPlan.canProceed).toBe(true);
    expect(okPlan.executableLegs).toHaveLength(2);
    expect(okPlan.totalsByAsset).toEqual({ native: 750n });
    // Balance covers each leg alone (500/250) but not the 750 total.
    const short = plan({ legs: dup, duplicateAsset: "allow", preflight: { native: ok(600n) } });
    expect(short.canProceed).toBe(false);
    expect(short.legs.every((l) =>
      l.errors.some((e) => e.code === "insufficient-balance"))).toBe(true);
  });

  it("refuses to merge duplicate assets with different recipients", () => {
    const result = plan({ duplicateAsset: "merge", legs: [legs[0], { ...legs[0], recipient: OTHER }] });
    expect(result.canProceed).toBe(false);
    expect(result.legs.every((l) => l.errors[0]?.code === "duplicate-asset")).toBe(true);
    expect(result.legs[0].errors[0].message).toContain("cannot merge");
  });
});

describe("portfolio metadata and reload reconstruction", () => {
  const metadata = createPortfolioMetadata({
    id: "portfolio-1", label: "December payroll", createdAt: "2026-12-16T18:00:00.000Z",
    legs: [{ ...legs[0], streamId: "101" }, { ...legs[1], streamId: "102" }, legs[2]],
  });

  it("round-trips versioned metadata through JSON", () => {
    expect(metadata.version).toBe(1);
    expect(metadata.legs[0].deposit).toBe("500");
    expect(deserializePortfolioMetadata(serializePortfolioMetadata(metadata))).toEqual(metadata);
  });

  it("reconstructs the grouping from metadata plus onchain state, flagging missing legs", () => {
    const rebuilt = reconstructPortfolio(metadata, [
      { id: "101", assetId: "native", recipient: RECIPIENT, deposit: 500n, status: "active" },
    ]); // stream 102 absent onchain; EURC leg was never created
    expect(rebuilt.label).toBe("December payroll");
    expect(rebuilt.legs.map((l) => l.state)).toEqual(["matched", "missing-onchain", "not-created"]);
    expect(rebuilt.matchedCount).toBe(1);
    expect(rebuilt.missingCount).toBe(1);
    expect(rebuilt.legs[1].issues[0]).toContain("102");
    expect(rebuilt.totalsByAsset).toEqual({ native: 500n });
  });

  it("flags onchain mismatches against the stored metadata", () => {
    const rebuilt = reconstructPortfolio(metadata, [
      { id: "101", assetId: "native", recipient: OTHER, deposit: 400n, status: "active" },
      { id: "102", assetId: "USDC:issuer", recipient: RECIPIENT, deposit: 1_200n, status: "cancelled" },
    ]);
    expect(rebuilt.legs[0].state).toBe("mismatch");
    expect(rebuilt.legs[0].issues).toHaveLength(2);
    expect(rebuilt.legs[1].state).toBe("matched");
    expect(rebuilt.legs[1].stream?.status).toBe("cancelled");
  });

  it("throws a typed error on malformed or future-schema metadata", () => {
    expect(() => deserializePortfolioMetadata("{not json")).toThrowError(
      expect.objectContaining({ name: "PortfolioMetadataError", code: "malformed-json" }));
    expect(() => deserializePortfolioMetadata(JSON.stringify({ ...metadata, version: 2 })))
      .toThrowError(expect.objectContaining({ code: "unsupported-version" }));
    const badAmount = JSON.stringify({ ...metadata, legs: [{ ...metadata.legs[0], deposit: "1.5" }] });
    expect(() => deserializePortfolioMetadata(badAmount)).toThrowError(PortfolioMetadataError);
    expect(() => deserializePortfolioMetadata(badAmount))
      .toThrowError(expect.objectContaining({ code: "invalid-schema" }));
  });
});

describe("combinedValuation", () => {
  const totals = { native: 500n, "USDC:issuer": 1_200n };

  it("returns null without user-supplied rates", () => {
    expect(combinedValuation(totals)).toBeNull();
    expect(combinedValuation(totals, {})).toBeNull();
  });

  it("labels the combined figure user-supplied and uses exact bigint rates", () => {
    expect(combinedValuation(totals, {
      native: { numerator: 1n, denominator: 5n, quoteAsset: "USDC" }, // user rate: 1 XLM unit = 1/5 USDC unit
      "USDC:issuer": { numerator: 1n, denominator: 1n, quoteAsset: "USDC" },
    })).toEqual({ amount: 1_300n, quoteAsset: "USDC", source: "user-supplied",
      label: "User-supplied valuation in USDC (not a market price)",
      perAsset: { native: 100n, "USDC:issuer": 1_200n } });
  });

  it("throws instead of understating when a rate is missing", () => {
    expect(() => combinedValuation(totals, {
      native: { numerator: 1n, denominator: 5n, quoteAsset: "USDC" },
    })).toThrowError(/Missing user-supplied rate for: USDC:issuer/);
  });
});

describe("preflight fail-closed hardening", () => {
  it("asset named __proto__ cannot inherit a fake preflight", () => {
    const result = planMultiAssetPortfolio({
      label: "x", onLegFailure: "block-all", duplicateAsset: "reject",
      legs: [{ assetId: "__proto__", recipient: RECIPIENT, deposit: 10n, durationSeconds: DAY }],
      preflight: {},
    });
    expect(result.canProceed).toBe(false);
    expect(result.legs[0].errors.map((e) => e.code)).toContain("preflight-missing");
  });
  it("missing/undefined preflight fields block, never pass", () => {
    const result = planMultiAssetPortfolio({
      label: "x", onLegFailure: "block-all", duplicateAsset: "reject",
      legs: [{ assetId: "native", recipient: RECIPIENT, deposit: 10n, durationSeconds: DAY }],
      // @ts-expect-error deliberately incomplete preflight from untyped data
      preflight: { native: {} },
    });
    expect(result.canProceed).toBe(false);
    expect(result.legs[0].errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(["allowlist-unknown", "trustline-unknown", "balance-unknown"]));
  });
  it("rejects recipient with bad checksum", () => {
    const result = plan({ legs: [{ ...legs[0], recipient: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWHF" }] });
    expect(result.legs[0].errors.map((e) => e.code)).toContain("invalid-recipient");
  });
});
