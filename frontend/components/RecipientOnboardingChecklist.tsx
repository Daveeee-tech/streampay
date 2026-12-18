"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useLocale } from "@/lib/i18n/provider";
import {
  APP_NETWORK_LABEL,
  defaultNetworkWarningStore,
} from "@/lib/network";
import {
  dismissOnboarding,
  evaluateRecipientOnboarding,
  loadOnboardingState,
  probeAccountReadiness,
  saveOnboardingState,
  type AccountReadinessProbe,
  type OnboardingPersistedState,
} from "@/lib/recipient-onboarding";
import type { StreamView } from "@/lib/stellar";

interface RecipientOnboardingChecklistProps {
  address: string | null;
  streams: StreamView[];
  onDiscover: () => Promise<void>;
  onClaimAll: () => Promise<void>;
  claimAllLoading?: boolean;
}

const getServerSnapshot = () => ({ warning: null, dismissed: false } as const);

export default function RecipientOnboardingChecklist({
  address,
  streams,
  onDiscover,
  onClaimAll,
  claimAllLoading = false,
}: RecipientOnboardingChecklistProps) {
  const { t } = useLocale();
  const networkState = useSyncExternalStore(
    defaultNetworkWarningStore.subscribe,
    defaultNetworkWarningStore.getState,
    getServerSnapshot
  );

  const [probe, setProbe] = useState<AccountReadinessProbe | null>(null);
  const [probing, setProbing] = useState(false);
  // Persisted state is per-account: keep the address it belongs to and
  // derive the current account's state during render instead of syncing
  // it back through an effect.
  const [persistedFor, setPersistedFor] = useState<{
    address: string | null;
    state: OnboardingPersistedState;
  }>(() => ({ address, state: loadOnboardingState(address) }));
  const persisted =
    persistedFor.address === address
      ? persistedFor.state
      : loadOnboardingState(address);
  const setPersisted = (state: OnboardingPersistedState) =>
    setPersistedFor({ address, state });

  const runProbe = useCallback(async () => {
    if (!address) {
      setProbe(null);
      return;
    }
    setProbing(true);
    try {
      const next = await probeAccountReadiness(address);
      setProbe(next);
    } finally {
      setProbing(false);
    }
  }, [address]);

  useEffect(() => {
    // Probing Horizon is synchronising with an external system; the
    // probing flag has to flip before the request starts.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void runProbe();
  }, [runProbe]);

  // A stream showing withdrawn > 0 means the first claim already happened:
  // derive that during render and persist it from an effect (storage is
  // the external system; no state sync needed).
  const hasClaimed =
    Boolean(address) &&
    streams.some(
      (s) => s.recipient === address && BigInt(s.withdrawn || "0") > 0n
    );
  const effectivePersisted = useMemo<OnboardingPersistedState>(
    () =>
      hasClaimed && !persisted.firstClaimCompleted
        ? { ...persisted, firstClaimCompleted: true, reopened: false }
        : persisted,
    [hasClaimed, persisted]
  );

  useEffect(() => {
    if (address && effectivePersisted !== persisted) {
      saveOnboardingState(address, effectivePersisted);
    }
  }, [address, effectivePersisted, persisted]);

  const evaluation = evaluateRecipientOnboarding({
    address,
    networkMismatch: networkState.warning,
    probe,
    streams,
    persisted: effectivePersisted,
  });

  if (!evaluation.visible) return null;

  function handleDismiss() {
    const next = dismissOnboarding(address);
    setPersisted(next);
  }

  return (
    <section
      className="card"
      aria-labelledby="recipient-onboarding-title"
      style={{ marginBottom: 20 }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <div>
          <h2 id="recipient-onboarding-title" style={{ marginTop: 0, marginBottom: 4 }}>
            {t("onboarding.title")}
          </h2>
          <p className="muted" style={{ marginTop: 0 }}>
            {t("onboarding.subtitle")}
          </p>
          <p style={{ fontSize: 13, fontWeight: 600, marginBottom: 12 }}>
            {t("onboarding.progress", {
              done: evaluation.completedCount,
              total: evaluation.requiredCount,
            })}
          </p>
        </div>
        <button
          type="button"
          className="btn-secondary"
          onClick={handleDismiss}
        >
          {t("onboarding.dismiss")}
        </button>
      </div>

      <ol style={{ paddingLeft: 20, margin: 0, display: "grid", gap: 12 }}>
        {evaluation.steps.map((step) => {
          const badge =
            step.status === "done"
              ? "✓"
              : step.status === "blocked"
                ? "!"
                : step.status === "optional"
                  ? "○"
                  : "→";
          return (
            <li key={step.id} style={{ lineHeight: 1.5 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span aria-hidden="true" style={{ fontWeight: 700 }}>
                  {badge}
                </span>
                <strong>{t(`onboarding.step.${step.id}.title`)}</strong>
              </div>

              {step.id === "wallet_network" && step.status === "blocked" && (
                <p className="muted" style={{ margin: "4px 0 0" }}>
                  {t("onboarding.step.wallet_network.remedy")}
                </p>
              )}

              {step.id === "account_funded" && step.status === "blocked" && (
                <div style={{ marginTop: 4 }}>
                  <p className="muted" style={{ margin: "0 0 6px" }}>
                    {t(
                      APP_NETWORK_LABEL === "testnet"
                        ? "onboarding.step.account_funded.remedyTestnet"
                        : "onboarding.step.account_funded.remedyPublic"
                    )}
                  </p>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {step.remedyHref && (
                      <a
                        className="btn-secondary"
                        href={step.remedyHref}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        {t("onboarding.step.account_funded.faucetCta")}
                      </a>
                    )}
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void runProbe()}
                      disabled={probing}
                    >
                      {t("onboarding.step.account_funded.refreshCta")}
                    </button>
                  </div>
                </div>
              )}

              {step.id === "trustline_ready" && step.status === "blocked" && (
                <p className="muted" style={{ margin: "4px 0 0" }}>
                  {t("onboarding.step.trustline_ready.remedy")}
                </p>
              )}

              {step.id === "streams_discovered" && step.status !== "done" && (
                <div style={{ marginTop: 4 }}>
                  <p className="muted" style={{ margin: "0 0 6px" }}>
                    {t("onboarding.step.streams_discovered.remedy")}
                  </p>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void onDiscover()}
                  >
                    {t("onboarding.step.streams_discovered.cta")}
                  </button>
                </div>
              )}

              {step.id === "claimable_explained" && (
                <p className="muted" style={{ margin: "4px 0 0" }}>
                  {t("onboarding.step.claimable_explained.detail")}
                </p>
              )}

              {step.id === "first_claim" && step.status !== "done" && (
                <div style={{ marginTop: 4 }}>
                  <p className="muted" style={{ margin: "0 0 6px" }}>
                    {t("onboarding.step.first_claim.remedy")}
                  </p>
                  <button
                    type="button"
                    onClick={() => void onClaimAll()}
                    disabled={claimAllLoading || evaluation.claimableTotal <= 0n}
                  >
                    {t("onboarding.step.first_claim.cta")}
                  </button>
                </div>
              )}

              {step.id === "scheduler_optional" && (
                <div style={{ marginTop: 4 }}>
                  <p className="muted" style={{ margin: "0 0 6px" }}>
                    {t("onboarding.step.scheduler_optional.detail")}
                  </p>
                  <Link href="/settings/notifications" className="btn-secondary">
                    {t("onboarding.step.scheduler_optional.cta")}
                  </Link>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
