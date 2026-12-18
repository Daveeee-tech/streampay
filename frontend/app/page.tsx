"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  createStream,
  createStreamFromTemplate,
  createStreams,
  withdrawFromStream,
  withdrawMaxFromStream,
  claimStreamsWithReceipt,
  withdrawAllFromStreams,
  topUpStream,
  cancelStream,
  readStream,
  fetchStreamsFor,
  fetchAssetMeta,
  describeError,
  type StreamView,
} from "@/lib/stellar";
import { BATCH_CLAIM_ENABLED } from "@/lib/withdrawal";
import { formatAmount } from "@/lib/format";
import { loadStreamIds, saveStreamId } from "@/lib/storage";
import { rememberRecentRecipient } from "@/lib/address-book";
import { useStreamEvents, toStreamView } from "@/lib/useStreamEvents";
import {
  normalizeStreamStatus,
  useStreamStatusAnnouncements,
} from "@/lib/use-stream-status-announcements";
import { useWallet } from "@/lib/wallet-context";
import { useLocale } from "@/lib/i18n/provider";
import StreamForm from "@/components/StreamForm";
import BatchStreamForm from "@/components/BatchStreamForm";
import PayrollPlanningPanel from "@/components/PayrollPlanningPanel";
import RecipientOnboardingChecklist from "@/components/RecipientOnboardingChecklist";
import StreamList from "@/components/StreamList";
import TaxLotExport from "@/components/TaxLotExport";
import PayslipPanel from "@/components/PayslipPanel";
import WalletButton from "@/components/WalletButton";
import LandingPage from "@/components/landing/LandingPage";
import { useToast } from "@/components/toast";
import {
  GALLERY_COPY as galleryCopy,
  hasInstantiateHandoffParams,
  parseInstantiateHandoffParams,
} from "@/lib/template-gallery";

function Home() {
  const toast = useToast();
  // Gallery checkout (#792): an Active template links here with its locked
  // fields as query params. Parse fail-closed — a partial/malformed link
  // applies no template and is flagged, never silently prefilled.
  const searchParams = useSearchParams();
  const templateHandoff = parseInstantiateHandoffParams(
    new URLSearchParams(searchParams.toString())
  );
  const invalidTemplateHandoff =
    templateHandoff === null &&
    hasInstantiateHandoffParams(new URLSearchParams(searchParams.toString()));
  const { address, signTransaction } = useWallet();
  const { t, formatToken } = useLocale();
  const [streams, setStreams] = useState<StreamView[]>([]);
  const [lookupId, setLookupId] = useState("");
  const [lookupLoading, setLookupLoading] = useState(false);
  const [claimAllLoading, setClaimAllLoading] = useState(false);

  useStreamStatusAnnouncements(streams);

  async function onConnected(addr: string) {
    // Rehydrate the cached list (ids only; state is always read fresh).
    const cached = loadStreamIds(addr);
    if (cached.length > 0) {
      const views = await Promise.all(
        cached.map((id) => readStream(id).catch(() => null))
      );
      const validViews = views
        .filter((s): s is StreamView => s !== null)
        .reverse();
      setStreams((prev) => {
        const byId = new Map<string, StreamView>();
        for (const s of prev) byId.set(s.id, s);
        for (const s of validViews) byId.set(s.id, s);
        return Array.from(byId.values()).sort(
          (a, b) => Number(b.id) - Number(a.id)
        );
      });
    }
  }

  // Fire rehydration once address becomes known.
  const [lastAddress, setLastAddress] = useState<string | null>(null);
  if (address && address !== lastAddress) {
    setLastAddress(address);
    void onConnected(address);
  }

  async function refresh(id: string) {
    try {
      const s = await readStream(id);
      setStreams((prev) => [s, ...prev.filter((x) => x.id !== id)]);
      if (address) saveStreamId(address, id);
    } catch (e) {
      toast.error(describeError(e));
    }
  }

  async function discover() {
    if (!address) return;
    try {
      const [asRecipient, asSender] = await Promise.all([
        fetchStreamsFor(address, "recipient"),
        fetchStreamsFor(address, "sender"),
      ]);
      const byId = new Map<string, StreamView>();
      for (const s of [...asRecipient, ...asSender]) byId.set(s.id, s);
      const found = [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id));
      setStreams((prev) => {
        const map = new Map<string, StreamView>();
        for (const s of prev) map.set(s.id, s);
        for (const s of found) map.set(s.id, s);
        return Array.from(map.values()).sort(
          (a, b) => Number(b.id) - Number(a.id)
        );
      });
      toast.info(t("home.discovered", { count: found.length }));
      for (const s of found) saveStreamId(address, s.id);
    } catch (e) {
      toast.error(describeError(e));
    }
  }

  async function handleClaimAll() {
    if (!address) return;
    setClaimAllLoading(true);
    try {
      const res = await withdrawAllFromStreams(address, signTransaction);
      if (res.successfulStreamIds.length === 0) {
        if (res.failedStreams.length > 0) {
          toast.info(t("home.noFundsClaimAll", { count: res.failedStreams.length }));
        } else {
          toast.info(t("home.noClaimableStreams"));
        }
      } else {
        const transferSummaries = await Promise.all(
          res.transfers.map(async (transfer) => {
            try {
              const meta = await fetchAssetMeta(transfer.token);
              return `${formatAmount(transfer.amount, meta.decimals)} ${meta.code}`;
            } catch {
              return `${transfer.amount} units`;
            }
          })
        );
        const messages = [
          t("home.claimAllSuccess", {
            amounts: transferSummaries.join(", "),
            count: res.successfulStreamIds.length,
          }),
        ];
        if (res.failedStreams.length > 0) {
          messages.push(t("home.claimAllSkipped", { count: res.failedStreams.length }));
        }
        if (res.nextOffset !== null) {
          messages.push(t("home.claimAllMore", { offset: res.nextOffset }));
        }
        toast.success(messages.join(" "));
        await Promise.all(
          res.successfulStreamIds.map((id) => refresh(id).catch(() => null))
        );
      }
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setClaimAllLoading(false);
    }
  }

  // Live real-time stream event push from indexer via SSE
  const {
    isLive,
    isPollingFallback,
    status: sseStatus,
    lastEventAt,
    reconnect: reconnectSse,
  } = useStreamEvents({
    address,
    enabled: Boolean(address),
    onEvent: (event) => {
      if (event.eventType === "stream_created") {
        if (event.stream) {
          const view = toStreamView(event.stream);
          setStreams((prev) => [view, ...prev.filter((x) => x.id !== view.id)]);
        } else {
          void refresh(event.streamId);
        }
        if (address) saveStreamId(address, event.streamId);
        toast.info(t("home.created", { id: event.streamId }));
      } else if (event.stream) {
        const view = toStreamView(event.stream);
        setStreams((prev) => prev.map((s) => (s.id === view.id ? view : s)));
        const status = normalizeStreamStatus(view.status);
        const statusKey = `stream-status:${view.id}:${status}`;
        if (event.eventType === "stream_cancelled") {
          toast.info(t("home.cancelled", { id: view.id }), undefined, statusKey);
        } else if (event.eventType === "stream_paused" || event.eventType === "stream_resumed") {
          toast.info(
            t("home.statusChanged", { id: view.id, status }),
            undefined,
            statusKey
          );
        } else {
          toast.info(t("home.streamEvent", { id: view.id, event: event.eventType }));
        }
      } else {
        void refresh(event.streamId);
      }
    },
    onFallbackPoll: async () => {
      if (!address) return;
      try {
        const [asRecipient, asSender] = await Promise.all([
          fetchStreamsFor(address, "recipient"),
          fetchStreamsFor(address, "sender"),
        ]);
        const byId = new Map<string, StreamView>();
        for (const s of [...asRecipient, ...asSender]) byId.set(s.id, s);
        const found = [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id));
        setStreams((prev) => {
          const map = new Map<string, StreamView>();
          for (const s of prev) map.set(s.id, s);
          for (const s of found) map.set(s.id, s);
          return Array.from(map.values()).sort(
            (a, b) => Number(b.id) - Number(a.id)
          );
        });
        for (const s of found) saveStreamId(address, s.id);
      } catch {
        // Silent on background poll errors to avoid disrupting user
      }
    },
    fallbackPollIntervalMs: 12_000,
  });

  async function fetchStreamById() {
    const id = lookupId.trim();

    if (!id) {
      toast.error(t("home.enterStreamId"));
      return;
    }

    setLookupLoading(true);

    try {
      const stream = await readStream(id);
      setStreams((prev) => [stream, ...prev.filter((x) => x.id !== stream.id)]);
      toast.success(t("home.streamLoaded", { id: stream.id }));
      setLookupId("");
    } catch {
      toast.error(t("home.streamNotFound"));
    } finally {
      setLookupLoading(false);
    }
  }

  if (!address) {
    return <LandingPage />;
  }

  return (
    <main className="wrap">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap" }}>
        <h1>{t("home.title")}</h1>
        <div style={{ display: "flex", gap: "16px", alignItems: "baseline" }}>
          <Link
            href="/benchmarks"
            style={{
              color: "var(--accent2)",
              textDecoration: "none",
              fontSize: "13px",
              fontWeight: 600,
            }}
          >
            Benchmarks 📊
          </Link>
          <a
            href="/simulator"
            style={{
              color: "var(--accent2)",
              textDecoration: "none",
              fontSize: "13px",
              fontWeight: 600,
            }}
          >
            {t("chrome.simulatorLink")}
          </a>
          <Link href="/settings" style={{ color: "var(--accent2)", fontSize: "13px", textDecoration: "none", fontWeight: 600 }}>
            {t("home.settings")}
          </Link>
          <WalletButton />
          <Link href="/listings" style={{ color: "var(--accent2)", fontSize: "14px", textDecoration: "none" }}>
            {t("home.browse")}
          </Link>
        </div>
      </div>
      <p className="muted">
        {t("home.connectedLabel")} <code>{address}</code>
      </p>

      <RecipientOnboardingChecklist
        address={address}
        streams={streams}
        onDiscover={discover}
        onClaimAll={handleClaimAll}
        claimAllLoading={claimAllLoading}
      />

      <TaxLotExport address={address} />

      <PayslipPanel address={address} />

      {invalidTemplateHandoff && (
        <p role="alert" className="err">
          {galleryCopy.invalidHandoff}
        </p>
      )}

      <StreamForm
        key={
          templateHandoff ? `template-${searchParams.toString()}` : "manual"
        }
        sender={address}
        templateHandoff={templateHandoff}
        onCreateFromTemplate={async (args) => {
          try {
            const id = await createStreamFromTemplate(
              address,
              {
                templateId: args.templateId,
                templateVersion: args.templateVersion,
                token: args.token,
                recipient: args.recipient,
                deposit: args.deposit,
              },
              signTransaction
            );
            rememberRecentRecipient(address, args.recipient, t);
            toast.success(t("home.created", { id }));
            await refresh(String(id));
          } catch (e) {
            toast.error(describeError(e));
          }
        }}
        onCreate={async (args) => {
          try {
            const id = await createStream(address, args, signTransaction);
            rememberRecentRecipient(address, args.recipient, t);
            toast.success(t("home.created", { id }));
            await refresh(String(id));
          } catch (e) {
            toast.error(describeError(e));
          }
        }}
      />

      <BatchStreamForm
        makerAddress={address}
        onCreate={async (token, entries, cancelable) => {
          try {
            const ids = await createStreams(address, token, entries, cancelable, signTransaction);
            for (const entry of entries) {
              rememberRecentRecipient(address, entry.recipient, t);
            }
            toast.success(
              t("home.batchCreated", {
                count: ids.length,
                ids: ids.map((id) => `#${id}`).join(", "),
              })
            );
            await Promise.all(ids.map((id) => refresh(String(id))));
            return true;
          } catch (e) {
            toast.error(describeError(e));
            return false;
          }
        }}
      />

      <PayrollPlanningPanel address={address} streams={streams} />

      <section className="card">
        <h2>{t("home.fetchById")}</h2>

        <div className="row">
          <input
            type="text"
            inputMode="numeric"
            placeholder={t("home.streamIdPlaceholder")}
            value={lookupId}
            onChange={(e) => setLookupId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                void fetchStreamById();
              }
            }}
          />

          <button
            type="button"
            onClick={fetchStreamById}
            disabled={lookupLoading}
          >
            {lookupLoading ? t("home.fetching") : t("home.fetch")}
          </button>
        </div>
      </section>

      <section className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px", flexWrap: "wrap", gap: "8px" }}>
          <h2 style={{ margin: 0 }}>{t("home.yourStreams")}</h2>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12px" }}>
            {isLive && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  color: "var(--status-success)",
                  background: "var(--status-success-subtle)",
                  padding: "4px 10px",
                  borderRadius: "999px",
                  border: "1px solid var(--status-success-border)",
                  fontWeight: 600,
                }}
                title="Connected to indexer live event feed via Server-Sent Events"
              >
                <span
                  style={{
                    width: "8px",
                    height: "8px",
                    borderRadius: "50%",
                    background: "var(--status-success)",
                    boxShadow: "0 0 8px var(--status-success)",
                  }}
                />
                Live (SSE)
              </span>
            )}
            {isPollingFallback && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  color: "var(--status-warning)",
                  background: "var(--status-warning-subtle)",
                  padding: "4px 10px",
                  borderRadius: "999px",
                  border: "1px solid var(--status-warning-border)",
                  fontSize: "12px",
                }}
                title="SSE feed disconnected. Polling fallback active (every 12s)."
              >
                <span
                  style={{
                    width: "8px",
                    height: "8px",
                    borderRadius: "50%",
                    background: "var(--status-warning)",
                  }}
                />
                Fallback Polling
                <button
                  type="button"
                  onClick={reconnectSse}
                  style={{
                    background: "none",
                    border: "none",
                    color: "inherit",
                    textDecoration: "underline",
                    cursor: "pointer",
                    padding: 0,
                    marginLeft: "4px",
                    fontSize: "11px",
                  }}
                >
                  {t("home.reconnect")}
                </button>
              </span>
            )}
            {!isLive && !isPollingFallback && sseStatus === "connecting" && (
              <span
                style={{
                  color: "var(--foreground-muted)",
                  fontSize: "12px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                <span
                  style={{
                    width: "8px",
                    height: "8px",
                    borderRadius: "50%",
                    background: "var(--foreground-muted)",
                  }}
                />
                {t("home.connectingFeed")}
              </span>
            )}
          </div>
        </div>
        <div className="row" style={{ alignItems: "center" }}>
          <button onClick={discover} title={t("home.discoverOnchain")}>
            {t("home.discoverOnchain")}
          </button>
          <button
            type="button"
            onClick={handleClaimAll}
            disabled={claimAllLoading}
            title={t("home.claimAllTitle")}
            style={{
              background: "var(--accent-strong)",
              color: "var(--foreground-on-accent)",
              fontWeight: 600,
            }}
          >
            {claimAllLoading ? t("home.claimingAll") : t("home.claimAll")}
          </button>
          {lastEventAt && (
            <span className="muted" style={{ fontSize: "12px" }}>
              {t("home.lastLiveEvent", { time: lastEventAt.toLocaleTimeString() })}
            </span>
          )}
        </div>

        <StreamList
          streams={streams}
          onWithdraw={async (id, amount) => {
            try {
              await withdrawFromStream(address, id, amount, signTransaction);
              const target = streams.find((s) => s.id === id);
              let amountLabel = `${amount} ${t("home.unitsWord")}`;
              if (target) {
                const meta = await fetchAssetMeta(target.token);
                amountLabel = `${formatToken(BigInt(amount), meta.decimals)} ${meta.code}`;
              }
              toast.success(t("home.withdrew", { amount: amountLabel, id }));
              await refresh(id);
            } catch (e) {
              toast.error(describeError(e));
            }
          }}
          onWithdrawMax={async (id) => {
            try {
              const paid = await withdrawMaxFromStream(address, id, signTransaction);
              const target = streams.find((s) => s.id === id);
              let paidLabel = `${paid} ${t("home.unitsWord")}`;
              if (target) {
                const meta = await fetchAssetMeta(target.token);
                paidLabel = `${formatToken(paid, meta.decimals)} ${meta.code}`;
              }
              toast.success(t("home.claimed", { amount: paidLabel, id }));
              await refresh(id);
            } catch (e) {
              toast.error(describeError(e));
            }
          }}
          onClaimBatch={
            BATCH_CLAIM_ENABLED
              ? async (ids) => {
                  try {
                    const receipt = await claimStreamsWithReceipt(
                      address,
                      ids,
                      signTransaction
                    );
                    const settled = receipt.rows.filter((row) => row.settled);
                    const skipped = receipt.rows.length - settled.length;
                    toast.success(
                      t("home.batchClaimSummary", {
                        count: settled.length,
                        total: String(receipt.total),
                        skipped,
                      })
                    );
                    await Promise.all(
                      receipt.rows.map((row) => refresh(row.streamId))
                    );
                  } catch (e) {
                    toast.error(describeError(e));
                  }
                }
              : undefined
          }
          onTopUp={async (id, amount) => {
            try {
              await topUpStream(address, id, amount, signTransaction);
              const target = streams.find((s) => s.id === id);
              let amountLabel = `${amount} ${t("home.unitsWord")}`;
              if (target) {
                const meta = await fetchAssetMeta(target.token);
                amountLabel = `${formatToken(BigInt(amount), meta.decimals)} ${meta.code}`;
              }
              toast.success(t("home.toppedUp", { amount: amountLabel, id }));
              await refresh(id);
            } catch (e) {
              toast.error(describeError(e));
            }
          }}
          onCancel={async (id) => {
            try {
              await cancelStream(address, id, signTransaction);
              toast.success(
                t("home.cancelled", { id }),
                undefined,
                `stream-status:${id}:cancelled`
              );
              await refresh(id);
            } catch (e) {
              toast.error(describeError(e));
            }
          }}
          onRefresh={(id) => refresh(id)}
        />
      </section>
    </main>
  );
}

// useSearchParams needs a Suspense boundary for static prerendering.
export default function HomePage() {
  return (
    <Suspense fallback={null}>
      <Home />
    </Suspense>
  );
}
