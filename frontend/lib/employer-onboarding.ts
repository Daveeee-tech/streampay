/**
 * Employer empty-state onboarding (issue #903).
 *
 * Pure evaluation + presets, separate from rendering so every state
 * (empty, dismissed, wrong-network, completed, has-streams, loading,
 * error, incoming-only) is unit-testable.
 *
 * Behaviour definitions, explicitly:
 * - Shown only to a connected wallet with zero *outgoing* streams, once
 *   stream loading has finished successfully. Loading and RPC-error
 *   states never show onboarding (users must not be told they have no
 *   streams when we simply failed to load them).
 * - A pure recipient (incoming streams only) is NOT shown employer
 *   onboarding — recipient onboarding is separate work, and labelling
 *   them a first-time employer would be wrong.
 * - Dismissal persists per wallet+network. Creating the first stream
 *   retires it permanently for that wallet+network, so dismissing,
 *   creating and cancelling the only stream does not bring it back.
 * - Presets only prefill cadence/duration/cancelable. They never submit,
 *   never invent a recipient or token, and never set an amount (amounts
 *   stay user-entered, so token decimals cannot make a preset invalid).
 */

export interface EmployerOnboardingInput {
  /** Connected wallet address, or null when disconnected. */
  address: string | null;
  /** Streams are still loading (no flash for returning users). */
  loading: boolean;
  /** Stream loading failed (RPC error) — show the error state instead. */
  loadError: boolean;
  outgoingCount: number;
  incomingCount: number;
  /** Wallet is on a different network than the app signs for. */
  networkMismatch: boolean;
  /** Persisted dismissal for this wallet+network. */
  dismissed: boolean;
  /** Persisted permanent retirement (first stream was created). */
  retired: boolean;
}

export interface EmployerOnboardingEvaluation {
  visible: boolean;
  checklist: {
    walletConnected: boolean;
    networkCorrect: boolean;
    firstStreamCreated: boolean;
  };
}

export function evaluateEmployerOnboarding(
  input: EmployerOnboardingInput
): EmployerOnboardingEvaluation {
  const checklist = {
    walletConnected: Boolean(input.address),
    networkCorrect: Boolean(input.address) && !input.networkMismatch,
    firstStreamCreated: input.outgoingCount > 0,
  };
  const visible =
    Boolean(input.address) &&
    !input.loading &&
    !input.loadError &&
    input.outgoingCount === 0 &&
    // Pure recipients get recipient onboarding, not employer onboarding.
    input.incomingCount === 0 &&
    !input.dismissed &&
    !input.retired;
  return { visible, checklist };
}

export type StreamPresetId = "monthly-salary" | "weekly-contractor" | "vesting";

export interface StreamPreset {
  id: StreamPresetId;
  /** Duration prefilled into StreamForm's days field (editable). */
  days: string;
  /** Cancelable prefilled into StreamForm (editable). */
  cancelable: boolean;
}

export const STREAM_PRESETS: StreamPreset[] = [
  { id: "monthly-salary", days: "30", cancelable: true },
  { id: "weekly-contractor", days: "7", cancelable: true },
  // Vesting-style: a longer, non-cancelable stream the recipient claims
  // from as it accrues. Still fully editable before submitting.
  { id: "vesting", days: "365", cancelable: false },
];
