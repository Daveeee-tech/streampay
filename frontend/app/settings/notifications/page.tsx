"use client";

import Link from "next/link";
import SettingsNav from "@/components/SettingsNav";
import { useT } from "@/lib/i18n/provider";
import { useState, useEffect, useCallback, useSyncExternalStore } from "react";
import { isConnected, requestAccess, signMessage } from "@stellar/freighter-api";
import { checkWalletNetwork } from "@/lib/network";
import type {
  Subscription,
  NotificationChannelType,
  StreamEventType,
  NotificationDigestOption,
} from "@/lib/notifications/types";

const subscribeNoop = () => () => {};
const SERVER_TIME_ZONE_OPTIONS = ["UTC"];
let cachedTimeZoneOptions: string[] | null = null;

function getServerTimeZone(): string {
  return "UTC";
}

function getServerTimeZoneOptions(): string[] {
  return SERVER_TIME_ZONE_OPTIONS;
}

function getBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Every zone the runtime knows, always including UTC and the browser's own. */
function getTimeZoneOptions(): string[] {
  if (!cachedTimeZoneOptions) {
    let zones: string[] = [];
    try {
      zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
    } catch {
      zones = [];
    }
    cachedTimeZoneOptions = Array.from(new Set(["UTC", getBrowserTimeZone(), ...zones])).sort();
  }
  return cachedTimeZoneOptions;
}

export default function NotificationsSettingsPage() {
  const t = useT();
  const [address, setAddress] = useState<string | null>(null);
  const [challengeText, setChallengeText] = useState<string | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  // Form states
  const [channel, setChannel] = useState<NotificationChannelType>("webhook");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [emailAddress, setEmailAddress] = useState("");
  const [telegramChatId, setTelegramChatId] = useState("");
  const [smsPhone, setSmsPhone] = useState("");
  const [smsCode, setSmsCode] = useState("");
  const [pushEndpoint, setPushEndpoint] = useState("");
  const [pushP256dh, setPushP256dh] = useState("");
  const [pushAuth, setPushAuth] = useState("");
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietStart, setQuietStart] = useState(22);
  const [quietEnd, setQuietEnd] = useState(7);
  const [quietTz, setQuietTz] = useState("UTC");
  const [selectedEvents, setSelectedEvents] = useState<StreamEventType[]>([
    "claim",
    "liveness",
    "cancel",
  ]);
  const [digest, setDigest] = useState<NotificationDigestOption>("instant");
  // Digest schedule (#875). The zone defaults to the browser's own; "UTC" is
  // only the server-render snapshot so hydration stays stable.
  const browserTimeZone = useSyncExternalStore(subscribeNoop, getBrowserTimeZone, getServerTimeZone);
  const timeZoneOptions = useSyncExternalStore(subscribeNoop, getTimeZoneOptions, getServerTimeZoneOptions);
  const [timeZoneChoice, setTimeZoneChoice] = useState<string | null>(null);
  const timeZone = timeZoneChoice ?? browserTimeZone;
  const [digestHourLocal, setDigestHourLocal] = useState(9);

  const loadSubscriptions = useCallback(async (addr: string) => {
    try {
      const res = await fetch(`/api/notifications?address=${addr}`);
      if (res.ok) {
        const data = await res.json();
        setSubscriptions(data.subscriptions || []);
      }
    } catch {
      // Ignore network errors on background poll
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const { isConnected: connected } = await isConnected();
        if (connected) {
          const { address } = await requestAccess();
          if (address) {
            setAddress(address);
            void loadSubscriptions(address);
          }
        }
      } catch {
        // Read-only until wallet connected
      }
    })();
  }, [loadSubscriptions]);

  async function connectWallet() {
    setErrorMsg("");
    try {
      const { isConnected: connected } = await isConnected();
      if (!connected) {
        setErrorMsg("Freighter wallet extension not found. Please install Freighter.");
        return;
      }
      const { address: addr, error } = await requestAccess();
      if (error || !addr) {
        setErrorMsg(error?.message || "Failed to retrieve address from wallet.");
        return;
      }
      setAddress(addr);
      await checkWalletNetwork();
      setStatusMsg(`Connected as ${addr.slice(0, 6)}…${addr.slice(-6)}`);
      await loadSubscriptions(addr);
    } catch (e) {
      setErrorMsg(`Wallet connection error: ${String(e)}`);
    }
  }

  /**
   * Challenges are single-use, so every authenticated action (phone
   * verification, test dispatch, delete) signs a fresh one. Returns null
   * and surfaces the error when signing fails.
   */
  async function signFreshChallenge(): Promise<{
    challengeText: string;
    signature: string;
  } | null> {
    if (!address) return null;
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "challenge", address }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || "Failed to obtain challenge.");
        return null;
      }
      const challenge = data.challenge.message as string;
      const signRes = await signMessage(challenge, { address });
      if (signRes.error || !signRes.signedMessage) {
        setErrorMsg(signRes.error?.message || "Signature request was rejected by user.");
        return null;
      }
      const signature =
        typeof signRes.signedMessage === "string"
          ? signRes.signedMessage
          : Buffer.from(signRes.signedMessage as Uint8Array).toString("base64");
      return { challengeText: challenge, signature };
    } catch (e) {
      setErrorMsg(`Signature failed: ${String(e)}`);
      return null;
    }
  }

  async function requestAndSignChallenge() {
    if (!address) return;
    setErrorMsg("");
    setStatusMsg("Requesting verification challenge from server…");
    setLoading(true);

    try {
      // 1. Get challenge
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "challenge", address }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || "Failed to obtain challenge.");
        setLoading(false);
        return;
      }

      const challenge = data.challenge.message;
      setChallengeText(challenge);
      setStatusMsg("Signing challenge in Freighter extension…");

      // 2. Sign with Freighter
      const signRes = await signMessage(challenge, { address });
      if (signRes.error || !signRes.signedMessage) {
        setErrorMsg(signRes.error?.message || "Signature request was rejected by user.");
        setLoading(false);
        return;
      }

      // Convert buffer or string to base64
      let sigStr = "";
      if (typeof signRes.signedMessage === "string") {
        sigStr = signRes.signedMessage;
      } else if (signRes.signedMessage instanceof Uint8Array || Buffer.isBuffer(signRes.signedMessage)) {
        sigStr = Buffer.from(signRes.signedMessage).toString("base64");
      }

      setSignature(sigStr);
      setStatusMsg("✓ Address ownership verified with ed25519 signature!");
    } catch (e) {
      setErrorMsg(`Signature failed: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  }

  async function handleSubscribe(e: React.FormEvent) {
    e.preventDefault();
    if (!address) {
      setErrorMsg("Please connect your wallet first.");
      return;
    }
    if (!challengeText || !signature) {
      setErrorMsg("Please sign the address verification challenge before subscribing.");
      return;
    }

    setErrorMsg("");
    setStatusMsg("Registering notification subscription…");
    setLoading(true);

    const config = {
      ...(channel === "webhook" ? { webhook: { url: webhookUrl, secret: webhookSecret } } : {}),
      ...(channel === "email" ? { email: { email: emailAddress, digest } } : {}),
      ...(channel === "telegram" ? { telegram: { chatId: telegramChatId } } : {}),
      ...(channel === "sms" ? { sms: { phoneNumber: smsPhone } } : {}),
      ...(channel === "web_push"
        ? { web_push: { endpoint: pushEndpoint, keys: { p256dh: pushP256dh, auth: pushAuth } } }
        : {}),
    };

    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "subscribe",
          address,
          challengeText,
          signature,
          channel,
          config,
          eventTypes: selectedEvents,
          digest,
          quietHours: quietEnabled
            ? { enabled: true, startHour: quietStart, endHour: quietEnd, timezone: quietTz }
            : undefined,
          ...(channel === "email" && digest !== "instant"
            ? {
                timeZone,
                ...(digest === "daily_digest" ? { digestHourLocal } : {}),
              }
            : {}),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || "Subscription registration failed.");
      } else {
        setStatusMsg("✓ Subscription registered successfully!");
        setWebhookUrl("");
        setWebhookSecret("");
        setEmailAddress("");
        setTelegramChatId("");
        await loadSubscriptions(address);
      }
    } catch (err) {
      setErrorMsg(`Subscription error: ${String(err)}`);
    } finally {
      setLoading(false);
    }
  }

  async function handleDelete(id: string) {
    if (!address) return;
    const auth = await signFreshChallenge();
    if (!auth) return;
    try {
      const res = await fetch(`/api/notifications?id=${id}&address=${address}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(auth),
      });
      if (res.ok) {
        setStatusMsg("Subscription removed.");
        await loadSubscriptions(address);
      }
    } catch (err) {
      setErrorMsg(`Delete failed: ${String(err)}`);
    }
  }

  async function handleTestDispatch(id: string) {
    if (!address) return;
    const auth = await signFreshChallenge();
    if (!auth) return;
    setStatusMsg("Dispatching test notification…");
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test_dispatch", address, subscriptionId: id, ...auth }),
      });
      const data = await res.json();
      if (res.ok && data.result.successCount > 0) {
        setStatusMsg("✓ Test notification delivered successfully!");
      } else {
        setErrorMsg(`Test delivery failed. Result: ${JSON.stringify(data)}`);
      }
    } catch (err) {
      setErrorMsg(`Test dispatch error: ${String(err)}`);
    }
  }

  function toggleEvent(evt: StreamEventType) {
    setSelectedEvents((prev) =>
      prev.includes(evt) ? prev.filter((x) => x !== evt) : [...prev, evt]
    );
  }

  return (
    <main className="wrap">
      <div style={{ marginBottom: 16 }}>
        <Link href="/" style={{ fontSize: 13, color: "var(--muted)" }}>
          {t("notifications.backToApp")}</Link>
      </div>
      <SettingsNav />

      <header style={{ marginBottom: 24 }}>
        <h1>{t("notifications.channelsTitle")}</h1>
        <p className="muted">
          {t("notifications.channelsHelp")}</p>
      </header>

      {statusMsg ? <div className="ok" style={{ marginBottom: 16 }}>{statusMsg}</div> : null}
      {errorMsg ? <div className="err" style={{ marginBottom: 16 }}>{errorMsg}</div> : null}

      {/* Wallet & Abuse Verification Section */}
      <section className="card" style={{ marginBottom: 20 }}>
        <h2 style={{ fontSize: 18, margin: "0 0 12px 0" }}>{t("notifications.step1Title")}</h2>
        {!address ? (
          <div>
            <p className="muted">{t("notifications.connectWalletHelp")}</p>
            <button type="button" onClick={connectWallet}>
              {t("notifications.connectFreighter")}</button>
          </div>
        ) : (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
              <span className="mono" style={{ fontSize: 14 }}>{address}</span>
              <span
                className="badge-pill"
                style={{
                  background: signature ? "var(--status-success-subtle)" : "var(--status-warning-subtle)",
                  color: signature ? "var(--green)" : "var(--amber)",
                }}
              >
                {signature ? t("notifications.verifiedOwner") : t("notifications.signatureRequired")}
              </span>
            </div>

            {!signature ? (
              <div>
                <p className="muted" style={{ fontSize: 13 }}>
                  {t("notifications.abuseControl")}</p>
                <button
                  type="button"
                  onClick={requestAndSignChallenge}
                  disabled={loading}
                >
                  {loading ? t("notifications.signing") : t("notifications.signChallenge")}
                </button>
              </div>
            ) : (
              <p className="muted" style={{ fontSize: 12 }}>
                {t("notifications.signatureActive")}</p>
            )}
          </div>
        )}
      </section>

      {/* Subscription Creation Form */}
      {address && signature ? (
        <section className="card" style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, margin: "0 0 16px 0" }}>{t("notifications.step2Title")}</h2>
          <form onSubmit={handleSubscribe}>
            <label htmlFor="channel-select">{t("notifications.channelType")}</label>
            <select
              id="channel-select"
              value={channel}
              onChange={(e) => setChannel(e.target.value as NotificationChannelType)}
            >
              <option value="webhook">{t("notifications.webhookOption")}</option>
              <option value="email">{t("notifications.emailOption")}</option>
              <option value="telegram">{t("notifications.telegramOption")}</option>
              <option value="sms">{t("notifications.smsOption")}</option>
              <option value="web_push">{t("notifications.webPushOption")}</option>
            </select>

            {channel === "webhook" ? (
              <>
                <label htmlFor="webhook-url">{t("notifications.endpointUrl")}</label>
                <input
                  id="webhook-url"
                  type="text"
                  placeholder={t("notifications.endpointPlaceholder")}
                  value={webhookUrl}
                  onChange={(e) => setWebhookUrl(e.target.value)}
                  required
                />

                <label htmlFor="webhook-secret">{t("notifications.hmacSecret")}</label>
                <input
                  id="webhook-secret"
                  type="text"
                  placeholder={t("notifications.hmacPlaceholder")}
                  value={webhookSecret}
                  onChange={(e) => setWebhookSecret(e.target.value)}
                />
              </>
            ) : null}

            {channel === "email" ? (
              <>
                <label htmlFor="email-addr">{t("notifications.destinationEmail")}</label>
                <input
                  id="email-addr"
                  type="text"
                  placeholder={t("notifications.emailPlaceholder")}
                  value={emailAddress}
                  onChange={(e) => setEmailAddress(e.target.value)}
                  required
                />
              </>
            ) : null}

            {channel === "telegram" ? (
              <>
                <label htmlFor="telegram-chat">{t("notifications.telegramChatId")}</label>
                <input
                  id="telegram-chat"
                  type="text"
                  placeholder="123456789"
                  value={telegramChatId}
                  onChange={(e) => setTelegramChatId(e.target.value)}
                  required
                />
              </>
            ) : null}

            {channel === "sms" ? (
              <>
                <label htmlFor="sms-phone">{t("notifications.phone")}</label>
                <input
                  id="sms-phone"
                  type="text"
                  placeholder="+15551234567"
                  value={smsPhone}
                  onChange={(e) => setSmsPhone(e.target.value)}
                  required
                />
                <div style={{ display: "flex", gap: 8, marginBottom: 12, alignItems: "center" }}>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!address || !smsPhone) return;
                      const auth = await signFreshChallenge();
                      if (!auth) return;
                      const res = await fetch("/api/notifications", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          action: "verify_phone_request",
                          address,
                          phoneNumber: smsPhone,
                          ...auth,
                        }),
                      });
                      const data = await res.json();
                      // The server only returns ok after the configured SMS
                      // provider accepted the message; otherwise it returns
                      // a clear error and no code was sent.
                      if (res.ok && data.sent) {
                        setStatusMsg(t("notifications.codeSent"));
                      } else {
                        setErrorMsg(data.error || t("notifications.codeSendFailed"));
                      }
                    }}
                  >
                    {t("notifications.sendCode")}
                  </button>
                  <input
                    aria-label={t("notifications.smsCodeAria")}
                    type="text"
                    placeholder={t("notifications.smsCodePlaceholder")}
                    value={smsCode}
                    onChange={(e) => setSmsCode(e.target.value)}
                    style={{ maxWidth: 140, margin: 0 }}
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      if (!address || !smsPhone || !smsCode) return;
                      const auth = await signFreshChallenge();
                      if (!auth) return;
                      const res = await fetch("/api/notifications", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                          action: "verify_phone_confirm",
                          address,
                          phoneNumber: smsPhone,
                          code: smsCode,
                          ...auth,
                        }),
                      });
                      const data = await res.json();
                      setStatusMsg(res.ok ? t("notifications.phoneVerified") : data.error || t("notifications.invalidCode"));
                    }}
                  >
                    {t("notifications.verifyCode")}
                  </button>
                </div>
              </>
            ) : null}

            {channel === "web_push" ? (
              <>
                <label htmlFor="push-endpoint">{t("notifications.pushEndpoint")}</label>
                <input
                  id="push-endpoint"
                  type="text"
                  placeholder={t("notifications.pushEndpointPlaceholder")}
                  value={pushEndpoint}
                  onChange={(e) => setPushEndpoint(e.target.value)}
                  required
                />
                <label htmlFor="push-p256dh">{t("notifications.pushP256dh")}</label>
                <input
                  id="push-p256dh"
                  type="text"
                  value={pushP256dh}
                  onChange={(e) => setPushP256dh(e.target.value)}
                  required
                />
                <label htmlFor="push-auth">{t("notifications.pushAuth")}</label>
                <input
                  id="push-auth"
                  type="text"
                  value={pushAuth}
                  onChange={(e) => setPushAuth(e.target.value)}
                  required
                />
              </>
            ) : null}

            <label>{t("notifications.eventsToMonitor")}</label>
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", margin: "8px 0" }}>
              <label style={{ textTransform: "none", display: "inline-flex", alignItems: "center", gap: 6, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={selectedEvents.includes("claim")}
                  onChange={() => toggleEvent("claim")}
                />
                {t("notifications.eventWithdrawals")}</label>
              <label style={{ textTransform: "none", display: "inline-flex", alignItems: "center", gap: 6, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={selectedEvents.includes("liveness")}
                  onChange={() => toggleEvent("liveness")}
                />
                {t("notifications.eventLiveness")}</label>
              <label style={{ textTransform: "none", display: "inline-flex", alignItems: "center", gap: 6, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={selectedEvents.includes("cancel")}
                  onChange={() => toggleEvent("cancel")}
                />
                {t("notifications.eventCancellations")}</label>
              <label style={{ textTransform: "none", display: "inline-flex", alignItems: "center", gap: 6, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={selectedEvents.includes("created")}
                  onChange={() => toggleEvent("created")}
                />
                {t("notifications.created")}
              </label>
              <label style={{ textTransform: "none", display: "inline-flex", alignItems: "center", gap: 6, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={selectedEvents.includes("topped_up")}
                  onChange={() => toggleEvent("topped_up")}
                />
                {t("notifications.eventToppedUp")}</label>
              <label style={{ textTransform: "none", display: "inline-flex", alignItems: "center", gap: 6, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={selectedEvents.includes("paused")}
                  onChange={() => toggleEvent("paused")}
                />
                {t("notifications.eventPaused")}</label>
              <label style={{ textTransform: "none", display: "inline-flex", alignItems: "center", gap: 6, margin: 0 }}>
                <input
                  type="checkbox"
                  checked={selectedEvents.includes("resumed")}
                  onChange={() => toggleEvent("resumed")}
                />
                {t("notifications.eventResumed")}</label>
            </div>

            <label htmlFor="digest-select">{t("notifications.frequency")}</label>
            <select
              id="digest-select"
              value={digest}
              onChange={(e) => setDigest(e.target.value as NotificationDigestOption)}
            >
              <option value="instant">{t("notifications.instant")}</option>
              <option value="hourly_digest">{t("notifications.hourly")}</option>
              <option value="daily_digest">{t("notifications.daily")}</option>
            </select>

            <div style={{ margin: "12px 0" }}>
              <label style={{ textTransform: "none", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <input
                  type="checkbox"
                  checked={quietEnabled}
                  onChange={(e) => setQuietEnabled(e.target.checked)}
                />
                {t("notifications.quietEnable")}
              </label>
              {quietEnabled ? (
                <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                  <input
                    aria-label={t("notifications.quietStart")}
                    type="number"
                    min={0}
                    max={23}
                    value={quietStart}
                    onChange={(e) => setQuietStart(Number(e.target.value))}
                    style={{ maxWidth: 80 }}
                  />
                  <input
                    aria-label={t("notifications.quietEnd")}
                    type="number"
                    min={0}
                    max={23}
                    value={quietEnd}
                    onChange={(e) => setQuietEnd(Number(e.target.value))}
                    style={{ maxWidth: 80 }}
                  />
                  <input
                    aria-label={t("notifications.quietTimezone")}
                    type="text"
                    value={quietTz}
                    onChange={(e) => setQuietTz(e.target.value)}
                    placeholder="UTC"
                    style={{ maxWidth: 180 }}
                  />
                </div>
              ) : null}
            </div>
            {channel === "email" && digest !== "instant" ? (
              <>
                <label htmlFor="digest-timezone">{t("notifications.digestTimeZone")}</label>
                <select
                  id="digest-timezone"
                  value={timeZone}
                  onChange={(e) => setTimeZoneChoice(e.target.value)}
                >
                  {timeZoneOptions.map((zone) => (
                    <option key={zone} value={zone}>
                      {zone}
                    </option>
                  ))}
                </select>

                {digest === "daily_digest" ? (
                  <>
                    <label htmlFor="digest-hour">{t("notifications.digestHour")}</label>
                    <select
                      id="digest-hour"
                      value={String(digestHourLocal)}
                      onChange={(e) => setDigestHourLocal(Number(e.target.value))}
                    >
                      {Array.from({ length: 24 }, (_, hour) => (
                        <option key={hour} value={String(hour)}>
                          {`${String(hour).padStart(2, "0")}:00`}
                        </option>
                      ))}
                    </select>
                  </>
                ) : null}

                <p id="digest-schedule-help" className="muted" style={{ fontSize: 12, margin: "4px 0 12px 0" }}>
                  {t("notifications.digestScheduleHelp")}
                </p>
              </>
            ) : null}

            <button type="submit" disabled={loading}>
              {loading ? t("notifications.registering") : t("notifications.registerChannel")}
            </button>
          </form>
        </section>
      ) : null}

      {/* Active Subscriptions List */}
      <section style={{ marginBottom: 32 }}>
        <h2 style={{ fontSize: 18, margin: "0 0 14px 0" }}>{t("notifications.activeSubscriptions")}</h2>
        {subscriptions.length === 0 ? (
          <div className="card" style={{ textAlign: "center", padding: "32px 16px" }}>
            <p className="muted" style={{ margin: 0 }}>
              {t("notifications.noChannels")}</p>
          </div>
        ) : (
          <div>
            {subscriptions.map((sub) => (
              <div key={sub.id} className="stream-card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                    <span className="mono" style={{ fontWeight: 700, fontSize: 15, textTransform: "uppercase" }}>
                      {sub.channel}
                    </span>
                    <span
                      className="status-badge"
                      style={{
                        background:
                          sub.status === "active"
                            ? "var(--status-success-subtle)"
                            : sub.status === "bounced"
                            ? "var(--status-danger-subtle)"
                            : "var(--status-warning-subtle)",
                        color:
                          sub.status === "active"
                            ? "var(--green)"
                            : sub.status === "bounced"
                            ? "var(--red)"
                            : "var(--amber)",
                      }}
                    >
                      {sub.status}
                    </span>
                  </div>

                  <div className="mono muted" style={{ fontSize: 13, marginBottom: 4 }}>
                    {sub.channel === "webhook" ? sub.config.webhook?.url : null}
                    {sub.channel === "email" ? sub.config.email?.email : null}
                    {sub.channel === "telegram" ? `Chat ID: ${sub.config.telegram?.chatId}` : null}
                  </div>

                  {sub.channel === "email" && sub.timeZone && sub.digest && sub.digest !== "instant" ? (
                    <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
                      {sub.digest === "daily_digest"
                        ? `Daily digest at ${String(sub.digestHourLocal ?? 9).padStart(2, "0")}:00 ${sub.timeZone}`
                        : `Hourly digest on local hours (${sub.timeZone})`}
                    </div>
                  ) : null}

                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {sub.eventTypes.map((t) => (
                      <span key={t} className="badge-pill" style={{ background: "var(--surface-subtle)", color: "var(--text)" }}>
                        {t}
                      </span>
                    ))}
                  </div>

                  {sub.bounceReason ? (
                    <div className="err" style={{ fontSize: 11, marginTop: 4 }}>
                      {t("notifications.bounceReason")}{" "}{sub.bounceReason}
                    </div>
                  ) : null}
                </div>

                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="page-btn"
                    style={{ margin: 0, padding: "6px 12px" }}
                    onClick={() => handleTestDispatch(sub.id)}
                  >
                    {t("notifications.testSend")}</button>
                  <button
                    type="button"
                    className="page-btn"
                    style={{ margin: 0, padding: "6px 12px", color: "var(--red)", borderColor: "var(--status-danger-border)" }}
                    onClick={() => handleDelete(sub.id)}
                  >
                    {t("notifications.delete")}</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Architecture & Delivery Guarantee Callout */}
      <aside
        style={{
          background: "var(--accent-subtle-soft)",
          border: "1px solid var(--accent-border)",
          borderRadius: 8,
          padding: "16px 20px",
          fontSize: 13,
          color: "var(--muted)",
          lineHeight: 1.6,
        }}
      >
        <h3 style={{ color: "var(--text)", fontSize: 14, margin: "0 0 8px 0" }}>
          {t("notifications.deliveryTitle")}</h3>
        <ul style={{ margin: "0 0 8px 0", paddingLeft: 20 }}>
          <li>
            <strong>{t("notifications.atLeastOnceTitle")}</strong> {t("notifications.atLeastOnceBefore")}{" "}<code>{t("notifications.idempotencyKey")}</code>
            {t("notifications.atLeastOnceMid")}{" "}<code>{t("notifications.evtExample")}</code>{t("notifications.atLeastOnceAfter")}</li>
          <li>
            <strong>{t("notifications.hmacAuthTitle")}</strong> {t("notifications.hmacAuthBefore")}{" "}<code>{t("notifications.signatureHeader")}</code>
            {t("notifications.hmacAuthAfter")}</li>
          <li>
            <strong>{t("notifications.backoffTitle")}</strong> {t("notifications.backoffBefore")}{" "}<code>{t("notifications.backoffFormula")}</code>
            {t("notifications.backoffAfter")}</li>
          <li>
            <strong>{t("notifications.tzDigestsTitle")}</strong> {t("notifications.tzDigestsBody")}</li>
          <li>
            <strong>{t("notifications.bounceTitle")}</strong> {t("notifications.bounceBody")}</li>
        </ul>
      </aside>
    </main>
  );
}
