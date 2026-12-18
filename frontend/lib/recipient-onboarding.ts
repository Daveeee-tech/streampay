import { computeAvailable } from "./accrual";
import { APP_NETWORK_LABEL, type NetworkMismatch } from "./network";
import type { StreamView } from "./stellar";

export type OnboardingStepId =
  | "wallet_network"
  | "account_funded"
  | "trustline_ready"
  | "streams_discovered"
  | "claimable_explained"
  | "first_claim"
  | "scheduler_optional";

export type OnboardingStepStatus = "done" | "ready" | "blocked" | "optional";

export interface OnboardingStepState {
  id: OnboardingStepId;
  status: OnboardingStepStatus;
  optional?: boolean;
  remedyHref?: string;
}

export interface OnboardingPersistedState {
  dismissed: boolean;
  reopened?: boolean;
  firstClaimCompleted?: boolean;
  schedulerConfigured?: boolean;
}

export interface AccountReadinessProbe {
  accountFunded: boolean;
  balances: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }>;
  error?: string;
}

const HORIZON_URL =
  APP_NETWORK_LABEL === "public"
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org";

export function onboardingStorageKey(
  address: string,
  networkLabel: "testnet" | "public" = APP_NETWORK_LABEL
): string {
  return `streampay:${networkLabel}:${address}:recipientOnboarding`;
}

export function loadOnboardingState(
  address: string | null,
  networkLabel: "testnet" | "public" = APP_NETWORK_LABEL
): OnboardingPersistedState {
  if (!address || typeof window === "undefined") {
    return { dismissed: false };
  }
  try {
    const raw = window.localStorage.getItem(onboardingStorageKey(address, networkLabel));
    if (!raw) return { dismissed: false };
    const parsed = JSON.parse(raw) as Partial<OnboardingPersistedState>;
    return {
      dismissed: Boolean(parsed.dismissed),
      reopened: Boolean(parsed.reopened),
      firstClaimCompleted: Boolean(parsed.firstClaimCompleted),
      schedulerConfigured: Boolean(parsed.schedulerConfigured),
    };
  } catch {
    return { dismissed: false };
  }
}

export function saveOnboardingState(
  address: string | null,
  state: OnboardingPersistedState,
  networkLabel: "testnet" | "public" = APP_NETWORK_LABEL
): void {
  if (!address || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      onboardingStorageKey(address, networkLabel),
      JSON.stringify(state)
    );
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

export function dismissOnboarding(
  address: string | null,
  networkLabel: "testnet" | "public" = APP_NETWORK_LABEL
): OnboardingPersistedState {
  const current = loadOnboardingState(address, networkLabel);
  const next: OnboardingPersistedState = { ...current, dismissed: true, reopened: false };
  saveOnboardingState(address, next, networkLabel);
  return next;
}

export function reopenOnboarding(
  address: string | null,
  networkLabel: "testnet" | "public" = APP_NETWORK_LABEL
): OnboardingPersistedState {
  const current = loadOnboardingState(address, networkLabel);
  const next: OnboardingPersistedState = { ...current, dismissed: false, reopened: true };
  saveOnboardingState(address, next, networkLabel);
  return next;
}

export function testnetFaucetUrl(address: string): string {
  return `https://friendbot.stellar.org/?addr=${encodeURIComponent(address)}`;
}

export async function probeAccountReadiness(
  address: string,
  horizonUrl: string = HORIZON_URL
): Promise<AccountReadinessProbe> {
  try {
    const res = await fetch(`${horizonUrl.replace(/\/$/, "")}/accounts/${address}`, {
      cache: "no-store",
    });
    if (res.status === 404) {
      return { accountFunded: false, balances: [] };
    }
    if (!res.ok) {
      return { accountFunded: false, balances: [], error: `Horizon ${res.status}` };
    }
    const data = (await res.json()) as {
      balances?: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }>;
    };
    return {
      accountFunded: true,
      balances: data.balances ?? [],
    };
  } catch (err) {
    return {
      accountFunded: false,
      balances: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface OnboardingEvalInput {
  address: string | null;
  networkMismatch: NetworkMismatch | null;
  probe: AccountReadinessProbe | null;
  streams: StreamView[];
  persisted: OnboardingPersistedState;
  networkLabel?: "testnet" | "public";
  /** Unix seconds for claimable accrual; injectable for tests. */
  nowSeconds?: number;
}

export interface OnboardingEvaluation {
  visible: boolean;
  isReturningRecipient: boolean;
  incomingStreams: StreamView[];
  claimableTotal: bigint;
  completedCount: number;
  requiredCount: number;
  allRequiredDone: boolean;
  steps: OnboardingStepState[];
}

export function evaluateRecipientOnboarding(
  input: OnboardingEvalInput
): OnboardingEvaluation {
  const {
    address,
    networkMismatch,
    probe,
    streams,
    persisted,
    networkLabel = APP_NETWORK_LABEL,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = input;

  const incomingStreams = address
    ? streams.filter((s) => s.recipient === address)
    : [];

  const hasAlreadyClaimed =
    Boolean(persisted.firstClaimCompleted) ||
    incomingStreams.some((s) => BigInt(s.withdrawn || "0") > 0n);

  // StreamView carries no claimable field; derive accrued-but-unwithdrawn
  // with the same accrual math the contract mirrors (lib/accrual).
  const claimableTotal = incomingStreams.reduce((sum, s) => {
    const available = computeAvailable(
      BigInt(s.deposit || "0"),
      s.startTime,
      s.endTime,
      BigInt(s.withdrawn || "0"),
      s.status,
      BigInt(nowSeconds)
    );
    return sum + (available > 0n ? available : 0n);
  }, 0n);

  const walletOk = Boolean(address) && networkMismatch === null;
  const fundedOk = Boolean(probe?.accountFunded);
  // Native XLM / SAC assets do not require a classic trustline unless an explicit
  // classic asset balance check fails; once funded, native XLM is always present.
  const trustlineOk = fundedOk;
  const discoveredOk = incomingStreams.length > 0;
  const claimableOk = (discoveredOk && claimableTotal > 0n) || hasAlreadyClaimed;
  const firstClaimOk = hasAlreadyClaimed;

  const steps: OnboardingStepState[] = [
    {
      id: "wallet_network",
      status: walletOk ? "done" : "blocked",
    },
    {
      id: "account_funded",
      status: !walletOk ? "blocked" : fundedOk ? "done" : "blocked",
      remedyHref:
        !fundedOk && address && networkLabel === "testnet"
          ? testnetFaucetUrl(address)
          : undefined,
    },
    {
      id: "trustline_ready",
      status: !fundedOk ? "blocked" : trustlineOk ? "done" : "blocked",
    },
    {
      id: "streams_discovered",
      status: discoveredOk ? "done" : walletOk ? "ready" : "blocked",
    },
    {
      id: "claimable_explained",
      status: claimableOk ? "done" : discoveredOk ? "ready" : "blocked",
    },
    {
      id: "first_claim",
      status: firstClaimOk ? "done" : claimableOk ? "ready" : "blocked",
    },
    {
      id: "scheduler_optional",
      status: persisted.schedulerConfigured ? "done" : "optional",
      optional: true,
    },
  ];

  const requiredSteps = steps.filter((s) => !s.optional);
  const completedCount = requiredSteps.filter((s) => s.status === "done").length;
  const allRequiredDone = completedCount === requiredSteps.length;

  // Returning recipients who already claimed don't see onboarding unless
  // explicitly re-opened from settings. Once dismissed or complete, hide it.
  const visible =
    Boolean(address) &&
    !persisted.dismissed &&
    (persisted.reopened ? true : !hasAlreadyClaimed && !allRequiredDone);

  return {
    visible,
    isReturningRecipient: hasAlreadyClaimed,
    incomingStreams,
    claimableTotal,
    completedCount,
    requiredCount: requiredSteps.length,
    allRequiredDone,
    steps,
  };
}
