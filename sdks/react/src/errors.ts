import {
  classifyError,
  type ErrorTaxonomyEntry,
} from "@streampay/sdk";

/**
 * Canonical error taxonomy for React consumers (issue #819): the same
 * category / retryable / hint / machineCode fields every other SDK exposes,
 * re-exported from the TypeScript SDK so there is one classification.
 */
export {
  classifyContractError,
  classifyError,
  CLI_EXIT_CODES,
  ERROR_TAXONOMY,
  isRetryableError,
  SYNTHETIC_ERROR_TAXONOMY,
} from "@streampay/sdk";
export type { ErrorCategory, ErrorTaxonomyEntry } from "@streampay/sdk";

/** Taxonomy for a hook error value, or undefined when there is no error. */
export function errorInfo(error: unknown): ErrorTaxonomyEntry | undefined {
  return error === undefined || error === null ? undefined : classifyError(error);
}
