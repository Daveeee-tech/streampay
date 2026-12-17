import {
  contractErrorFromMessage,
  contractErrorName,
  type StreamErrorName,
} from "./generated.js";
import {
  classifyContractError,
  SYNTHETIC_ERROR_TAXONOMY,
  type ErrorCategory,
  type ErrorTaxonomyEntry,
} from "./error-taxonomy.js";

export {
  classifyContractError,
  CLI_EXIT_CODES,
  ERROR_TAXONOMY,
  SYNTHETIC_ERROR_TAXONOMY,
} from "./error-taxonomy.js";
export type { ErrorCategory, ErrorTaxonomyEntry } from "./error-taxonomy.js";

/** Contract error codes that are retained for wire compatibility but retired.
 *
 * Kept in step with `RETIRED_CODES` in `contracts/streaming-payments/src/surface.rs`;
 * `test/errors.test.ts` fails if the two ever disagree. */
export const RETIRED_CONTRACT_ERROR_CODES: ReadonlySet<number> = new Set([
  2, 3, 126, 127, 128, 129,
]);

export interface ContractErrorMapping {
  code: number;
  name: StreamErrorName;
  retired: boolean;
}

/** Returns a typed SDK mapping, including an explicit retired marker. */
export function contractErrorMapping(code: number): ContractErrorMapping | undefined {
  const name = contractErrorName(code);
  if (name === undefined) return undefined;
  return {
    code,
    name,
    retired: RETIRED_CONTRACT_ERROR_CODES.has(code),
  };
}

/** Where in the transaction pipeline the failure happened. */
export type FailureKind =
  | "simulation"
  | "submission"
  | "inclusion"
  | "decode"
  | "transport";

export interface ContractFailure {
  code: number;
  name: string;
}

export interface StreamPayErrorOptions {
  contract?: ContractFailure;
  rpcMessage?: string;
  transactionXdr?: string;
  /** Hex hash of the signed envelope, when one was submitted. */
  transactionHash?: string;
  /** Original wrapped error, kept accessible without leaking it into hints. */
  cause?: unknown;
  /** Explicit taxonomy entry, overriding the kind-derived default. */
  taxonomy?: ErrorTaxonomyEntry;
}

/** Taxonomy for a failure with no contract code, derived from its kind. */
function taxonomyForKind(kind: FailureKind): ErrorTaxonomyEntry {
  if (kind === "transport") return SYNTHETIC_ERROR_TAXONOMY["transport.network"]!;
  return SYNTHETIC_ERROR_TAXONOMY["unknown"]!;
}

/**
 * Classifies any thrown value into the canonical taxonomy (issue #819):
 * contract codes via the shared fixture, HTTP 429 as rate_limit, transient
 * transport failures as network, everything else unknown/non-retryable.
 * One timeout rule everywhere: a request timeout before submission (a raw
 * `TimeoutError`, HTTP 408) is network/retryable; a confirmation timeout
 * after submission is `transport.confirmation_timeout` (unknown,
 * non-retryable) and is only produced by the client's poll loop.
 */
export function classifyError(error: unknown): ErrorTaxonomyEntry {
  if (error instanceof StreamPayError) return error.taxonomy;
  if (typeof error === "object" && error !== null) {
    const record = error as {
      code?: unknown; name?: unknown; message?: unknown;
      status?: unknown; response?: { status?: unknown }; cause?: unknown;
    };
    const status = record.response?.status ?? record.status;
    if (status === 429) return SYNTHETIC_ERROR_TAXONOMY["transport.rate_limited"]!;
    if (status === 408) return SYNTHETIC_ERROR_TAXONOMY["transport.timeout"]!;
    const message = typeof record.message === "string" ? record.message : "";
    const contractCode = contractErrorFromMessage(message);
    if (contractCode !== undefined) return classifyContractError(contractCode);
    if (record.name === "TimeoutError" || /^timeout of \d+ms exceeded$/.test(message)) {
      return SYNTHETIC_ERROR_TAXONOMY["transport.timeout"]!;
    }
    if (
      (typeof record.code === "string" &&
        ["ECONNRESET","ECONNREFUSED","ECONNABORTED","ETIMEDOUT","EAI_AGAIN","ENOTFOUND","EPIPE","ENETUNREACH","EHOSTUNREACH","ERR_NETWORK","UND_ERR_SOCKET","UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT"].includes(record.code)) ||
      (record.name === "TypeError" && message === "fetch failed") ||
      (typeof status === "number" && [500, 502, 503, 504].includes(status))
    ) {
      return SYNTHETIC_ERROR_TAXONOMY["transport.network"]!;
    }
    if (record.cause !== undefined && record.cause !== error) return classifyError(record.cause);
  }
  return SYNTHETIC_ERROR_TAXONOMY["unknown"]!;
}

/** True only when the taxonomy says the identical call may be retried. */
export function isRetryableError(error: unknown): boolean {
  return classifyError(error).retryable;
}

/**
 * The single error type raised by the client. `kind` separates a preflight
 * (`simulation`) failure from a rejected submission (`submission`) or a
 * transaction that made it into a ledger but failed (`inclusion`), which is
 * exactly the split an operator needs when a call goes wrong.
 */
export class StreamPayError extends Error {
  readonly kind: FailureKind;
  readonly contract?: ContractFailure;
  readonly rpcMessage?: string;
  readonly transactionXdr?: string;
  readonly transactionHash?: string;
  /** Canonical taxonomy entry (category/retryable/hint/machineCode). */
  readonly taxonomy: ErrorTaxonomyEntry;
  readonly category: ErrorCategory;
  readonly retryable: boolean;
  readonly hint: string;
  readonly machineCode: string;

  constructor(message: string, kind: FailureKind, options: StreamPayErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "StreamPayError";
    this.kind = kind;
    if (options.contract !== undefined) this.contract = options.contract;
    if (options.rpcMessage !== undefined) this.rpcMessage = options.rpcMessage;
    if (options.transactionXdr !== undefined) this.transactionXdr = options.transactionXdr;
    if (options.transactionHash !== undefined) this.transactionHash = options.transactionHash;
    this.taxonomy =
      options.taxonomy ??
      (options.contract !== undefined
        ? classifyContractError(options.contract.code)
        : taxonomyForKind(kind));
    this.category = this.taxonomy.category;
    this.retryable = this.taxonomy.retryable;
    this.hint = this.taxonomy.hint;
    this.machineCode = this.taxonomy.machineCode;
  }

  /** Builds an error from raw RPC text, extracting the typed contract code. */
  static fromRpc(
    kind: FailureKind,
    rpcMessage: string,
    transactionXdr?: string,
    cause?: unknown
  ): StreamPayError {
    const code = contractErrorFromMessage(rpcMessage);
    const name = code === undefined ? undefined : contractErrorName(code);
    const contract =
      code !== undefined && name !== undefined ? { code, name } : undefined;
    const label =
      contract === undefined
        ? `${kind} failed`
        : `${kind} failed: ${contract.name} (#${contract.code})`;
    const options: StreamPayErrorOptions = { rpcMessage };
    if (cause !== undefined) options.cause = cause;
    if (contract !== undefined) options.contract = contract;
    if (transactionXdr !== undefined) options.transactionXdr = transactionXdr;
    return new StreamPayError(`${label}: ${rpcMessage}`, kind, options);
  }
}

export function decodeError(
  message: string,
  transactionXdr?: string,
  cause?: unknown
): StreamPayError {
  const options: StreamPayErrorOptions = { rpcMessage: message };
  if (transactionXdr !== undefined) options.transactionXdr = transactionXdr;
  if (cause !== undefined) options.cause = cause;
  return new StreamPayError(`decode failed: ${message}`, "decode", options);
}
