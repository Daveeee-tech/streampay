/**
 * Versioned JSON export/import of a stream template parameter set
 * (`contracts/streaming-payments/src/templates.rs`, `StreamTemplate`).
 *
 * Operators design a template preset (token, duration, cancelable,
 * use_oracle, min/max deposit) in one browser or network and re-type it by
 * hand elsewhere, inviting transcription errors in deposit bounds and token
 * addresses. This module serializes that parameter set to a schema-versioned
 * JSON envelope and re-imports it with strict, field-level validation so the
 * receiving side can preview and review before anything is applied.
 *
 * The envelope carries no personal data: no recipients, no names beyond an
 * optional user-chosen `label`, and no stream ids of live streams.
 *
 * Security / guardrails:
 *  - Pure JSON.parse — no `eval`, no Function, no evaluation of imported content.
 *  - File-size cap enforced before parsing (oversized input rejected).
 *  - Amounts are decimal strings (i128/u64 exceed safe-integer range); JSON
 *    numbers are accepted only when exactly representable, never rounded.
 *  - Stellar addresses validated with StrKey checksum, never a prefix check.
 *  - Unknown major schema versions rejected; minor-version unknown fields are
 *    reported as warnings and ignored (documented rule, forward compatible).
 *  - Import never auto-submits or auto-approves: it returns the parsed values
 *    plus warnings for the caller to preview/apply explicitly.
 *
 * The `template-clone.ts` draft format is intentionally distinct
 * (`kind: "template-draft"`, lineage-based, governed overrides). This envelope
 * is the raw `StreamTemplate` parameter set for cross-environment sharing.
 */

import { StrKey } from "@stellar/stellar-sdk";

import { MAX_DURATION_SECONDS } from "../protocol-limits.ts";

/** Envelope kind, so a draft export is never mistaken for a template set. */
export const TEMPLATE_JSON_KIND = "stream-template";

/** Current schema version. Bumps on breaking changes to the envelope shape. */
export const TEMPLATE_JSON_SCHEMA_VERSION = 1;

/** Supported major versions. Unknown majors are rejected (fail closed). */
export const TEMPLATE_JSON_SUPPORTED_MAJORS = [1];

/** Hard cap on envelope size before parsing (64 KiB). */
export const TEMPLATE_JSON_MAX_BYTES = 64 * 1024;

export type TemplateNetwork = "testnet" | "public" | "unknown";

/** One field-level validation problem on the imported envelope. */
export interface TemplateJsonFieldIssue {
  /** Dot-path into the envelope, e.g. `template.token` or `schemaVersion`. */
  field: string;
  message: string;
  code:
    | "MALFORMED_JSON"
    | "OVER_SIZE"
    | "UNSUPPORTED_SCHEMA"
    | "FUTURE_SCHEMA"
    | "INVALID_FIELD";
}

/** Throw on hard failures (malformed JSON, size, schema). */
export class TemplateJsonImportError extends Error {
  readonly code: TemplateJsonFieldIssue["code"];
  readonly field?: string;
  constructor(code: TemplateJsonFieldIssue["code"], message: string, field?: string) {
    super(message);
    this.name = "TemplateJsonImportError";
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

/** Raw envelope shape before field-level validation. */
export interface TemplateJsonEnvelope {
  kind: string;
  schemaVersion: unknown;
  network: unknown;
  label?: unknown;
  template: unknown;
  [key: string]: unknown;
}

/** The validated template parameter set, ready to pre-fill a form/preset. */
export interface TemplateValues {
  id: number;
  version: number;
  token: string;
  /** Duration in seconds, decimal string. */
  durationSeconds: string;
  cancelable: boolean;
  useOracle: boolean;
  /** Minimum deposit, smallest units, decimal string. */
  minDeposit: string;
  /** Maximum deposit, smallest units, decimal string. */
  maxDeposit: string;
}

/** Result of a successful import: values plus non-fatal warnings. */
export interface TemplateJsonImportResult {
  values: TemplateValues;
  warnings: string[];
  /** True when the envelope's network differs from the current app network. */
  networkMismatch: boolean;
}

/** Serialize a template parameter set to the schema-versioned envelope. */
export function exportTemplateJson(
  values: TemplateValues,
  options: { network?: TemplateNetwork; label?: string } = {}
): string {
  const envelope: TemplateJsonEnvelope = {
    kind: TEMPLATE_JSON_KIND,
    schemaVersion: TEMPLATE_JSON_SCHEMA_VERSION,
    network: options.network ?? "unknown",
    ...(options.label !== undefined ? { label: options.label } : {}),
    template: {
      id: values.id,
      version: values.version,
      token: values.token,
      durationSeconds: values.durationSeconds,
      cancelable: values.cancelable,
      useOracle: values.useOracle,
      minDeposit: values.minDeposit,
      maxDeposit: values.maxDeposit,
    },
  };
  return JSON.stringify(envelope, null, 2);
}

/** Copy envelope text to the clipboard. Returns the byte count written. */
export async function copyTemplateJsonToClipboard(text: string): Promise<number> {
  const bytes = new TextEncoder().encode(text).byteLength;
  await navigator.clipboard.writeText(text);
  return bytes;
}

/** Field path helper for building issues. */
function field(...parts: string[]): string {
  return parts.join(".");
}

function invalid(field: string, why: string): never {
  throw new TemplateJsonImportError("INVALID_FIELD", `Invalid ${field}: ${why}.`, field);
}

function hard(code: TemplateJsonFieldIssue["code"], message: string, field?: string): never {
  throw new TemplateJsonImportError(code, message, field);
}

/** Parse a non-negative integer amount field; strings preferred, numbers only when exact. */
function parseAmount(value: unknown, fieldPath: string, optional = false): string | undefined {
  if (value === null || value === undefined) {
    if (optional) return undefined;
    invalid(fieldPath, "is required");
  }
  if (typeof value === "string") {
    if (!/^\d+$/.test(value)) invalid(fieldPath, "must be a non-negative integer string");
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value) || value < 0) {
      invalid(fieldPath, "number amounts are only accepted when exactly representable as a non-negative integer");
    }
    return String(value);
  }
  invalid(fieldPath, "must be a decimal string (numbers accepted only when exactly representable)");
}

/** Parse a positive integer amount (> 0). */
function parsePositiveAmount(value: unknown, fieldPath: string): string {
  const text = parseAmount(value, fieldPath);
  if (text === undefined) invalid(fieldPath, "is required");
  if (BigInt(text) <= 0n) invalid(fieldPath, "must be greater than zero");
  return text;
}

/** Validate a Stellar account or contract address via StrKey checksum. */
function validateStellarAddress(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || !value.trim()) invalid(fieldPath, "must be a non-empty string");
  const trimmed = value.trim();
  if (!StrKey.isValidEd25519PublicKey(trimmed) && !StrKey.isValidContract(trimmed)) {
    invalid(fieldPath, "must be a valid Stellar account (G…) or contract (C…) address with a valid checksum");
  }
  return trimmed;
}

/** Parse a boolean field. */
function parseBoolean(value: unknown, fieldPath: string, optional = false): boolean | undefined {
  if (value === null || value === undefined) {
    if (optional) return undefined;
    invalid(fieldPath, "is required");
  }
  if (typeof value !== "boolean") invalid(fieldPath, "must be a boolean");
  return value;
}

/** Parse a non-negative integer id/version field; absent defaults to 0. */
function parseId(value: unknown, fieldPath: string): number {
  if (value === null || value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    invalid(fieldPath, "must be a non-negative integer");
  }
  return value;
}

/** Collect warnings for unknown (non-schema) fields at root and inside `template`. */
function collectUnknownFields(
  envelope: TemplateJsonEnvelope,
  values: TemplateValues,
  warnings: string[]
): void {
  const knownRoot = new Set([
    "kind", "schemaVersion", "network", "label", "template",
  ]);
  const knownTemplate = new Set([
    "id", "version", "token", "durationSeconds", "cancelable", "useOracle", "minDeposit", "maxDeposit",
  ]);
  for (const key of Object.keys(envelope)) {
    if (!knownRoot.has(key)) warnings.push(`Ignored unknown field "${key}".`);
  }
  const tmpl = envelope.template;
  if (tmpl && typeof tmpl === "object" && !Array.isArray(tmpl)) {
    for (const key of Object.keys(tmpl as Record<string, unknown>)) {
      if (!knownTemplate.has(key)) warnings.push(`Ignored unknown field "template.${key}".`);
    }
  }
}

/**
 * Import and strictly validate a template parameter-set envelope.
 *
 * Throws `TemplateJsonImportError` on hard failures (malformed JSON, size cap,
 * unsupported schema). Returns values plus warnings for non-fatal issues
 * (unknown fields, network mismatch). Caller previews and applies explicitly;
 * nothing is auto-submitted.
 */
export function importTemplateJson(
  json: string,
  options: { currentNetwork: TemplateNetwork; maxBytes?: number }
): TemplateJsonImportResult {
  const { currentNetwork, maxBytes = TEMPLATE_JSON_MAX_BYTES } = options;

  // Size cap enforced before parsing: reject oversized input without
  // evaluating its contents.
  const byteLength = new TextEncoder().encode(json).byteLength;
  if (byteLength > maxBytes) {
    hard("OVER_SIZE", `Import is ${byteLength} bytes, over the ${maxBytes}-byte cap.`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    hard("MALFORMED_JSON", "Template JSON could not be parsed.");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    hard("MALFORMED_JSON", "Template JSON must be an object.");
  }
  const envelope = raw as TemplateJsonEnvelope;

  if (envelope.kind !== TEMPLATE_JSON_KIND) {
    invalid("kind", `must be "${TEMPLATE_JSON_KIND}"`);
  }

  // Schema version: reject unknown majors, accept supported majors.
  if (typeof envelope.schemaVersion !== "number" || !Number.isInteger(envelope.schemaVersion)) {
    invalid("schemaVersion", "must be an integer");
  }
  const major = envelope.schemaVersion;
  if (!TEMPLATE_JSON_SUPPORTED_MAJORS.includes(major)) {
    if (major > TEMPLATE_JSON_SCHEMA_VERSION) {
      hard("FUTURE_SCHEMA", `Template schema v${major} is newer than supported v${TEMPLATE_JSON_SCHEMA_VERSION}; upgrade before importing.`, "schemaVersion");
    }
    hard("UNSUPPORTED_SCHEMA", `Template schema v${major} is not supported.`, "schemaVersion");
  }

  const network: TemplateNetwork =
    envelope.network === "testnet" || envelope.network === "public"
      ? envelope.network
      : "unknown";
  // Treat unknown/missing/invalid network labels as a mismatch so imports
  // without a verified matching network always require explicit confirmation.
  const networkMismatch = network === "unknown" || network !== currentNetwork;

  const tmpl = envelope.template;
  if (typeof tmpl !== "object" || tmpl === null || Array.isArray(tmpl)) {
    invalid("template", "must be an object");
  }
  const t = tmpl as Record<string, unknown>;

  const id = parseId(t.id, "template.id");
  const version = parseId(t.version, "template.version");
  const token = validateStellarAddress(t.token, "template.token");
  const durationSeconds = parsePositiveAmount(t.durationSeconds, "template.durationSeconds");
  const cancelable = parseBoolean(t.cancelable, "template.cancelable") as boolean;
  const useOracle = parseBoolean(t.useOracle, "template.useOracle") as boolean;
  const minDeposit = parsePositiveAmount(t.minDeposit, "template.minDeposit");
  const maxDeposit = parsePositiveAmount(t.maxDeposit, "template.maxDeposit");

  // Duration must fit the protocol cap (u64 seconds, contract MAX_DURATION_SECONDS).
  const durationBig = BigInt(durationSeconds);
  if (durationBig > BigInt(MAX_DURATION_SECONDS)) {
    invalid("template.durationSeconds", `exceeds the protocol maximum of ${MAX_DURATION_SECONDS} seconds`);
  }

  // Deposit bounds: min > 0 (already enforced), max >= min.
  if (BigInt(maxDeposit) < BigInt(minDeposit)) {
    invalid("template.maxDeposit", `must be >= minDeposit (${minDeposit})`);
  }

  const values: TemplateValues = {
    id, version, token, durationSeconds, cancelable, useOracle, minDeposit, maxDeposit,
  };

  const warnings: string[] = [];
  collectUnknownFields(envelope, values, warnings);
  if (networkMismatch) {
    const exportedLabel =
      network === "testnet"
        ? "Testnet"
        : network === "public"
          ? "the Public Network"
          : "an unknown or unspecified network";
    const currentLabel =
      currentNetwork === "testnet"
        ? "Testnet"
        : currentNetwork === "public"
          ? "the Public Network"
          : "an unknown network";
    warnings.push(
      `Exported on ${exportedLabel} ` +
      `but this app is on ${currentLabel}. Token addresses and policy bounds are network-specific — review before applying.`
    );
  }

  return { values, warnings, networkMismatch };
}
