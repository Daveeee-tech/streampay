"use client";

import Link from "next/link";
import { useState } from "react";
import { useT } from "@/lib/i18n/provider";
import { isConnected, requestAccess } from "@stellar/freighter-api";
import SettingsNav from "@/components/SettingsNav";

export default function CalendarSettingsPage() {
  const t = useT();
  const [address, setAddress] = useState("");
  const [days, setDays] = useState("3");
  const [error, setError] = useState("");

  async function connect() {
    setError("");
    try {
      const state = await isConnected();
      if (!state.isConnected) {
        setError(t("calendar.walletMissing"));
        return;
      }

      const access = await requestAccess();
      if (access.error || !access.address) {
        setError(access.error?.message || t("calendar.addressError"));
        return;
      }

      setAddress(access.address);
    } catch {
      setError(t("calendar.connectError"));
    }
  }

  const validReminder = /^\d+$/.test(days) && Number(days) >= 1 && Number(days) <= 30;
  const feedUrl = address && validReminder && typeof window !== "undefined"
    ? `${window.location.origin}/api/calendar?address=${encodeURIComponent(address)}&reminderDays=${days}`
    : "";

  return (
    <main className="wrap">
      <div style={{ marginBottom: 16 }}>
        <Link href="/" style={{ fontSize: 13, color: "var(--muted)" }}>
          {t("chrome.backToDashboard")}
        </Link>
      </div>

      <SettingsNav />

      <header style={{ margin: "20px 0" }}>
        <h1>{t("calendar.title")}</h1>
        <p className="muted">{t("calendar.description")}</p>
      </header>

      <section className="card" style={{ padding: 20, maxWidth: 680 }}>
        <button type="button" className="btn" onClick={connect}>
          {t("calendar.connect")}
        </button>
        <p className="muted" style={{ overflowWrap: "anywhere" }}>
          {address || t("calendar.noWallet")}
        </p>

        <label htmlFor="calendar-reminder">{t("calendar.reminderLabel")}</label>
        <input
          id="calendar-reminder"
          type="number"
          min="1"
          max="30"
          value={days}
          onChange={(event) => setDays(event.target.value)}
        />
        {!validReminder && <p role="alert">{t("calendar.reminderInvalid")}</p>}
        {error && <p role="alert">{error}</p>}
        {feedUrl && (
          <p style={{ overflowWrap: "anywhere" }}>
            <a href={feedUrl}>{t("calendar.openFeed")}</a>
          </p>
        )}

        <p className="muted">
          {t("calendar.privacy")}
        </p>
      </section>
    </main>
  );
}
