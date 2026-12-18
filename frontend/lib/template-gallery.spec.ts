import { describe, expect, it } from "vitest";

import {
  assembleGalleryTemplates,
  buildInstantiateHandoff,
  compareGalleryTemplates,
  EMPTY_GALLERY_FILTERS,
  filterGalleryTemplates,
  formatDepositBand,
  formatDuration,
  formatGalleryAmount,
  formatRateBandPerDay,
  GALLERY_STALE_AFTER_MS,
  galleryTokenOptions,
  isGalleryStale,
  isInstantiable,
  durationSecondsToDaysString,
  hasInstantiateHandoffParams,
  parseInstantiateHandoffParams,
  TemplateGalleryError,
  verifyInstantiateHandoff,
  type GalleryFilters,
  type GalleryTemplate,
} from "./template-gallery";
import { durationSecondsFromDays } from "./duration";

const XLM_TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC_TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const UNKNOWN_TOKEN = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

const TEMPLATES: GalleryTemplate[] = [
  {
    id: 1, version: 1, status: "Active", supersededBy: null,
    token: XLM_TOKEN, tokenSymbol: "XLM", tokenDecimals: 7,
    durationSeconds: "2592000", cancelable: true, useOracle: true,
    minDeposit: "100000000", maxDeposit: "1000000000",
  },
  {
    id: 2, version: 3, status: "Active", supersededBy: null,
    token: USDC_TOKEN, tokenSymbol: "USDC", tokenDecimals: 6,
    durationSeconds: "604800", cancelable: false, useOracle: false,
    minDeposit: "7000000", maxDeposit: "14000000",
  },
  {
    id: 3, version: 1, status: "Deprecated", supersededBy: null,
    token: XLM_TOKEN, tokenSymbol: "XLM", tokenDecimals: 7,
    durationSeconds: "86400", cancelable: true, useOracle: false,
    minDeposit: "50000000", maxDeposit: "50000000",
  },
  {
    id: 4, version: 2, status: "Superseded", supersededBy: 5,
    token: UNKNOWN_TOKEN, tokenSymbol: null, tokenDecimals: null,
    durationSeconds: "7776000", cancelable: false, useOracle: true,
    minDeposit: "1000", maxDeposit: "2000",
  },
  {
    id: 5, version: 1, status: "Active", supersededBy: null,
    token: XLM_TOKEN, tokenSymbol: "XLM", tokenDecimals: 7,
    durationSeconds: "43200", cancelable: false, useOracle: false,
    minDeposit: "10000000", maxDeposit: "20000000",
  },
];

const ids = (templates: GalleryTemplate[]): number[] => templates.map((t) => t.id);
const filter = (overrides: Partial<GalleryFilters>): GalleryTemplate[] =>
  filterGalleryTemplates(TEMPLATES, { ...EMPTY_GALLERY_FILTERS, ...overrides });

describe("filterGalleryTemplates", () => {
  it("returns everything with empty filters, including inactive templates", () => {
    expect(ids(filter({}))).toEqual([1, 2, 3, 4, 5]);
  });

  it("searches by id, version, symbol, status, and token address exactly", () => {
    expect(ids(filter({ query: "#2" }))).toEqual([2]);
    expect(ids(filter({ query: "v3" }))).toEqual([2]);
    expect(ids(filter({ query: "xlm" }))).toEqual([1, 3, 5]);
    expect(ids(filter({ query: "deprecated" }))).toEqual([3]);
    expect(ids(filter({ query: USDC_TOKEN.slice(0, 10).toLowerCase() }))).toEqual([2]);
    expect(ids(filter({ query: "no-such-template" }))).toEqual([]);
  });

  it("filters by token", () => {
    expect(ids(filter({ token: XLM_TOKEN }))).toEqual([1, 3, 5]);
    expect(ids(filter({ token: UNKNOWN_TOKEN }))).toEqual([4]);
  });

  it("filters by duration bucket with inclusive upper bounds", () => {
    expect(ids(filter({ duration: "up-to-1-day" }))).toEqual([3, 5]);
    expect(ids(filter({ duration: "1-to-7-days" }))).toEqual([2]);
    expect(ids(filter({ duration: "7-to-30-days" }))).toEqual([1]);
    expect(ids(filter({ duration: "over-30-days" }))).toEqual([4]);
  });

  it("filters by cancelable, oracle use, and status", () => {
    expect(ids(filter({ cancelable: "yes" }))).toEqual([1, 3]);
    expect(ids(filter({ cancelable: "no" }))).toEqual([2, 4, 5]);
    expect(ids(filter({ useOracle: "yes" }))).toEqual([1, 4]);
    expect(ids(filter({ useOracle: "no" }))).toEqual([2, 3, 5]);
    expect(ids(filter({ status: "Active" }))).toEqual([1, 2, 5]);
    expect(ids(filter({ status: "Superseded" }))).toEqual([4]);
  });

  it("intersects combined filters", () => {
    expect(
      ids(filter({ token: XLM_TOKEN, cancelable: "yes", status: "Active" }))
    ).toEqual([1]);
    expect(ids(filter({ query: "xlm", duration: "up-to-1-day" }))).toEqual([3, 5]);
  });
});

describe("galleryTokenOptions", () => {
  it("lists distinct tokens with counts and never invents a symbol", () => {
    const options = galleryTokenOptions(TEMPLATES);
    expect(options).toHaveLength(3);
    expect(options.find((o) => o.token === XLM_TOKEN)).toMatchObject({
      label: "XLM",
      templateCount: 3,
    });
    const unknown = options.find((o) => o.token === UNKNOWN_TOKEN);
    expect(unknown?.label).toContain("…");
    expect(unknown?.label).not.toMatch(/^[A-Z]{2,6}$/);
  });

  it("handles an empty registry", () => {
    expect(galleryTokenOptions([])).toEqual([]);
    expect(filterGalleryTemplates([], EMPTY_GALLERY_FILTERS)).toEqual([]);
  });
});

describe("formatting", () => {
  it("formats durations", () => {
    expect(formatDuration("2592000")).toBe("30 days");
    expect(formatDuration("86400")).toBe("1 day");
    expect(formatDuration("90000")).toBe("1 day 1 hour");
    expect(formatDuration("43200")).toBe("12 hours");
    expect(formatDuration("90")).toBe("1 minute 30 seconds");
  });

  it("normalizes deposit bands per token decimals", () => {
    expect(formatDepositBand(TEMPLATES[0])).toBe("10–100 XLM");
    expect(formatDepositBand(TEMPLATES[1])).toBe("7–14 USDC");
    expect(formatDepositBand(TEMPLATES[2])).toBe("5 XLM");
  });

  it("shows raw smallest units, labelled, when metadata is unknown", () => {
    expect(formatDepositBand(TEMPLATES[3])).toBe(
      "1000–2000 smallest units (token metadata unavailable)"
    );
    expect(formatGalleryAmount("1500", TEMPLATES[3])).toBe(
      "1500 smallest units (token metadata unavailable)"
    );
    expect(formatRateBandPerDay(TEMPLATES[3])).toBe(
      "≈11.111111 smallest units/day (token metadata unavailable) – " +
        "≈22.222222 smallest units/day (token metadata unavailable)"
    );
  });

  it("normalizes rate bands as deposit/duration per day in own units", () => {
    // 10–100 XLM over 30 days; 7–14 USDC (6 decimals) over 7 days.
    expect(formatRateBandPerDay(TEMPLATES[0])).toBe(
      "≈0.333333 XLM/day – ≈3.333333 XLM/day"
    );
    expect(formatRateBandPerDay(TEMPLATES[1])).toBe("1 USDC/day – 2 USDC/day");
    expect(formatRateBandPerDay(TEMPLATES[2])).toBe("5 XLM/day");
  });
});

describe("instantiate handoff", () => {
  it("prefills locked fields and preserves exact id + version lineage", () => {
    const handoff = buildInstantiateHandoff(TEMPLATES[1]);
    expect(handoff.lineage).toEqual({ templateId: 2, templateVersion: 3 });
    expect(handoff.prefill).toEqual({
      token: USDC_TOKEN,
      durationSeconds: "604800",
      cancelable: false,
      useOracle: false,
      minDeposit: "7000000",
      maxDeposit: "14000000",
    });
    const url = new URL(handoff.url, "https://example.invalid");
    expect(url.pathname).toBe("/");
    expect(parseInstantiateHandoffParams(url.searchParams)).toEqual({
      kind: "template-instantiate-handoff",
      schemaVersion: 1,
      lineage: { templateId: 2, templateVersion: 3 },
      prefill: handoff.prefill,
    });
  });

  it("blocks deprecated and superseded templates in logic, not just UI", () => {
    for (const template of [TEMPLATES[2], TEMPLATES[3]]) {
      expect(isInstantiable(template)).toBe(false);
      expect(() => buildInstantiateHandoff(template)).toThrow(TemplateGalleryError);
      expect(() => buildInstantiateHandoff(template)).toThrow(/cannot be instantiated/);
    }
    expect(isInstantiable(TEMPLATES[0])).toBe(true);
  });

  it("fails closed parsing malformed handoff params", () => {
    const good = new URL(buildInstantiateHandoff(TEMPLATES[0]).url, "https://x.invalid")
      .searchParams;
    const mutated = (mutate: (params: URLSearchParams) => void) => {
      const params = new URLSearchParams(good);
      mutate(params);
      return parseInstantiateHandoffParams(params);
    };
    expect(mutated((p) => p.delete("templateVersion"))).toBeNull();
    expect(mutated((p) => p.set("templateId", "0"))).toBeNull();
    expect(mutated((p) => p.set("templateId", "1.5"))).toBeNull();
    expect(mutated((p) => p.set("cancelable", "yes"))).toBeNull();
    expect(mutated((p) => p.set("maxDeposit", "1"))).toBeNull();
    expect(mutated((p) => p.set("token", ""))).toBeNull();
    expect(parseInstantiateHandoffParams(new URLSearchParams())).toBeNull();
  });
});

describe("compareGalleryTemplates", () => {
  it("compares same-token templates without a cross-asset note", () => {
    const comparison = compareGalleryTemplates(TEMPLATES[0], TEMPLATES[4]);
    expect(comparison.sameToken).toBe(true);
    expect(comparison.crossAssetNote).toBeNull();
    const rate = comparison.rows.find((row) => row.label.startsWith("Rate band"));
    expect(rate?.a).toContain("XLM/day");
    expect(rate?.b).toContain("XLM/day");
  });

  it("never sums or converts across assets and says so", () => {
    const comparison = compareGalleryTemplates(TEMPLATES[0], TEMPLATES[1]);
    expect(comparison.sameToken).toBe(false);
    expect(comparison.crossAssetNote).toMatch(/different tokens/);
    expect(comparison.crossAssetNote).toMatch(/not converted, summed/);
    const deposit = comparison.rows.find((row) => row.label === "Deposit band");
    expect(deposit).toEqual({ label: "Deposit band", a: "10–100 XLM", b: "7–14 USDC" });
    for (const row of comparison.rows) {
      expect(row.a).not.toContain("USDC");
      expect(row.b).not.toContain("XLM");
    }
  });

  it("badges inactive templates and marks them non-instantiable", () => {
    const comparison = compareGalleryTemplates(TEMPLATES[2], TEMPLATES[3]);
    expect(comparison.rows.find((r) => r.label === "Status")).toEqual({
      label: "Status",
      a: "Deprecated",
      b: "Superseded by template 5",
    });
    expect(comparison.rows.find((r) => r.label === "Instantiable")).toEqual({
      label: "Instantiable",
      a: "No (deprecated)",
      b: "No (superseded)",
    });
  });
});

describe("assembleGalleryTemplates", () => {
  const approved = (template: GalleryTemplate) => ({
    id: template.id,
    version: template.version,
    token: template.token,
    durationSeconds: template.durationSeconds,
    cancelable: template.cancelable,
    useOracle: template.useOracle,
    minDeposit: template.minDeposit,
    maxDeposit: template.maxDeposit,
  });
  const metadata = new Map([
    [XLM_TOKEN, { symbol: "XLM", decimals: 7 }],
    [USDC_TOKEN, { symbol: "USDC", decimals: 6 }],
  ]);

  it("handles 0, 1, and many registry entries", () => {
    expect(assembleGalleryTemplates([], new Map(), metadata)).toEqual({
      templates: [],
      skippedEntries: 0,
    });

    const one = assembleGalleryTemplates(
      [{ templateId: 2, version: 3, status: "Active", supersededBy: null }],
      new Map([["2:3", approved(TEMPLATES[1])]]),
      metadata
    );
    expect(one.templates).toEqual([TEMPLATES[1]]);
    expect(one.skippedEntries).toBe(0);

    const many = assembleGalleryTemplates(
      [...TEMPLATES].reverse().map((t) => ({
        templateId: t.id,
        version: t.version,
        status: t.status,
        supersededBy: t.supersededBy,
      })),
      new Map(TEMPLATES.map((t) => [`${t.id}:${t.version}`, approved(t)])),
      metadata
    );
    expect(ids(many.templates)).toEqual([1, 2, 3, 4, 5]);
    // Unknown-token template keeps null metadata, not an invented symbol.
    expect(many.templates[3].tokenSymbol).toBeNull();
    expect(many.templates[3].tokenDecimals).toBeNull();
  });

  it("skips and counts entries whose body is missing or mismatched", () => {
    const result = assembleGalleryTemplates(
      [
        { templateId: 1, version: 1, status: "Active", supersededBy: null },
        { templateId: 2, version: 3, status: "Active", supersededBy: null },
        { templateId: 3, version: 1, status: "Deprecated", supersededBy: null },
      ],
      new Map([
        ["1:1", approved(TEMPLATES[0])],
        ["2:3", null],
        ["3:1", { ...approved(TEMPLATES[2]), version: 9 }],
      ]),
      metadata
    );
    expect(ids(result.templates)).toEqual([1]);
    expect(result.skippedEntries).toBe(2);
  });
});

describe("staleness", () => {
  const fetchedAt = "2026-12-18T12:00:00.000Z";
  const fetchedMs = Date.parse(fetchedAt);

  it("labels data stale only past the threshold", () => {
    expect(isGalleryStale(fetchedAt, fetchedMs)).toBe(false);
    expect(isGalleryStale(fetchedAt, fetchedMs + GALLERY_STALE_AFTER_MS)).toBe(false);
    expect(isGalleryStale(fetchedAt, fetchedMs + GALLERY_STALE_AFTER_MS + 1)).toBe(true);
  });

  it("treats an unparseable fetchedAt as stale", () => {
    expect(isGalleryStale("not-a-date", fetchedMs)).toBe(true);
  });
});
describe("gallery checkout (StreamForm prefill + re-read before signing)", () => {
  const handoff = () => {
    const parsed = parseInstantiateHandoffParams(
      new URL(buildInstantiateHandoff(TEMPLATES[1]).url, "https://x.invalid")
        .searchParams
    );
    if (!parsed) throw new Error("fixture handoff must parse");
    return parsed;
  };
  const fresh = () => ({
    id: 2,
    version: 3,
    token: TEMPLATES[1].token,
    durationSeconds: "604800",
    cancelable: false,
    useOracle: false,
    minDeposit: "7000000",
    maxDeposit: "14000000",
  });

  it("distinguishes no handoff from a malformed partial handoff", () => {
    expect(hasInstantiateHandoffParams(new URLSearchParams())).toBe(false);
    expect(
      hasInstantiateHandoffParams(new URLSearchParams("templateId=2"))
    ).toBe(true);
    expect(
      parseInstantiateHandoffParams(new URLSearchParams("templateId=2"))
    ).toBeNull();
  });

  it("converts locked duration to a days string that round-trips exactly", () => {
    for (const seconds of ["1", "43200", "90061", "604800", "2592000", "3153600000"]) {
      const days = durationSecondsToDaysString(seconds);
      expect(days).not.toBeNull();
      expect(durationSecondsFromDays(days as string)).toBe(BigInt(seconds));
    }
    expect(durationSecondsToDaysString("604800")).toBe("7");
    expect(durationSecondsToDaysString("43200")).toBe("0.5");
    // Beyond the form's 36,500-day cap: block, never shorten.
    expect(durationSecondsToDaysString(String(36_501n * 86_400n))).toBeNull();
    expect(durationSecondsToDaysString("0")).toBeNull();
    expect(durationSecondsToDaysString("-5")).toBeNull();
  });

  it("verifies a matching fresh template and in-bounds deposit", () => {
    expect(verifyInstantiateHandoff(handoff(), fresh(), 7_000_000n)).toEqual([]);
    expect(verifyInstantiateHandoff(handoff(), fresh(), 14_000_000n)).toEqual([]);
  });

  it("blocks signing when the template cannot be re-read", () => {
    const errors = verifyInstantiateHandoff(handoff(), null, 7_000_000n);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/could not be re-read/);
    expect(errors[0]).toMatch(/Nothing was signed/);
  });

  it("blocks signing on any locked-field or bounds drift from the link", () => {
    const drifts = [
      { ...fresh(), id: 9 },
      { ...fresh(), version: 4 },
      { ...fresh(), token: TEMPLATES[0].token },
      { ...fresh(), durationSeconds: "86400" },
      { ...fresh(), cancelable: true },
      { ...fresh(), useOracle: true },
      { ...fresh(), minDeposit: "1" },
      { ...fresh(), maxDeposit: "999999999" },
    ];
    for (const drifted of drifts) {
      const errors = verifyInstantiateHandoff(handoff(), drifted, 7_000_000n);
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.join(" ")).toMatch(/signing is blocked/);
    }
  });

  it("blocks a deposit outside the fresh template bounds", () => {
    expect(verifyInstantiateHandoff(handoff(), fresh(), 6_999_999n)[0]).toMatch(
      /outside the template bounds/
    );
    expect(verifyInstantiateHandoff(handoff(), fresh(), 14_000_001n)[0]).toMatch(
      /outside the template bounds/
    );
  });
});

