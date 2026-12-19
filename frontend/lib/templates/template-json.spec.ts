import { describe, expect, it } from "vitest";

import {
  exportTemplateJson,
  importTemplateJson,
  TEMPLATE_JSON_MAX_BYTES,
  TEMPLATE_JSON_SCHEMA_VERSION,
  type TemplateValues,
} from "./template-json";

const RECIPIENT = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
const TOKEN_CONTRACT = "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L";

const baseValues: TemplateValues = {
  id: 7,
  version: 3,
  token: TOKEN_CONTRACT,
  durationSeconds: "3600",
  cancelable: true,
  useOracle: false,
  minDeposit: "360000",
  maxDeposit: "720000",
};

function validJson(
  values: Partial<TemplateValues> = {},
  network: "testnet" | "public" = "testnet"
): string {
  return exportTemplateJson({ ...baseValues, ...values }, { network });
}

function expectThrow(fn: () => void, code: string, field?: string): void {
  let caught: unknown;
  try { fn(); } catch (err) { caught = err; }
  expect(caught).not.toBeUndefined();
  const err = caught as { code?: string; field?: string };
  expect(err.code).toBe(code);
  if (field !== undefined) expect(err.field).toBe(field);
}

describe("template-json export/import round-trip", () => {
  it("re-importing an export round-trips identically with exact string amounts", () => {
    const json = validJson();
    const result = importTemplateJson(json, { currentNetwork: "testnet" });
    expect(result.values).toEqual(baseValues);
    expect(result.networkMismatch).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it("preserves exact large deposit strings without rounding", () => {
    const big = "90071992547409933"; // above 2^53, not safely representable as a number
    const json = validJson({ minDeposit: big, maxDeposit: big });
    const result = importTemplateJson(json, { currentNetwork: "testnet" });
    expect(result.values.minDeposit).toBe(big);
    expect(result.values.maxDeposit).toBe(big);
  });
});

describe("import validation rejections", () => {
  it("rejects malformed JSON", () => {
    expectThrow(
      () => importTemplateJson("{ not json", { currentNetwork: "testnet" }),
      "MALFORMED_JSON"
    );
  });

  it("rejects a non-object root", () => {
    expectThrow(
      () => importTemplateJson("[1,2]", { currentNetwork: "testnet" }),
      "MALFORMED_JSON"
    );
  });

  it("rejects a wrong kind", () => {
    const json = validJson().replace('"stream-template"', '"template-draft"');
    expectThrow(
      () => importTemplateJson(json, { currentNetwork: "testnet" }),
      "INVALID_FIELD",
      "kind"
    );
  });

  it("rejects an unsupported major schema version", () => {
    const json = validJson().replace(
      `"schemaVersion": ${TEMPLATE_JSON_SCHEMA_VERSION}`,
      `"schemaVersion": 0`
    );
    expectThrow(
      () => importTemplateJson(json, { currentNetwork: "testnet" }),
      "UNSUPPORTED_SCHEMA",
      "schemaVersion"
    );
  });

  it("rejects a future major schema version", () => {
    const json = validJson().replace(
      `"schemaVersion": ${TEMPLATE_JSON_SCHEMA_VERSION}`,
      `"schemaVersion": 2`
    );
    expectThrow(
      () => importTemplateJson(json, { currentNetwork: "testnet" }),
      "FUTURE_SCHEMA",
      "schemaVersion"
    );
  });

  it("rejects wrong field types with field-level errors", () => {
    const cases: Array<[string, Partial<TemplateValues>]> = [
      ["id", { id: "seven" as unknown as number }],
      ["cancelable", { cancelable: "yes" as unknown as boolean }],
      ["minDeposit", { minDeposit: 1.5 as unknown as string }],
      ["token", { token: 123 as unknown as string }],
    ];
    for (const [field, override] of cases) {
      expectThrow(
        () => importTemplateJson(validJson(override), { currentNetwork: "testnet" }),
        "INVALID_FIELD",
        `template.${field}`
      );
    }
  });

  it("rejects malformed Stellar addresses (checksum, not prefix)", () => {
    const badAccount = `${RECIPIENT.slice(0, -1)}V`; // same base32, bad checksum
    const badContract = `${TOKEN_CONTRACT.slice(0, -1)}V`;
    for (const token of [badAccount, badContract, "not-an-address", ""]) {
      expectThrow(
        () => importTemplateJson(validJson({ token }), { currentNetwork: "testnet" }),
        "INVALID_FIELD",
        "template.token"
      );
    }
  });

  it("accepts a valid account (G…) and contract (C…) address", () => {
    expect(() => importTemplateJson(validJson({ token: RECIPIENT }), { currentNetwork: "testnet" })).not.toThrow();
    expect(() => importTemplateJson(validJson({ token: TOKEN_CONTRACT }), { currentNetwork: "testnet" })).not.toThrow();
  });

  it("rejects zero and negative bounds", () => {
    expectThrow(
      () => importTemplateJson(validJson({ minDeposit: "0" }), { currentNetwork: "testnet" }),
      "INVALID_FIELD",
      "template.minDeposit"
    );
    expectThrow(
      () => importTemplateJson(validJson({ maxDeposit: "100", minDeposit: "200" }), { currentNetwork: "testnet" }),
      "INVALID_FIELD",
      "template.maxDeposit"
    );
    expectThrow(
      () => importTemplateJson(validJson({ durationSeconds: "0" }), { currentNetwork: "testnet" }),
      "INVALID_FIELD",
      "template.durationSeconds"
    );
  });

  it("rejects duration above the protocol cap", () => {
    const tooLong = String(3_155_760_001); // above MAX_DURATION_SECONDS
    expectThrow(
      () => importTemplateJson(validJson({ durationSeconds: tooLong }), { currentNetwork: "testnet" }),
      "INVALID_FIELD",
      "template.durationSeconds"
    );
  });

  it("rejects amounts given as non-exactly-representable JSON numbers", () => {
    const json = validJson().replace('"minDeposit": "360000"', '"minDeposit": 90071992547409933');
    expectThrow(
      () => importTemplateJson(json, { currentNetwork: "testnet" }),
      "INVALID_FIELD",
      "template.minDeposit"
    );
  });

  it("converts exactly-representable JSON number amounts to strings", () => {
    const json = validJson().replace('"minDeposit": "360000"', '"minDeposit": 360000');
    const result = importTemplateJson(json, { currentNetwork: "testnet" });
    expect(result.values.minDeposit).toBe("360000");
  });

  it("rejects oversized files before parsing", () => {
    const padding = "x".repeat(TEMPLATE_JSON_MAX_BYTES + 1);
    const json = `{"kind":"stream-template","schemaVersion":${TEMPLATE_JSON_SCHEMA_VERSION},"network":"testnet","padding":"${padding}"}`;
    expectThrow(
      () => importTemplateJson(json, { currentNetwork: "testnet" }),
      "OVER_SIZE"
    );
  });

  it("reports unknown fields as warnings and ignores them (newer minor schema)", () => {
    const json = `{"kind":"stream-template","schemaVersion":${TEMPLATE_JSON_SCHEMA_VERSION},"network":"testnet","extraRoot":1,"template":{"id":7,"version":3,"token":"${TOKEN_CONTRACT}","durationSeconds":"3600","cancelable":true,"useOracle":false,"minDeposit":"360000","maxDeposit":"720000","extraField":"ignored"}}`;
    const result = importTemplateJson(json, { currentNetwork: "testnet" });
    expect(result.warnings.some((w) => w.includes("extraRoot"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("template.extraField"))).toBe(true);
    expect(result.values.token).toBe(TOKEN_CONTRACT);
  });

  it("warns on network mismatch", () => {
    const result = importTemplateJson(validJson({}, "testnet"), { currentNetwork: "public" });
    expect(result.networkMismatch).toBe(true);
    expect(result.warnings.some((w) => w.includes("Testnet"))).toBe(true);
  });

  it("does not warn when network matches", () => {
    const match = importTemplateJson(validJson({}, "testnet"), { currentNetwork: "testnet" });
    expect(match.networkMismatch).toBe(false);
    expect(match.warnings).toEqual([]);
  });

  it("treats unknown, missing, and unrecognized network values as a mismatch", () => {
    const unknownNet = exportTemplateJson(baseValues, { network: "unknown" });
    const stripped = JSON.parse(validJson());
    delete stripped.network;
    const unrecognized = JSON.stringify({ ...JSON.parse(validJson()), network: "futurenet" });

    for (const json of [unknownNet, JSON.stringify(stripped), unrecognized]) {
      const result = importTemplateJson(json, { currentNetwork: "testnet" });
      expect(result.networkMismatch).toBe(true);
      expect(result.warnings.some((w) => w.includes("unknown or unspecified network"))).toBe(true);
    }

    const unknownCurrent = importTemplateJson(unknownNet, { currentNetwork: "unknown" });
    expect(unknownCurrent.networkMismatch).toBe(true);
  });
});
