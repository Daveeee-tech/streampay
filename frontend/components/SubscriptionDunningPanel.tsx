"use client";

/**
 * Dunning panel for a subscription template instance (#791).
 *
 * Purely presentational: the caller derives state with
 * `deriveSubscriptionState` (ledger time + on-chain stream state) and passes
 * it in, so sender and recipient see the same deterministic status. The copy
 * never implies an automatic debit — renewal always requires a sender
 * signature, or execution of a scheduled intent the sender pre-authorized
 * and escrowed at setup.
 *
 * Copy comes from `SUBSCRIPTION_DUNNING_COPY` in
 * lib/subscription-templates.ts (i18n extraction follow-up).
 */

import {
  SUBSCRIPTION_DUNNING_COPY as COPY,
  type RenewalMode,
  type SubscriptionDerivation,
} from "@/lib/subscription-templates";

/** Human countdown from whole seconds, e.g. "6d 23h", "2h 5m", "45s". */
export function formatCountdown(totalSeconds: bigint): string {
  return COPY.countdown(totalSeconds);
}

function isoOf(unixSeconds: bigint): string {
  return new Date(Number(unixSeconds) * 1000).toISOString();
}

export default function SubscriptionDunningPanel({
  derivation,
  presetLabel,
  renewalMode = "manual",
  audience = "sender",
  amountUnit = COPY.defaultAmountUnit,
  onRenew,
}: {
  derivation: SubscriptionDerivation;
  presetLabel?: string;
  renewalMode?: RenewalMode;
  /** Recipients see the same status; only senders get a renew action. */
  audience?: "sender" | "recipient";
  amountUnit?: string;
  /** Sender-only renewal action; the handler must collect the signature. */
  onRenew?: () => void;
}) {
  const { state } = derivation;
  const showRenew =
    audience === "sender" && onRenew !== undefined && state !== "cancelled";

  return (
    <section
      aria-label={COPY.ariaLabel(presetLabel)}
      data-testid="subscription-dunning-panel"
      data-state={state}
    >
      <h3>{presetLabel ?? COPY.defaultTitle}</h3>
      <p role="status" data-testid="subscription-state">
        {COPY.status(state, state === "active" && !derivation.started)}
      </p>
      <p data-testid="recipient-visible-status">
        {COPY.recipientVisibleStatus(state, derivation.currentPeriodIndex)}
      </p>
      <p>{COPY.stateConsequence[state]}</p>

      {state === "active" && (
        <p data-testid="next-renewal">
          {COPY.nextRenewal({
            dueAtIso: isoOf(derivation.renewalDueAt),
            countdown: formatCountdown(derivation.secondsUntilRenewalDue),
            amountDue: derivation.amountDue,
            amountUnit,
            periodIndex: derivation.unpaidPeriodIndex,
          })}
        </p>
      )}
      {state === "grace" && (
        <p role="alert" data-testid="grace-countdown">
          {COPY.graceCountdown({
            countdown: formatCountdown(derivation.graceSecondsRemaining),
            graceEndsAtIso: isoOf(derivation.graceEndsAt),
            amountDue: derivation.amountDue,
            amountUnit,
            periodIndex: derivation.unpaidPeriodIndex,
            partialCredit: derivation.partialCredit,
          })}
        </p>
      )}
      {state === "lapsed" && (
        <p role="alert" data-testid="lapsed-detail">
          {COPY.lapsedDetail({
            countdown: formatCountdown(derivation.overdueSeconds),
            graceEndsAtIso: isoOf(derivation.graceEndsAt),
            amountDue: derivation.amountDue,
            amountUnit,
            periodIndex: derivation.unpaidPeriodIndex,
          })}
        </p>
      )}

      <p data-testid="renewal-authorization-copy">{COPY.renewalSignature}</p>
      {renewalMode === "auto_top_up_intent" && state !== "cancelled" && (
        <p>{COPY.autoTopUpIntent}</p>
      )}

      {showRenew && (
        <button type="button" onClick={onRenew} data-testid="renew-button">
          {COPY.renewButton(state)}
        </button>
      )}
    </section>
  );
}
