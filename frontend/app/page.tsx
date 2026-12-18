"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  createStream,
  createStreams,
  withdrawFromStream,
  withdrawMaxFromStream,
  claimStreamsWithReceipt,
  topUpStream,
  cancelStream,
  readStream,
  fetchStreamsFor,
  fetchAssetMeta,
  describeError,
  NETWORK_LABEL,
  type StreamView,
} from "@/lib/stellar";
import { BATCH_CLAIM_ENABLED } from "@/lib/withdrawal";
import {
  clearClaimAllRun,
  claimFailureKindParam,
  computeClaimAllProgress,
  estimatedClaimTotal,
  executeClaimAllRun,
  loadClaimAllRun,
  saveClaimAllRun,
  type ClaimAllRun,
} from "@/lib/claim-all";
import { buildClaimAllRun, settleClaimAllChunk } from "@/lib/claim-all-runner";
import { loadStreamIds, saveStreamId } from "@/lib/storage";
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
import ClaimAllProgressPanel from "@/components/ClaimAllProgressPanel";
import TaxLotExport from "@/components/TaxLotExport";
import WalletButton from "@/components/WalletButton";
import LandingPage from "@/components/landing/LandingPage";
import { useToast } from "@/components/toast";

export default function Home() {
  const toast = useToast();
  const { address, signTransaction } = useWallet();
  const { t, formatToken } = useLocale();
  const [streams, setStreams] = useState<StreamView[]>([]);
  const [lookupId, setLookupId] = useState("");
  const [lookupLoading, setLookupLoading] = useState(false);
  const [claimRun, setClaimRun] = useState<ClaimAllRun | null>(null);
  const [claimPreparing, setClaimPreparing] = useState(false);
  const addressRef = useRef<string | null>(address);
  const claimRunningRef = useRef(false);

  useEffect(() => {
    addressRef.current = address;
  }, [address]);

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

  // Restore an unfinished claim-all run after reload or reconnect. The run is
  // keyed by network + address, so another account never sees it. Same
  // render-time derivation pattern as `lastAddress` above.
  const [claimRestoredFor, setClaimRestoredFor] = useState<string | null>(null);
  if (address !== claimRestoredFor) {
    setClaimRestoredFor(address);
    if (!address) {
      setClaimRun(null);
    } else {
      const stored = loadClaimAllRun(NETWORK_LABEL, address);
      if (stored && stored.chunks.length <= 1 && stored.status === "completed") {
        clearClaimAllRun(NETWORK_LABEL, address);
        setClaimRun(null);
      } else {
        setClaimRun(stored);
      }
    }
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

  async function refreshClaimedStreams(run: ClaimAllRun) {
    if (addressRef.current !== run.address) return;
    const progress = computeClaimAllProgress(run);
    await Promise.all(
      progress.settledStreamIds.map((id) => refresh(id).catch(() => null))
    );
  }

  function formatClaimTotals(run: ClaimAllRun): string {
    const progress = computeClaimAllProgress(run);
    return progress.totals
      .map((total) => {
        const asset = run.assets.find((candidate) => candidate.token === total.token);
        const decimals = asset?.decimals ?? 7;
        const code =
          asset?.code ??
          (total.token.length > 8
            ? `${total.token.slice(0, 4)}…${total.token.slice(-4)}`
            : total.token || t("home.unitsWord"));
        return `${formatToken(total.amount, decimals)} ${code}`;
      })
      .join(", ");
  }

  async function runClaimAllFlow(initial: ClaimAllRun) {
    if (claimRunningRef.current) return;
    claimRunningRef.current = true;
    const multi = initial.chunks.length > 1;
    let finalRun = initial;
    try {
      finalRun = await executeClaimAllRun(initial, {
        signer: signTransaction,
        settleChunk: settleClaimAllChunk,
        getConnectedAddress: () => addressRef.current,
        onUpdate: (updated) => {
          finalRun = updated;
          saveClaimAllRun(updated);
          if (addressRef.current === updated.address) setClaimRun(updated);
        },
      });
    } catch (e) {
      toast.error(describeError(e));
      return;
    } finally {
      claimRunningRef.current = false;
    }
    if (addressRef.current !== initial.address) return;
    const progress = computeClaimAllProgress(finalRun);
    if (finalRun.status === "completed") {
      const totals = formatClaimTotals(finalRun);
      const messages = [
        t("home.claimAllSuccess", {
          amounts: totals || t("home.unitsWord"),
          count: progress.settledCount,
        }),
      ];
      if (progress.skippedCount > 0) {
        messages.push(t("home.claimAllSkipped", { count: progress.skippedCount }));
      }
      if (finalRun.nextOffset !== null) {
        messages.push(t("home.claimAllMore", { offset: finalRun.nextOffset }));
      }
      toast.success(messages.join(" "));
      await refreshClaimedStreams(finalRun);
      if (!multi) {
        clearClaimAllRun(NETWORK_LABEL, finalRun.address);
        setClaimRun(null);
      }
    } else if (finalRun.status === "paused") {
      await refreshClaimedStreams(finalRun);
      if (multi) {
        toast.error(
          t("claimAll.toast.paused", {
            next: Math.min(progress.confirmedChunks + 1, progress.totalChunks),
            total: progress.totalChunks,
          })
        );
      } else {
        const failed = finalRun.chunks.find((chunk) => chunk.status === "failed");
        const reason = t("claimAll.chunk.failure", {
          kind: claimFailureKindParam(failed?.failureKind),
        });
        toast.error(t("claimAll.toast.singleFailed", { reason }));
        clearClaimAllRun(NETWORK_LABEL, finalRun.address);
        setClaimRun(null);
      }
    }
  }

  async function prepareClaimAll(addr: string) {
    setClaimPreparing(true);
    try {
      const run = await buildClaimAllRun(addr, NETWORK_LABEL);
      if (addressRef.current !== addr) return;
      if (run.streamIds.length === 0) {
        toast.info(t("home.noClaimableStreams"));
        return;
      }
      if (!run.incompleteEstimate && estimatedClaimTotal(run) === 0n) {
        toast.info(t("home.noFundsClaimAll", { count: run.streamIds.length }));
        return;
      }
      if (run.chunks.length <= 1) {
        await runClaimAllFlow(run);
        return;
      }
      saveClaimAllRun(run);
      setClaimRun(run);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setClaimPreparing(false);
    }
  }

  async function handleClaimAll() {
    if (!address || claimPreparing || claimRunningRef.current) return;
    if (claimRun && claimRun.address === address && claimRun.status === "paused") {
      await runClaimAllFlow(claimRun);
      return;
    }
    if (claimRun && claimRun.address === address && claimRun.status === "ready") {
      return;
    }
    if (claimRun?.status === "completed") {
      clearClaimAllRun(NETWORK_LABEL, claimRun.address);
      setClaimRun(null);
    }
    await prepareClaimAll(address);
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

  const claimProgress = claimRun ? computeClaimAllProgress(claimRun) : null;
  const claimButtonLabel = claimPreparing
    ? t("claimAll.preparing")
    : claimRun?.status === "running"
      ? t("claimAll.buttonRunning", {
          current: Math.min(
            (claimProgress?.confirmedChunks ?? 0) + 1,
            claimProgress?.totalChunks ?? 1
          ),
          total: claimProgress?.totalChunks ?? 1,
        })
      : claimRun?.status === "ready"
        ? t("claimAll.buttonAwaitingConfirm")
        : claimRun?.status === "paused"
          ? t("claimAll.resumeButton")
          : t("claimAll.button");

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

      <StreamForm
        sender={address}
        onCreate={async (args) => {
          try {
            const id = await createStream(address, args, signTransaction);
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

        {claimRun ? (
          <ClaimAllProgressPanel
            run={claimRun}
            busy={claimPreparing || claimRun.status === "running"}
            walletMatches={address === claimRun.address}
            onConfirm={() => void runClaimAllFlow(claimRun)}
            onResume={() => void runClaimAllFlow(claimRun)}
            onCancel={() => {
              clearClaimAllRun(NETWORK_LABEL, claimRun.address);
              setClaimRun(null);
            }}
            onDismiss={() => {
              clearClaimAllRun(NETWORK_LABEL, claimRun.address);
              setClaimRun(null);
            }}
          />
        ) : null}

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
