import { describe, expect, it } from "vitest";
import {
  buildInstantiationPayload, cloneTemplate, diffTemplateDraft, exportDraftJson,
  importDraftJson, isIdenticalClone, lockedFields, TemplateCloneError, verifyDraftAgainstApprovedTemplate,
  TemplateDraftImportError, validateDraftForSubmit, withOverrides,
  type ApprovedTemplate,
} from "./template-clone.ts";

const RECIPIENT = `G${"A".repeat(55)}`;
const OTHER = `C${"B".repeat(55)}`;
const template: ApprovedTemplate = {
  id: 7, version: 3, token: "CTOKEN", durationSeconds: 100n, cancelable: true,
  useOracle: false, minDeposit: 1_000n, maxDeposit: 5_000n, defaultDeposit: 2_000n,
  defaultRecipient: RECIPIENT, defaultStartTime: 1_700_000_000n,
};
const clone = () => cloneTemplate(template, { mode: "clone" });

describe("cloneTemplate", () => {
  it("clones identically, preserving exact lineage", () => {
    const draft = clone();
    expect(draft.lineage).toEqual({ templateId: 7, templateVersion: 3 });
    expect(draft.depth).toBe(0);
    expect(isIdenticalClone(draft)).toBe(true);
    expect(diffTemplateDraft(draft)).toEqual({ entries: [], isIdenticalClone: true });
  });

  it("keeps a pinned older version; latest only warns", () => {
    const draft = cloneTemplate({ ...template, version: 1 }, { mode: "clone" });
    const check = validateDraftForSubmit(draft, { deprecated: false, latestVersion: 3 });
    expect(check.ok).toBe(true);
    expect(check.warnings[0]).toContain("pinned to v1");
    expect(buildInstantiationPayload(draft).templateVersion).toBe(1);
  });

  it("caps inheritance depth at one parent and refuses deprecated clones", () => {
    expect(cloneTemplate(template, { mode: "inherit" }).depth).toBe(1);
    expect(() => cloneTemplate(template, { mode: "inherit", parentDepth: 1 }))
      .toThrowError(expect.objectContaining({ code: "DEPTH_EXCEEDED" }));
    expect(() => cloneTemplate(template, { mode: "inherit", parentDepth: 1 }))
      .toThrow(TemplateCloneError);
    expect(() => cloneTemplate({ ...template, deprecated: true }, { mode: "clone" }))
      .toThrowError(expect.objectContaining({ code: "TEMPLATE_DEPRECATED" }));
  });
});

describe("withOverrides", () => {
  const draft = cloneTemplate(template, { mode: "inherit" });

  it("accepts deposits at both inclusive bounds", () => {
    for (const deposit of [1_000n, 5_000n]) {
      const result = withOverrides(draft, { deposit });
      expect(result.valid).toBe(true);
      expect(result.draft.overrides.deposit).toBe(deposit);
    }
  });

  it("blocks out-of-bound deposits citing bounds; valid siblings still apply", () => {
    for (const deposit of [999n, 5_001n]) {
      const result = withOverrides(draft, { deposit, recipient: OTHER });
      expect(result.errors).toEqual([
        expect.objectContaining({ field: "deposit", code: "DEPOSIT_OUT_OF_BOUNDS" })]);
      expect(result.errors[0].message).toContain("1000..=5000");
      expect(result.draft.overrides.deposit).toBeUndefined();
      expect(result.draft.overrides.recipient).toBe(OTHER);
    }
  });

  it("rejects locked-field overrides; restating the parent value is a no-op", () => {
    const result = withOverrides(draft,
      { token: "COTHER", durationSeconds: 200n, cancelable: false, use_oracle: true });
    expect(result.errors.map((e) => e.code)).toEqual(Array(4).fill("LOCKED_FIELD"));
    expect(result.draft.base.token).toBe("CTOKEN");
    expect(withOverrides(draft, { token: "CTOKEN" }).valid).toBe(true);
    const locked = lockedFields(draft);
    expect(locked.map((e) => e.label)).toEqual(["token", "duration", "cancelable", "use_oracle"]);
    expect(locked.every((e) => e.explanation.startsWith("Locked:"))).toBe(true);
  });

  it("validates recipient shape, honouring an injectable stricter validator", () => {
    expect(withOverrides(draft, { recipient: "not-an-address" }).errors[0].code)
      .toBe("INVALID_RECIPIENT");
    expect(withOverrides(draft, { recipient: "" }).valid).toBe(false);
    expect(withOverrides(draft, { recipient: OTHER },
      { isRecipientValid: (v) => v.startsWith("G") }).valid).toBe(false);
  });

  it("diffs parent → override; overrides equal to defaults stay identical", () => {
    const changed = withOverrides(draft, { deposit: 3_000n, startTime: 1_700_000_100n }).draft;
    expect(diffTemplateDraft(changed).entries).toEqual([
      { field: "deposit", parentValue: 2_000n, overrideValue: 3_000n, locked: false },
      { field: "startTime", parentValue: 1_700_000_000n, overrideValue: 1_700_000_100n, locked: false },
    ]);
    expect(isIdenticalClone(
      withOverrides(draft, { deposit: 2_000n, recipient: RECIPIENT }).draft)).toBe(true);
  });
});

describe("submit gate and payload", () => {
  it("blocks submit when deprecated between clone and submit, prompting refresh", () => {
    const check = validateDraftForSubmit(clone(), { deprecated: true });
    expect(check.ok).toBe(false);
    expect(check.refreshRequired).toBe(true);
    expect(check.errors[0]).toMatchObject({ code: "TEMPLATE_DEPRECATED", action: "refresh" });
    expect(check.errors[0].message).toContain("Refresh");
  });

  it("requires deposit and recipient when the template has no defaults", () => {
    const bare = cloneTemplate(
      { ...template, defaultDeposit: undefined, defaultRecipient: undefined }, { mode: "clone" });
    expect(validateDraftForSubmit(bare, { deprecated: false }).errors.map((e) => e.code))
      .toEqual(["MISSING_FIELD", "MISSING_FIELD"]);
    expect(() => buildInstantiationPayload(bare)).toThrow(TemplateCloneError);
  });

  it("floors the rate and reports the remainder", () => {
    const draft = withOverrides(clone(), { deposit: 2_050n }).draft;
    expect(buildInstantiationPayload(draft)).toMatchObject({
      templateId: 7, templateVersion: 3, token: "CTOKEN", deposit: 2_050n,
      recipient: RECIPIENT, durationSeconds: 100n, cancelable: true, useOracle: false,
      ratePerSecond: 20n, rateRemainder: 50n, endTime: 1_700_000_100n,
    });
  });
});

describe("export / import", () => {
  it("round-trips overrides and lineage intact", () => {
    const draft = withOverrides(cloneTemplate(template, { mode: "inherit" }),
      { deposit: 5_000n, recipient: OTHER }).draft;
    expect(importDraftJson(exportDraftJson(draft))).toEqual(draft);
  });

  it("fails closed on malformed JSON and future schema, with typed errors", () => {
    for (const bad of ["{nope", "[]", "42"])
      expect(() => importDraftJson(bad))
        .toThrowError(expect.objectContaining({ code: "MALFORMED_JSON" }));
    expect(() => importDraftJson("{nope")).toThrow(TemplateDraftImportError);
    const future = exportDraftJson(clone()).replace('"schemaVersion": 1', '"schemaVersion": 2');
    expect(() => importDraftJson(future))
      .toThrowError(expect.objectContaining({ code: "FUTURE_SCHEMA" }));
  });

  it("rejects tampered drafts: bounds, locked override, depth, non-integer", () => {
    type ExportedDraft = { overrides: Record<string, unknown>; base: Record<string, unknown>; depth: number };
    const exported = JSON.parse(exportDraftJson(clone())) as ExportedDraft;
    const tamper = (mutate: (d: ExportedDraft) => void) => {
      const copy = JSON.parse(JSON.stringify(exported)) as ExportedDraft;
      mutate(copy); return JSON.stringify(copy);
    };
    const invalidField = expect.objectContaining({ code: "INVALID_FIELD" });
    expect(() => importDraftJson(tamper((d) => (d.overrides.deposit = "5001")))).toThrowError(invalidField);
    expect(() => importDraftJson(tamper((d) => (d.overrides.token = "COTHER")))).toThrowError(invalidField);
    expect(() => importDraftJson(tamper((d) => (d.depth = 2))))
      .toThrowError(expect.objectContaining({ code: "INVALID_FIELD", field: "depth" }));
    expect(() => importDraftJson(tamper((d) => (d.base.minDeposit = "9.5")))).toThrowError(invalidField);
  });
});

describe("verifyDraftAgainstApprovedTemplate", () => {
  it("blocks an edited draft that changed locked token/duration", () => {
    const tampered = clone();
    tampered.base.token = "CEVIL";
    tampered.base.durationSeconds = 999n;
    const errors = verifyDraftAgainstApprovedTemplate(tampered, template);
    expect(errors.map((e) => e.field)).toEqual(expect.arrayContaining(["token", "durationSeconds"]));
    expect(validateDraftForSubmit(tampered, { deprecated: false }, { approvedTemplate: template }).ok).toBe(false);
  });
  it("blocks when the approved template is missing or deprecated at submit", () => {
    expect(verifyDraftAgainstApprovedTemplate(clone(), null)[0].code).toBe("TEMPLATE_DEPRECATED");
    expect(verifyDraftAgainstApprovedTemplate(clone(), { ...template, deprecated: true })[0].code)
      .toBe("TEMPLATE_DEPRECATED");
  });
});
