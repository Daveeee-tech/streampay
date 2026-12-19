/**
 * Off-chain Travel-Rule-style metadata exchange schema, validation, and JSON
 * export/import (#805).
 *
 * Design invariants:
 * 1. Data-format aid only — NOT legal or regulatory compliance advice.
 * 2. Zero on-chain or default server-side storage: StreamPay never writes
 *    originator/beneficiary PII into Soroban memos, contract calls, or events.
 * 3. Packets bind to a stream by reference only (`stream_id` + `tx_hash`).
 * 4. Threshold logic is strictly operator-configured; no jurisdiction is
 *    hard-coded as authoritative.
 * 5. Data minimization: fields are collected only when the operator enables
 *    the feature.
 * 6. Encryption-in-transit is the operator's responsibility when transmitting
 *    exported packets over their chosen counterparty channel (e.g., TLS/PGP/SFTP/TRP).
 */

export const TRAVEL_RULE_SCHEMA_VERSION = "1.0.0" as const;
export const SUPPORTED_TRAVEL_RULE_VERSIONS = [TRAVEL_RULE_SCHEMA_VERSION] as const;

export const TRAVEL_RULE_CHANNEL_NOTICE: string =
  "Off-chain metadata packet only. StreamPay stores none of this data on-chain or server-side by default. " +
  "This is a data-format aid, not regulatory compliance. Operators are responsible for encryption-in-transit " +
  "and counterparty verification over their chosen transmission channel.";

export interface TravelRuleParty {
  /** Full legal or registered entity name. */
  name: string;
  /** Account identifier (e.g. Stellar G.../C... address or VASP account reference). */
  account_number: string;
  /** Optional originating/beneficiary institution or VASP name. */
  institution_name?: string;
  /** Optional 20-character ISO 17442 Legal Entity Identifier (LEI). */
  institution_lei?: string;
  /** Optional ISO 3166-1 alpha-2 country code (e.g. "US", "DE", "NG"). */
  country?: string;
  /** Optional postal address (collected only when required by operator policy). */
  postal_address?: string;
  /** Optional national/tax identifier (collected only when required by operator policy). */
  national_id?: string;
}

export interface TravelRuleReference {
  /** On-chain StreamPay stream identifier (reference only). */
  stream_id: string;
  /** 64-char hex Stellar transaction hash (reference only). */
  tx_hash: string;
  /** Asset code (e.g. "USDC", "EURC", "XLM"). */
  asset_code: string;
  /** Transfer amount as an unsigned decimal string. */
  amount: string;
}

export interface TravelRuleThresholdConfig {
  /** Feature gate for data minimization: false => do not collect or emit packet. */
  enabled: boolean;
  /**
   * Operator-configured threshold as an unsigned decimal string (no jurisdiction
   * is hard-coded as authoritative).
   */
  threshold_amount: string;
  /** Optional operator-chosen valuation label (e.g. "USD", "EUR", "USDC"). */
  threshold_currency?: string;
  /** Optional operator note describing their chosen encrypted transport channel. */
  channel_description?: string;
}

export interface TravelRuleOperatorThresholdMeta {
  threshold_amount: string;
  threshold_currency?: string;
  triggered: boolean;
}

export interface TravelRulePacket {
  schema_version: typeof TRAVEL_RULE_SCHEMA_VERSION;
  packet_id: string;
  created_at: string;
  reference: TravelRuleReference;
  originator: TravelRuleParty;
  beneficiary: TravelRuleParty;
  operator_threshold?: TravelRuleOperatorThresholdMeta;
  channel_notice: string;
}

export interface TravelRuleFieldError {
  path: string;
  code:
    | "required"
    | "invalid_type"
    | "invalid_format"
    | "too_long"
    | "unsupported_future_version"
    | "unsupported_version"
    | "invalid_json";
  message: string;
}

export type TravelRuleValidationResult =
  | { valid: true; packet: TravelRulePacket; errors: [] }
  | { valid: false; errors: TravelRuleFieldError[] };

const TX_HASH_REGEX = /^[0-9a-fA-F]{64}$/;
const ISO_COUNTRY_REGEX = /^[A-Z]{2}$/;
const LEI_REGEX = /^[A-Z0-9]{20}$/;
const UNSIGNED_DECIMAL_REGEX = /^\d+(?:\.\d+)?$/;
const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Compares two unsigned decimal strings (e.g. "1000.50" vs "1000") without
 * floating-point precision loss.
 */
export function compareDecimalStrings(a: string, b: string): -1 | 0 | 1 {
  if (!UNSIGNED_DECIMAL_REGEX.test(a) || !UNSIGNED_DECIMAL_REGEX.test(b)) {
    throw new Error(`Invalid unsigned decimal string comparison: "${a}" vs "${b}"`);
  }
  const [aIntRaw, aFrac = ""] = a.split(".");
  const [bIntRaw, bFrac = ""] = b.split(".");
  const aInt = aIntRaw.replace(/^0+/, "") || "0";
  const bInt = bIntRaw.replace(/^0+/, "") || "0";

  if (aInt.length !== bInt.length) {
    return aInt.length < bInt.length ? -1 : 1;
  }
  if (aInt !== bInt) {
    return aInt < bInt ? -1 : 1;
  }

  const maxFrac = Math.max(aFrac.length, bFrac.length);
  const aFracPadded = aFrac.padEnd(maxFrac, "0");
  const bFracPadded = bFrac.padEnd(maxFrac, "0");
  if (aFracPadded === bFracPadded) return 0;
  return aFracPadded < bFracPadded ? -1 : 1;
}

/**
 * Evaluates whether travel-rule metadata collection should be prompted based
 * strictly on operator-configured settings. Never hard-codes any jurisdiction.
 */
export function shouldCollectTravelRuleData(
  amount: string | bigint,
  config: TravelRuleThresholdConfig
): boolean {
  if (!config.enabled) return false;
  const amountStr = typeof amount === "bigint" ? amount.toString() : amount.trim();
  const thresholdStr = config.threshold_amount.trim();
  if (!UNSIGNED_DECIMAL_REGEX.test(amountStr) || !UNSIGNED_DECIMAL_REGEX.test(thresholdStr)) {
    return false;
  }
  return compareDecimalStrings(amountStr, thresholdStr) >= 0;
}

function validateVersion(
  raw: unknown,
  errors: TravelRuleFieldError[]
): raw is typeof TRAVEL_RULE_SCHEMA_VERSION {
  if (typeof raw !== "string" || raw.trim() === "") {
    errors.push({
      path: "schema_version",
      code: "required",
      message: "schema_version is required.",
    });
    return false;
  }

  const match = SEMVER_REGEX.exec(raw.trim());
  if (!match) {
    errors.push({
      path: "schema_version",
      code: "invalid_format",
      message: `schema_version must be semver (expected "${TRAVEL_RULE_SCHEMA_VERSION}").`,
    });
    return false;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const [curMajor, curMinor, curPatch] = TRAVEL_RULE_SCHEMA_VERSION.split(".").map(Number);

  if (
    major > curMajor ||
    (major === curMajor && minor > curMinor) ||
    (major === curMajor && minor === curMinor && patch > curPatch)
  ) {
    errors.push({
      path: "schema_version",
      code: "unsupported_future_version",
      message: `Unsupported future schema version "${raw}". This client supports up to "${TRAVEL_RULE_SCHEMA_VERSION}". Please upgrade before importing.`,
    });
    return false;
  }

  if (raw !== TRAVEL_RULE_SCHEMA_VERSION) {
    errors.push({
      path: "schema_version",
      code: "unsupported_version",
      message: `Unsupported schema version "${raw}". Expected "${TRAVEL_RULE_SCHEMA_VERSION}".`,
    });
    return false;
  }

  return true;
}

function validateOptionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  maxLength: number,
  errors: TravelRuleFieldError[],
  pattern?: { regex: RegExp; description: string }
): string | undefined {
  const val = obj[key];
  if (val === undefined || val === null || val === "") return undefined;
  if (typeof val !== "string") {
    errors.push({ path, code: "invalid_type", message: `${path} must be a string.` });
    return undefined;
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    errors.push({
      path,
      code: "too_long",
      message: `${path} must be at most ${maxLength} characters.`,
    });
    return undefined;
  }
  if (pattern && !pattern.regex.test(trimmed)) {
    errors.push({
      path,
      code: "invalid_format",
      message: `${path} ${pattern.description}.`,
    });
    return undefined;
  }
  return trimmed;
}

function validateRequiredString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  maxLength: number,
  errors: TravelRuleFieldError[],
  pattern?: { regex: RegExp; description: string }
): string {
  const val = obj[key];
  if (typeof val !== "string" || val.trim() === "") {
    errors.push({ path, code: "required", message: `${path} is required.` });
    return "";
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    errors.push({
      path,
      code: "too_long",
      message: `${path} must be at most ${maxLength} characters.`,
    });
    return trimmed;
  }
  if (pattern && !pattern.regex.test(trimmed)) {
    errors.push({
      path,
      code: "invalid_format",
      message: `${path} ${pattern.description}.`,
    });
    return trimmed;
  }
  return trimmed;
}

function validateParty(
  raw: unknown,
  prefix: "originator" | "beneficiary",
  errors: TravelRuleFieldError[]
): TravelRuleParty | null {
  if (!isPlainObject(raw)) {
    errors.push({
      path: prefix,
      code: raw === undefined ? "required" : "invalid_type",
      message: `${prefix} must be an object.`,
    });
    return null;
  }

  const name = validateRequiredString(raw, "name", `${prefix}.name`, 140, errors);
  const account_number = validateRequiredString(
    raw,
    "account_number",
    `${prefix}.account_number`,
    128,
    errors
  );
  const institution_name = validateOptionalString(
    raw,
    "institution_name",
    `${prefix}.institution_name`,
    140,
    errors
  );
  const institution_lei = validateOptionalString(
    raw,
    "institution_lei",
    `${prefix}.institution_lei`,
    20,
    errors,
    { regex: LEI_REGEX, description: "must be a 20-character uppercase alphanumeric LEI" }
  );
  const country = validateOptionalString(raw, "country", `${prefix}.country`, 2, errors, {
    regex: ISO_COUNTRY_REGEX,
    description: "must be a 2-letter uppercase ISO 3166-1 alpha-2 country code",
  });
  const postal_address = validateOptionalString(
    raw,
    "postal_address",
    `${prefix}.postal_address`,
    256,
    errors
  );
  const national_id = validateOptionalString(
    raw,
    "national_id",
    `${prefix}.national_id`,
    64,
    errors
  );

  return {
    name,
    account_number,
    ...(institution_name !== undefined ? { institution_name } : {}),
    ...(institution_lei !== undefined ? { institution_lei } : {}),
    ...(country !== undefined ? { country } : {}),
    ...(postal_address !== undefined ? { postal_address } : {}),
    ...(national_id !== undefined ? { national_id } : {}),
  };
}

function validateReference(
  raw: unknown,
  errors: TravelRuleFieldError[]
): TravelRuleReference | null {
  if (!isPlainObject(raw)) {
    errors.push({
      path: "reference",
      code: raw === undefined ? "required" : "invalid_type",
      message: "reference must be an object.",
    });
    return null;
  }

  const stream_id = validateRequiredString(raw, "stream_id", "reference.stream_id", 64, errors);
  const tx_hash = validateRequiredString(raw, "tx_hash", "reference.tx_hash", 64, errors, {
    regex: TX_HASH_REGEX,
    description: "must be a 64-character hex Stellar transaction hash",
  });
  const asset_code = validateRequiredString(
    raw,
    "asset_code",
    "reference.asset_code",
    32,
    errors
  );
  const amount = validateRequiredString(raw, "amount", "reference.amount", 64, errors, {
    regex: UNSIGNED_DECIMAL_REGEX,
    description: "must be an unsigned decimal string",
  });

  return { stream_id, tx_hash, asset_code, amount };
}

/**
 * Validates an untrusted object against the versioned Travel-Rule packet schema.
 * Returns field-level errors on rejection.
 */
export function validateTravelRulePacket(input: unknown): TravelRuleValidationResult {
  if (!isPlainObject(input)) {
    return {
      valid: false,
      errors: [{ path: "", code: "invalid_type", message: "Packet must be a JSON object." }],
    };
  }

  const errors: TravelRuleFieldError[] = [];
  validateVersion(input.schema_version, errors);

  const packet_id = validateRequiredString(input, "packet_id", "packet_id", 128, errors);
  const created_at = validateRequiredString(input, "created_at", "created_at", 64, errors);
  if (created_at && Number.isNaN(Date.parse(created_at))) {
    errors.push({
      path: "created_at",
      code: "invalid_format",
      message: "created_at must be a valid ISO-8601 timestamp.",
    });
  }

  const reference = validateReference(input.reference, errors);
  const originator = validateParty(input.originator, "originator", errors);
  const beneficiary = validateParty(input.beneficiary, "beneficiary", errors);

  let operator_threshold: TravelRuleOperatorThresholdMeta | undefined;
  if (input.operator_threshold !== undefined) {
    if (!isPlainObject(input.operator_threshold)) {
      errors.push({
        path: "operator_threshold",
        code: "invalid_type",
        message: "operator_threshold must be an object.",
      });
    } else {
      const threshold_amount = validateRequiredString(
        input.operator_threshold,
        "threshold_amount",
        "operator_threshold.threshold_amount",
        64,
        errors,
        {
          regex: UNSIGNED_DECIMAL_REGEX,
          description: "must be an unsigned decimal string",
        }
      );
      const threshold_currency = validateOptionalString(
        input.operator_threshold,
        "threshold_currency",
        "operator_threshold.threshold_currency",
        16,
        errors
      );
      const triggered = input.operator_threshold.triggered;
      if (typeof triggered !== "boolean") {
        errors.push({
          path: "operator_threshold.triggered",
          code: "invalid_type",
          message: "operator_threshold.triggered must be a boolean.",
        });
      } else {
        operator_threshold = {
          threshold_amount,
          ...(threshold_currency !== undefined ? { threshold_currency } : {}),
          triggered,
        };
      }
    }
  }

  const channel_notice =
    typeof input.channel_notice === "string" && input.channel_notice.trim() !== ""
      ? input.channel_notice.trim()
      : TRAVEL_RULE_CHANNEL_NOTICE;

  if (errors.length > 0 || !reference || !originator || !beneficiary) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    errors: [],
    packet: {
      schema_version: TRAVEL_RULE_SCHEMA_VERSION,
      packet_id,
      created_at,
      reference,
      originator,
      beneficiary,
      ...(operator_threshold ? { operator_threshold } : {}),
      channel_notice,
    },
  };
}

/**
 * Serializes a validated Travel-Rule packet to pretty-printed JSON.
 * Throws if validation fails.
 */
export function exportTravelRulePacket(packet: TravelRulePacket): string {
  const result = validateTravelRulePacket(packet);
  if (!result.valid) {
    const summary = result.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
    throw new Error(`Cannot export invalid travel-rule packet: ${summary}`);
  }
  return JSON.stringify(result.packet, null, 2);
}

/**
 * Parses and validates a JSON-encoded Travel-Rule packet.
 * Rejects malformed JSON and unsupported future schema versions gracefully.
 */
export function importTravelRulePacket(jsonText: string): TravelRuleValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return {
      valid: false,
      errors: [
        {
          path: "",
          code: "invalid_json",
          message: err instanceof Error ? `Invalid JSON: ${err.message}` : "Invalid JSON.",
        },
      ],
    };
  }
  return validateTravelRulePacket(parsed);
}

/**
 * Returns ONLY the public on-chain correlation reference (`stream_id` + `tx_hash`).
 * Personal data is stripped by construction.
 */
export function buildOnchainReferenceOnly(packet: TravelRulePacket): {
  stream_id: string;
  tx_hash: string;
} {
  return {
    stream_id: packet.reference.stream_id,
    tx_hash: packet.reference.tx_hash,
  };
}

/**
 * Checks that no personal/institutional Travel-Rule packet fields appear in an
 * on-chain transaction memo, contract call args, or emitted event payload.
 */
export function findTravelRuleLeaksInOnchainPayload(
  packet: TravelRulePacket,
  onchainPayload: { memo?: unknown; events?: unknown[]; args?: unknown }
): string[] {
  const serialized = JSON.stringify(onchainPayload).toLowerCase();
  const sensitiveEntries: Array<[string, string | undefined]> = [
    ["originator.name", packet.originator.name],
    ["originator.institution_name", packet.originator.institution_name],
    ["originator.institution_lei", packet.originator.institution_lei],
    ["originator.postal_address", packet.originator.postal_address],
    ["originator.national_id", packet.originator.national_id],
    ["beneficiary.name", packet.beneficiary.name],
    ["beneficiary.institution_name", packet.beneficiary.institution_name],
    ["beneficiary.institution_lei", packet.beneficiary.institution_lei],
    ["beneficiary.postal_address", packet.beneficiary.postal_address],
    ["beneficiary.national_id", packet.beneficiary.national_id],
  ];

  const leaked: string[] = [];
  for (const [field, value] of sensitiveEntries) {
    if (!value) continue;
    const needle = value.trim().toLowerCase();
    if (needle.length >= 3 && serialized.includes(needle)) {
      leaked.push(field);
    }
  }
  return leaked;
}
