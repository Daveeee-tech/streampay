export {
  StreamPayProvider,
  useStreamPay,
  useWallet,
  type ReactWalletAdapter,
  type StreamPayContextValue,
  type StreamPayProviderProps,
  type WalletState,
} from "./provider.js";
export {
  useAccrual,
  useStream,
  useStreams,
  useWithdraw,
  type AccrualState,
  type UseAccrualOptions,
  type WithdrawState,
} from "./hooks.js";
export {
  classifyContractError,
  classifyError,
  CLI_EXIT_CODES,
  ERROR_TAXONOMY,
  errorInfo,
  isRetryableError,
  SYNTHETIC_ERROR_TAXONOMY,
} from "./errors.js";
export type { ErrorCategory, ErrorTaxonomyEntry } from "./errors.js";
