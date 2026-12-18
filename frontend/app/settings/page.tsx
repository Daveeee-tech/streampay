"use client";

import { useState } from "react";
import Link from "next/link";
import SettingsNav from "@/components/SettingsNav";
import ThemeToggle from "@/components/ThemeToggle";
import { useT } from "@/lib/i18n/provider";
import { useWallet } from "@/lib/wallet-context";
import { reopenOnboarding } from "@/lib/recipient-onboarding";

export default function SettingsPage() {
  const t = useT();
  const { address } = useWallet();
  const [reopened, setReopened] = useState(false);

  function handleReopenOnboarding() {
    if (!address) return;
    reopenOnboarding(address);
    setReopened(true);
  }

  return (
    <main className="wrap">
      <div style={{ marginBottom: 16 }}>
        <Link href="/" style={{ fontSize: 13, color: "var(--muted)" }}>
          ← {t("chrome.backToDashboard")}
        </Link>
      </div>
      <SettingsNav />
      <header style={{ margin: "20px 0" }}>
        <h1>{t("settings.title")}</h1>
        <p className="muted">{t("settings.description")}</p>
      </header>
      <ThemeToggle />

      <section className="card" aria-labelledby="reopen-onboarding-title" style={{ marginTop: 20 }}>
        <h2 id="reopen-onboarding-title" style={{ marginTop: 0 }}>
          {t("onboarding.reopenTitle")}
        </h2>
        <p className="muted">{t("onboarding.reopenDescription")}</p>
        {address ? (
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <button type="button" className="btn-secondary" onClick={handleReopenOnboarding}>
              {t("onboarding.reopenButton")}
            </button>
            {reopened && (
              <span className="muted" role="status">
                {t("onboarding.reopenDone")}
              </span>
            )}
          </div>
        ) : (
          <p className="muted" style={{ marginBottom: 0 }}>
            {t("onboarding.connectWallet")}
          </p>
        )}
      </section>
    </main>
  );
}
