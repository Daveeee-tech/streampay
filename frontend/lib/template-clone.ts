/**
 * Template cloning / inheritance (#789). Pure/offchain: clone an approved
 * template into a draft, or inherit overriding only bounded fields
 * (deposit within template min/max, recipient, start time). Token,
 * duration, cancelable and use_oracle are locked — they are what
 * governance approved; changing them means a new template proposal.
 * Lineage (exact id + version) is preserved, including a pinned older
 * version: a newer version warns at submit, never silently upgrades.
 * Inheritance depth caps at one parent so overrides never stack through
 * unapproved chains. A template deprecated between clone and submit
 * blocks submission with a refresh prompt.
 *
 * Recipient validation is injectable; the default is a dependency-free
 * shape check (G/C-prefixed 56-char base32). Callers already loading
 * `@stellar/stellar-sdk` should pass StrKey validators for checksums.
 */

export const TEMPLATE_DRAFT_SCHEMA_VERSION = 1;
export const MAX_INHERITANCE_DEPTH = 1;

export interface ApprovedTemplate {
  id: number; version: number; token: string; durationSeconds: bigint;
  cancelable: boolean; useOracle: boolean; minDeposit: bigint; maxDeposit: bigint;
  deprecated?: boolean; defaultDeposit?: bigint;
  defaultRecipient?: string; defaultStartTime?: bigint;
}

export type TemplateDraftMode = "clone" | "inherit";
export interface TemplateDraftOverrides { deposit?: bigint; recipient?: string; startTime?: bigint }

export interface TemplateDraft {
  schemaVersion: 1; mode: TemplateDraftMode;
  /** 0 = direct clone, 1 = inheritance. Never exceeds the cap. */
  depth: number;
  lineage: { templateId: number; templateVersion: number };
  base: {
    token: string; durationSeconds: bigint; cancelable: boolean; useOracle: boolean;
    minDeposit: bigint; maxDeposit: bigint;
    defaultDeposit?: bigint; defaultRecipient?: string; defaultStartTime?: bigint;
  };
  overrides: TemplateDraftOverrides;
}

export type TemplateCloneErrorCode =
  | "TEMPLATE_DEPRECATED" | "DEPTH_EXCEEDED" | "INVALID_TEMPLATE" | "INVALID_DRAFT";

export class TemplateCloneError extends Error {
  readonly code: TemplateCloneErrorCode;
  constructor(code: TemplateCloneErrorCode, message: string) {
    super(message); this.name = "TemplateCloneError"; this.code = code;
  }
}

export type RecipientValidator = (recipient: string) => boolean;
/** Shape-only default; see module header for checksum validation. */
export const isRecipientShapeValid: RecipientValidator = (r) => /^[GC][A-Z2-7]{55}$/.test(r);

export interface LockedField {
  field: "token" | "durationSeconds" | "cancelable" | "useOracle";
  label: string; value: string | bigint | boolean; explanation: string;
}

const LOCKED_EXPLANATIONS: Record<LockedField["field"], string> = {
  token: "Locked: the asset is part of the approved template; a different token needs a new template proposal.",
  durationSeconds: "Locked: duration defines the approved schedule and rate; it cannot change per instantiation.",
  cancelable: "Locked: cancelability is a governance-approved term recipients rely on; it cannot flip per stream.",
  useOracle: "Locked: oracle usage changes how accrual is priced and was approved as-is for this template.",
};

/** Locked (non-overridable) fields with parent values and explanations. */
export function lockedFields(draft: TemplateDraft): LockedField[] {
  const b = draft.base;
  const fields: Array<[LockedField["field"], string, LockedField["value"]]> = [
    ["token", "token", b.token], ["durationSeconds", "duration", b.durationSeconds],
    ["cancelable", "cancelable", b.cancelable], ["useOracle", "use_oracle", b.useOracle],
  ];
  return fields.map(([field, label, value]) =>
    ({ field, label, value, explanation: LOCKED_EXPLANATIONS[field] }));
}

function assertTemplateSane(t: ApprovedTemplate): void {
  const bad = (why: string) => {
    throw new TemplateCloneError("INVALID_TEMPLATE", `Invalid approved template: ${why}.`);
  };
  if (!Number.isInteger(t.id) || t.id <= 0) bad("id must be a positive integer");
  if (!Number.isInteger(t.version) || t.version <= 0) bad("version must be a positive integer");
  if (!t.token) bad("token is required");
  if (t.durationSeconds <= 0n) bad("duration must be > 0");
  if (t.minDeposit <= 0n || t.maxDeposit < t.minDeposit)
    bad("deposit bounds must satisfy 0 < minDeposit <= maxDeposit");
  if (t.defaultDeposit !== undefined &&
      (t.defaultDeposit < t.minDeposit || t.defaultDeposit > t.maxDeposit))
    bad("defaultDeposit is outside the min/max bounds");
}

/**
 * Clone (depth 0) or inherit (depth 1) from an approved template.
 * `parentDepth` is the depth of the draft being inherited from, when
 * inheriting from a draft rather than the template itself.
 */
export function cloneTemplate(
  template: ApprovedTemplate,
  options: { mode: TemplateDraftMode; parentDepth?: number }
): TemplateDraft {
  assertTemplateSane(template);
  if (template.deprecated)
    throw new TemplateCloneError("TEMPLATE_DEPRECATED",
      `Template ${template.id} v${template.version} is deprecated and cannot be cloned. Refresh to pick a current template.`);
  const depth = options.mode === "inherit" ? (options.parentDepth ?? 0) + 1 : 0;
  if (depth > MAX_INHERITANCE_DEPTH)
    throw new TemplateCloneError("DEPTH_EXCEEDED",
      `Inheritance depth is capped at ${MAX_INHERITANCE_DEPTH} parent; this draft already inherits from a template. Clone the approved template directly instead.`);
  const t = template;
  return {
    schemaVersion: TEMPLATE_DRAFT_SCHEMA_VERSION, mode: options.mode, depth,
    lineage: { templateId: t.id, templateVersion: t.version },
    base: {
      token: t.token, durationSeconds: t.durationSeconds, cancelable: t.cancelable,
      useOracle: t.useOracle, minDeposit: t.minDeposit, maxDeposit: t.maxDeposit,
      ...(t.defaultDeposit !== undefined ? { defaultDeposit: t.defaultDeposit } : {}),
      ...(t.defaultRecipient !== undefined ? { defaultRecipient: t.defaultRecipient } : {}),
      ...(t.defaultStartTime !== undefined ? { defaultStartTime: t.defaultStartTime } : {}),
    },
    overrides: {},
  };
}

export interface DraftFieldError {
  field: string;
  code: "LOCKED_FIELD" | "UNKNOWN_FIELD" | "DEPOSIT_OUT_OF_BOUNDS" | "RATE_ZERO"
    | "INVALID_RECIPIENT" | "INVALID_START_TIME" | "MISSING_FIELD"
    | "TEMPLATE_DEPRECATED" | "LINEAGE_MISMATCH";
  message: string;
  action?: "refresh";
}

const OVERRIDABLE = new Set(["deposit", "recipient", "startTime"]);
const LOCKED_KEYS = new Set(["token", "durationSeconds", "duration", "cancelable", "useOracle", "use_oracle"]);
const RECIPIENT_MSG = "Recipient must be a valid Stellar account (G…) or contract (C…) address.";

function validateOverrides(
  draft: TemplateDraft, overrides: Record<string, unknown>, isRecipientValid: RecipientValidator
): DraftFieldError[] {
  const errors: DraftFieldError[] = [];
  const { base } = draft;
  for (const [field, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (LOCKED_KEYS.has(field)) {
      const locked = lockedFields(draft).find((e) => e.field === field || e.label === field);
      if (locked && value !== locked.value)
        errors.push({ field, code: "LOCKED_FIELD",
          message: `${locked.label} cannot be overridden. ${locked.explanation}` });
      continue;
    }
    if (!OVERRIDABLE.has(field)) {
      errors.push({ field, code: "UNKNOWN_FIELD", message: `Unknown override field "${field}".` });
    } else if (field === "deposit") {
      if (typeof value !== "bigint" || value < base.minDeposit || value > base.maxDeposit)
        errors.push({ field, code: "DEPOSIT_OUT_OF_BOUNDS",
          message: `Deposit ${String(value)} is outside the template bounds ${base.minDeposit}..=${base.maxDeposit} (inclusive).` });
      else if (value / base.durationSeconds === 0n)
        errors.push({ field, code: "RATE_ZERO",
          message: `Deposit ${value} over ${base.durationSeconds}s floors to a zero rate; the stream would never accrue.` });
    } else if (field === "recipient") {
      if (typeof value !== "string" || !value.trim() || !isRecipientValid(value.trim()))
        errors.push({ field, code: "INVALID_RECIPIENT", message: RECIPIENT_MSG });
    } else if (typeof value !== "bigint" || value < 0n) {
      errors.push({ field, code: "INVALID_START_TIME",
        message: "Start time must be a non-negative Unix timestamp in seconds." });
    }
  }
  return errors;
}

export interface TemplateDiffEntry {
  field: "deposit" | "recipient" | "startTime";
  parentValue: bigint | string | null; overrideValue: bigint | string; locked: false;
}

/** Parent → override diff for display; identical clones diff to nothing. */
export function diffTemplateDraft(draft: TemplateDraft):
  { entries: TemplateDiffEntry[]; isIdenticalClone: boolean } {
  const { base, overrides } = draft;
  const entries: TemplateDiffEntry[] = [];
  const push = (field: TemplateDiffEntry["field"],
    parent: bigint | string | undefined, override: bigint | string | undefined) => {
    if (override !== undefined && override !== parent)
      entries.push({ field, parentValue: parent ?? null, overrideValue: override, locked: false });
  };
  push("deposit", base.defaultDeposit, overrides.deposit);
  push("recipient", base.defaultRecipient, overrides.recipient);
  push("startTime", base.defaultStartTime, overrides.startTime);
  return { entries, isIdenticalClone: entries.length === 0 };
}

export const isIdenticalClone = (draft: TemplateDraft): boolean =>
  diffTemplateDraft(draft).isIdenticalClone;

/**
 * Apply overrides immutably. Invalid fields are reported (citing the
 * exact bound) and not applied; valid siblings still apply, so a form
 * can show every error at once without losing good input.
 */
export function withOverrides(
  draft: TemplateDraft,
  overrides: TemplateDraftOverrides & Record<string, unknown>,
  options: { isRecipientValid?: RecipientValidator } = {}
): { draft: TemplateDraft; errors: DraftFieldError[]; valid: boolean; diff: TemplateDiffEntry[] } {
  const errors = validateOverrides(draft, overrides, options.isRecipientValid ?? isRecipientShapeValid);
  const bad = new Set(errors.map((e) => e.field));
  const next: TemplateDraftOverrides = { ...draft.overrides };
  if (overrides.deposit !== undefined && !bad.has("deposit")) next.deposit = overrides.deposit;
  if (overrides.recipient !== undefined && !bad.has("recipient")) next.recipient = overrides.recipient.trim();
  if (overrides.startTime !== undefined && !bad.has("startTime")) next.startTime = overrides.startTime;
  const nextDraft = { ...draft, overrides: next };
  return { draft: nextDraft, errors, valid: errors.length === 0, diff: diffTemplateDraft(nextDraft).entries };
}

/** Effective instantiation values: override wins, else template default. */
export function effectiveValues(draft: TemplateDraft):
  { deposit?: bigint; recipient?: string; startTime?: bigint } {
  return {
    deposit: draft.overrides.deposit ?? draft.base.defaultDeposit,
    recipient: draft.overrides.recipient ?? draft.base.defaultRecipient,
    startTime: draft.overrides.startTime ?? draft.base.defaultStartTime,
  };
}

/**
 * Submit-time verification of a (possibly imported/edited) draft against
 * the real approved template, freshly read. Locked fields and bounds in
 * the draft's embedded `base` are untrusted: any drift from the approved
 * template blocks. A missing approved template (deleted/never approved)
 * and a deprecated flag both block with a refresh prompt.
 */
export function verifyDraftAgainstApprovedTemplate(
  draft: TemplateDraft, approved: ApprovedTemplate | null,
  options: { isRecipientValid?: RecipientValidator } = {}
): DraftFieldError[] {
  if (!approved)
    return [{ field: "lineage", code: "TEMPLATE_DEPRECATED", action: "refresh",
      message: `Template ${draft.lineage.templateId} v${draft.lineage.templateVersion} could not be found among approved templates. Refresh and re-clone before submitting.` }];
  const errors: DraftFieldError[] = [];
  if (approved.id !== draft.lineage.templateId || approved.version !== draft.lineage.templateVersion)
    errors.push({ field: "lineage", code: "LINEAGE_MISMATCH",
      message: `Draft lineage is template ${draft.lineage.templateId} v${draft.lineage.templateVersion}, but the approved template read is ${approved.id} v${approved.version}.` });
  if (approved.deprecated)
    errors.push({ field: "lineage", code: "TEMPLATE_DEPRECATED", action: "refresh",
      message: `Template ${approved.id} v${approved.version} is deprecated. Refresh and re-clone from a current template before submitting.` });
  const locked: Array<[string, unknown, unknown]> = [
    ["token", draft.base.token, approved.token],
    ["durationSeconds", draft.base.durationSeconds, approved.durationSeconds],
    ["cancelable", draft.base.cancelable, approved.cancelable],
    ["useOracle", draft.base.useOracle, approved.useOracle],
    ["minDeposit", draft.base.minDeposit, approved.minDeposit],
    ["maxDeposit", draft.base.maxDeposit, approved.maxDeposit],
  ];
  for (const [field, draftValue, approvedValue] of locked)
    if (draftValue !== approvedValue)
      errors.push({ field, code: "LOCKED_FIELD",
        message: `${field} in this draft (${String(draftValue)}) does not match the approved template (${String(approvedValue)}). Locked fields cannot be edited; re-clone from the approved template.` });
  // Overrides re-checked against the approved bounds, not the draft's copy.
  const trusted: TemplateDraft = { ...draft, base: { ...draft.base,
    token: approved.token, durationSeconds: approved.durationSeconds,
    cancelable: approved.cancelable, useOracle: approved.useOracle,
    minDeposit: approved.minDeposit, maxDeposit: approved.maxDeposit } };
  errors.push(...validateOverrides(trusted, { ...draft.overrides },
    options.isRecipientValid ?? isRecipientShapeValid));
  return errors;
}

export interface CurrentTemplateState {
  deprecated: boolean;
  /** Latest published version, when known. Newer ≠ blocked (pinning). */
  latestVersion?: number; templateId?: number;
}

/**
 * Submit gate against the template's *current* state: deprecated since
 * cloning blocks with a refresh prompt; a newer version only warns,
 * because the draft's pinned lineage is honoured as-is.
 */
export function validateDraftForSubmit(
  draft: TemplateDraft, current: CurrentTemplateState,
  options: { isRecipientValid?: RecipientValidator; nowSeconds?: bigint;
    /** Freshly-read approved template; when given, locked fields are verified against it. */
    approvedTemplate?: ApprovedTemplate | null } = {}
): { ok: boolean; errors: DraftFieldError[]; warnings: string[]; refreshRequired: boolean } {
  const errors: DraftFieldError[] = [];
  const warnings: string[] = [];
  const isValid = options.isRecipientValid ?? isRecipientShapeValid;
  if (current.templateId !== undefined && current.templateId !== draft.lineage.templateId)
    errors.push({ field: "lineage", code: "LINEAGE_MISMATCH",
      message: `Draft lineage is template ${draft.lineage.templateId}, not ${current.templateId}.` });
  if (current.deprecated)
    errors.push({ field: "lineage", code: "TEMPLATE_DEPRECATED", action: "refresh",
      message: `Template ${draft.lineage.templateId} v${draft.lineage.templateVersion} was deprecated after this draft was cloned. Refresh and re-clone from a current template before submitting.` });
  if (current.latestVersion !== undefined && current.latestVersion > draft.lineage.templateVersion)
    warnings.push(`Template ${draft.lineage.templateId} v${current.latestVersion} is available; this draft stays pinned to v${draft.lineage.templateVersion}.`);
  if (options.approvedTemplate !== undefined)
    errors.push(...verifyDraftAgainstApprovedTemplate(draft, options.approvedTemplate,
      { isRecipientValid: isValid }));
  else
    errors.push(...validateOverrides(draft, { ...draft.overrides }, isValid));
  const eff = effectiveValues(draft);
  if (eff.deposit === undefined)
    errors.push({ field: "deposit", code: "MISSING_FIELD",
      message: `Deposit is required (template bounds ${draft.base.minDeposit}..=${draft.base.maxDeposit}).` });
  if (!eff.recipient)
    errors.push({ field: "recipient", code: "MISSING_FIELD", message: "Recipient is required." });
  else if (!isValid(eff.recipient) && !errors.some((e) => e.field === "recipient"))
    errors.push({ field: "recipient", code: "INVALID_RECIPIENT", message: RECIPIENT_MSG });
  if (options.nowSeconds !== undefined && eff.startTime !== undefined && eff.startTime < options.nowSeconds)
    errors.push({ field: "startTime", code: "INVALID_START_TIME",
      message: `Start time ${eff.startTime} is in the past (now ${options.nowSeconds}).` });
  return { ok: errors.length === 0, errors, warnings,
    refreshRequired: errors.some((e) => e.action === "refresh") };
}

export interface InstantiationPayload {
  templateId: number; templateVersion: number; token: string; deposit: bigint;
  recipient: string;
  /** Null = start immediately at submission. */
  startTime: bigint | null; endTime: bigint | null;
  durationSeconds: bigint; cancelable: boolean; useOracle: boolean;
  /** Floor(deposit / duration), matching contract accrual. */
  ratePerSecond: bigint;
  /** deposit - rate*duration; streamed only via the final clamp. */
  rateRemainder: bigint;
}

/** Build the instantiation payload; throws on an incomplete/invalid draft. */
export function buildInstantiationPayload(
  draft: TemplateDraft,
  options: { isRecipientValid?: RecipientValidator;
    approvedTemplate?: ApprovedTemplate | null } = {}
): InstantiationPayload {
  const { ok, errors } = validateDraftForSubmit(draft,
    { deprecated: options.approvedTemplate?.deprecated ?? false }, options);
  if (!ok)
    throw new TemplateCloneError("INVALID_DRAFT",
      `Draft is not submittable: ${errors.map((e) => e.message).join(" ")}`);
  const eff = effectiveValues(draft);
  const deposit = eff.deposit as bigint;
  const duration = draft.base.durationSeconds;
  const ratePerSecond = deposit / duration;
  return {
    templateId: draft.lineage.templateId, templateVersion: draft.lineage.templateVersion,
    token: draft.base.token, deposit, recipient: eff.recipient as string,
    startTime: eff.startTime ?? null,
    endTime: eff.startTime === undefined ? null : eff.startTime + duration,
    durationSeconds: duration, cancelable: draft.base.cancelable, useOracle: draft.base.useOracle,
    ratePerSecond, rateRemainder: deposit - ratePerSecond * duration,
  };
}

// --- Versioned JSON export / import (fail closed) -------------------------

export type TemplateDraftImportErrorCode =
  | "MALFORMED_JSON" | "FUTURE_SCHEMA" | "UNSUPPORTED_SCHEMA" | "INVALID_FIELD";

export class TemplateDraftImportError extends Error {
  readonly code: TemplateDraftImportErrorCode; readonly field?: string;
  constructor(code: TemplateDraftImportErrorCode, message: string, field?: string) {
    super(message); this.name = "TemplateDraftImportError"; this.code = code;
    if (field !== undefined) this.field = field;
  }
}

export function exportDraftJson(draft: TemplateDraft): string {
  const { base: b, overrides: o } = draft;
  const s = (v?: bigint) => (v === undefined ? null : String(v));
  return JSON.stringify({
    kind: "template-draft", schemaVersion: draft.schemaVersion,
    mode: draft.mode, depth: draft.depth, lineage: draft.lineage,
    base: { token: b.token, durationSeconds: String(b.durationSeconds), cancelable: b.cancelable,
      useOracle: b.useOracle, minDeposit: String(b.minDeposit), maxDeposit: String(b.maxDeposit),
      defaultDeposit: s(b.defaultDeposit), defaultRecipient: b.defaultRecipient ?? null,
      defaultStartTime: s(b.defaultStartTime) },
    overrides: { deposit: s(o.deposit), recipient: o.recipient ?? null, startTime: s(o.startTime) },
  }, null, 2);
}

function invalid(field: string, why: string): never {
  throw new TemplateDraftImportError("INVALID_FIELD", `Invalid draft field "${field}": ${why}.`, field);
}

function parseBigint(value: unknown, field: string, optional = false): bigint | undefined {
  if (value === null || value === undefined) {
    if (optional) return undefined;
    invalid(field, "is required");
  }
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) invalid(field, "must be an integer string");
  return BigInt(value as string);
}

const opt = <T>(key: string, value: T | undefined): Record<string, T> =>
  value === undefined ? {} : { [key]: value };

/** Import an exported draft. Malformed or future-schema input fails closed. */
export function importDraftJson(json: string): TemplateDraft {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch {
    throw new TemplateDraftImportError("MALFORMED_JSON", "Draft JSON could not be parsed.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new TemplateDraftImportError("MALFORMED_JSON", "Draft JSON must be an object.");
  const root = parsed as Record<string, unknown>;
  if (root.kind !== "template-draft") invalid("kind", 'must be "template-draft"');
  if (typeof root.schemaVersion !== "number" || !Number.isInteger(root.schemaVersion))
    invalid("schemaVersion", "must be an integer");
  if ((root.schemaVersion as number) > TEMPLATE_DRAFT_SCHEMA_VERSION)
    throw new TemplateDraftImportError("FUTURE_SCHEMA",
      `Draft schema v${root.schemaVersion} is newer than supported v${TEMPLATE_DRAFT_SCHEMA_VERSION}; upgrade before importing.`);
  if (root.schemaVersion !== TEMPLATE_DRAFT_SCHEMA_VERSION)
    throw new TemplateDraftImportError("UNSUPPORTED_SCHEMA",
      `Draft schema v${root.schemaVersion} is not supported.`);
  if (root.mode !== "clone" && root.mode !== "inherit") invalid("mode", 'must be "clone" or "inherit"');
  if (typeof root.depth !== "number" || !Number.isInteger(root.depth) ||
      root.depth < 0 || root.depth > MAX_INHERITANCE_DEPTH)
    invalid("depth", `must be an integer within 0..=${MAX_INHERITANCE_DEPTH}`);
  const lineage = root.lineage as Record<string, unknown> | undefined;
  if (!lineage || typeof lineage !== "object") invalid("lineage", "is required");
  for (const key of ["templateId", "templateVersion"] as const) {
    const v = (lineage as Record<string, unknown>)[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0)
      invalid(`lineage.${key}`, "must be a positive integer");
  }
  const b = root.base as Record<string, unknown> | undefined;
  if (!b || typeof b !== "object") invalid("base", "is required");
  if (typeof b.token !== "string" || !b.token) invalid("base.token", "must be a non-empty string");
  if (typeof b.cancelable !== "boolean") invalid("base.cancelable", "must be a boolean");
  if (typeof b.useOracle !== "boolean") invalid("base.useOracle", "must be a boolean");
  if (b.defaultRecipient != null && typeof b.defaultRecipient !== "string")
    invalid("base.defaultRecipient", "must be a string or null");
  const o = root.overrides as Record<string, unknown> | undefined;
  if (!o || typeof o !== "object") invalid("overrides", "is required");
  for (const key of Object.keys(o))
    if (!OVERRIDABLE.has(key)) invalid(`overrides.${key}`, "is not an overridable field");
  if (o.recipient != null && typeof o.recipient !== "string")
    invalid("overrides.recipient", "must be a string or null");

  const draft: TemplateDraft = {
    schemaVersion: 1, mode: root.mode as TemplateDraftMode, depth: root.depth as number,
    lineage: { templateId: lineage!.templateId as number,
      templateVersion: lineage!.templateVersion as number },
    base: {
      token: b.token as string,
      durationSeconds: parseBigint(b.durationSeconds, "base.durationSeconds") as bigint,
      cancelable: b.cancelable as boolean, useOracle: b.useOracle as boolean,
      minDeposit: parseBigint(b.minDeposit, "base.minDeposit") as bigint,
      maxDeposit: parseBigint(b.maxDeposit, "base.maxDeposit") as bigint,
      ...opt("defaultDeposit", parseBigint(b.defaultDeposit, "base.defaultDeposit", true)),
      ...opt("defaultRecipient", typeof b.defaultRecipient === "string" ? b.defaultRecipient : undefined),
      ...opt("defaultStartTime", parseBigint(b.defaultStartTime, "base.defaultStartTime", true)),
    },
    overrides: {
      ...opt("deposit", parseBigint(o.deposit, "overrides.deposit", true)),
      ...opt("recipient", typeof o.recipient === "string" ? o.recipient : undefined),
      ...opt("startTime", parseBigint(o.startTime, "overrides.startTime", true)),
    },
  };
  // Same sanity + bounds checks as a fresh clone: no unearned trust.
  try {
    assertTemplateSane({ id: draft.lineage.templateId,
      version: draft.lineage.templateVersion, ...draft.base });
  } catch (error) {
    invalid("base", error instanceof Error ? error.message : "is inconsistent");
  }
  const errors = validateOverrides(draft, { ...draft.overrides }, isRecipientShapeValid);
  if (errors.length > 0) invalid(`overrides.${errors[0].field}`, errors[0].message);
  return draft;
}
