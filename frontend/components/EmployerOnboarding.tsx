"use client";

/**
 * Employer empty-state onboarding (issue #903): checklist reflecting
 * real wallet/network/first-stream state plus payroll presets that
 * prefill the create form. Visibility is decided by
 * evaluateEmployerOnboarding in lib/employer-onboarding.ts; this
 * component only renders the visible state.
 */

import Link from "next/link";
import { useLocale } from "@/lib/i18n/provider";
import {
  STREAM_PRESETS,
  type EmployerOnboardingEvaluation,
  type StreamPreset,
} from "@/lib/employer-onboarding";

const PRESET_LABEL_KEYS = {
  "monthly-salary": ["employer.preset.monthly", "employer.preset.monthlyDesc"],
  "weekly-contractor": ["employer.preset.weekly", "employer.preset.weeklyDesc"],
  vesting: ["employer.preset.vesting", "employer.preset.vestingDesc"],
} as const;

export default function EmployerOnboarding({
  evaluation,
  networkMismatch,
  onPreset,
  onDismiss,
}: {
  evaluation: EmployerOnboardingEvaluation;
  networkMismatch: boolean;
  onPreset: (preset: StreamPreset) => void;
  onDismiss: () => void;
}) {
  const { t } = useLocale();
  if (!evaluation.visible) return null;
  const { checklist } = evaluation;

  const steps = [
    { done: checklist.walletConnected, label: t("employer.checklist.wallet") },
    {
      done: checklist.networkCorrect,
      label: networkMismatch
        ? t("employer.checklist.networkWrong")
        : t("employer.checklist.network"),
    },
    { done: checklist.firstStreamCreated, label: t("employer.checklist.firstStream") },
  ];

  return (
    <section className="card" aria-labelledby="employer-onboarding-heading">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 12,
        }}
      >
        <h2 id="employer-onboarding-heading" style={{ marginTop: 0 }}>
          {t("employer.title")}
        </h2>
        <button type="button" onClick={onDismiss} aria-label={t("employer.dismiss")}>
          ×
        </button>
      </div>
      <p>{t("employer.body")}</p>
      <p className="muted">
        {t("employer.mechanics")}{" "}
        <Link href="/docs">{t("employer.docsLink")}</Link>
      </p>

      <ul style={{ listStyle: "none", padding: 0, margin: "12px 0" }}>
        {steps.map((step) => (
          <li key={step.label} style={{ padding: "4px 0" }}>
            <span aria-hidden="true">{step.done ? "✓" : "○"}</span>{" "}
            <span className={step.done ? undefined : "muted"}>{step.label}</span>
          </li>
        ))}
      </ul>

      <h3>{t("employer.presetHeading")}</h3>
      <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
        {STREAM_PRESETS.map((preset) => {
          const [labelKey, descKey] = PRESET_LABEL_KEYS[preset.id];
          return (
            <button
              key={preset.id}
              type="button"
              onClick={() => onPreset(preset)}
              style={{ textAlign: "left" }}
            >
              <strong>{t(labelKey)}</strong>
              <br />
              <span className="muted">{t(descKey)}</span>
            </button>
          );
        })}
      </div>
      <p className="muted" style={{ marginBottom: 0 }}>
        {t("employer.batchLink")}
      </p>
    </section>
  );
}
