"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelStream,
  describeError,
  enrollBeneficiary,
  isNativeXlm,
  NETWORK_LABEL,
  PAYOUT_ROUTER_ID,
  readAvailable,
  readBeneficiaryKey,
  readRateSegments,
  readRefundTarget,
  readSponsor,
  readStream,
  RELAY_URL,
  SPONSOR_ADDRESS,
  STREAMING_CONTRACT_ID,
  withdrawFromStream,
  withdrawMaxFromStream,
  fetchAssetMeta,
  type AssetMeta,
  type SponsorView,
  type StreamView,
} from "@/lib/stellar";
import { useStreamEvents } from "@/lib/useStreamEvents";
import { useStreamStatusAnnouncements } from "@/lib/use-stream-status-announcements";
import { useLocale } from "@/lib/i18n/provider";
import {
  INITIAL_STATE,
  startLiveAccrual,
  type LiveAccrual,
  type LiveAccrualState,
} from "@/lib/live-accrual";
import { useClaimScheduler } from "@/lib/use-claim-scheduler";
import { usePrefersReducedMotion } from "@/lib/use-prefers-reduced-motion";
import ClaimSchedulerSettings from "@/components/ClaimSchedulerSettings";
import PayoutBindingPanel from "@/components/PayoutBindingPanel";
import {
  consentPublicKeyHex,
  DEFAULT_INTENT_TTL_SECONDS,
  intentDeadline,
  loadOrCreateConsentKey,
  nextNonce,
  requestSponsoredClaim,
  signClaim,
  type ClaimIntent,
} from "@/lib/sponsor";
import { useToast } from "@/components/toast";
import { useWallet } from "@/lib/wallet-context";
import { claimReadiness, MIN_CLAIM_AMOUNT, validateWithdrawal } from "@/lib/withdrawal";
import { formatAmount } from "@/lib/format";
import DiscoveryConsentModal from "@/components/DiscoveryConsentModal";
import PaymentShareActions from "@/components/PaymentShareActions";
import FxSlippageGuardPanel from "@/components/FxSlippageGuardPanel";
import OfframpRecoveryPanel from "@/components/OfframpRecoveryPanel";
import Sep24WithdrawalPanel from "@/components/Sep24WithdrawalPanel";
import OfframpRulesSection from "@/components/OfframpRulesSection";
import TravelRulePanel from "@/components/TravelRulePanel";
import { encodePaymentLinkRef } from "@/lib/payment-link";
import { StreamDetailSkeleton } from "@/components/skeletons/StreamDetailSkeleton";

export default function StreamDetailClient() {
  const toast = useToast();
  const { t } = useLocale();
  const { address, signTransaction } = useWallet();
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";

  const [stream, setStream] = useState<StreamView | null>(null);
  const [live, setLive] = useState<LiveAccrualState>(INITIAL_STATE);
  // Wall-clock seconds as of the last accrual update; drives the dust-floor
  // ("not worth claiming yet") state without reading the clock during render.
  const [nowSeconds, setNowSeconds] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [assetMeta, setAssetMeta] = useState<AssetMeta | null>(null);
  const [amount, setAmount] = useState<string>("");
  const [isAmountDirty, setIsAmountDirty] = useState(false);
  const engineRef = useRef<LiveAccrual | null>(null);
  const [sponsor, setSponsor] = useState<SponsorView | null>(null);
  const [consentPub, setConsentPub] = useState<string>("");
  const [enrolledKey, setEnrolledKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [shareRef, setShareRef] = useState<string | null>(null);
  const [discoveryModalOpen, setDiscoveryModalOpen] = useState<boolean>(false);
  const [refundTarget, setRefundTarget] = useState<string | null>(null);

  useStreamStatusAnnouncements(stream ? [stream] : []);

  // Separate, non-fatal read: the routing only annotates the cancel card.
  useEffect(() => {
    if (!id) return;
    let active = true;
    readRefundTarget(id)
      .then((value) => {
        if (active) setRefundTarget(value);
      })
      .catch(() => {
        if (active) setRefundTarget(null);
      });
    return () => {
      active = false;
    };
  }, [id]);

  useEffect(() => {
    if (!id) return;
    const engine = startLiveAccrual({
      readStream: async () => {
        // The schedule is read alongside the stream so the per-second counter
        // mirrors a renegotiated stream too; a failed schedule read leaves it
        // out and the engine freezes the counter if the mirror disagrees.
        const [s, segments] = await Promise.all([
          readStream(id),
          readRateSegments(id).catch(() => null),
        ]);
        setStream(s);
        fetchAssetMeta(s.token).then((meta) => setAssetMeta(meta));
        return {
          deposit: BigInt(s.deposit),
          startTime: s.startTime,
          endTime: s.endTime,
          withdrawn: BigInt(s.withdrawn),
          status: s.status,
          ...(segments ? { segments } : {}),
        };
      },
      readAvailable: () => readAvailable(id),
      onUpdate: (next) => {
        setLive(next);
        setNowSeconds(Math.floor(Date.now() / 1000));
      },
    });
    engineRef.current = engine;
    return () => {
      engineRef.current = null;
      engine.stop();
    };
  }, [id]);

  // Re-read the stream through the live-accrual engine — the same path the
  // Refresh button and the post-claim updates take. The SSE feed and its
  // polling fallback call this when an event for this stream lands.
  const reload = useCallback(async () => {
    await engineRef.current?.refresh();
  }, []);

  // displayAvailable is the guarded live counter (contract-available + one
  // epsilon at most). Submission decisions and client-side guards are
  // strictly validated against `available`, the canonical simulate-at-ledger
  // read. A client-side guard can only ever prevent, never guarantee, a
  // successful on-chain claim (e.g. near end_time or right after a
  // concurrent cancel).
  const available = live.available;
  const snapshot = live.snapshot;
  const displayAvailable = live.displayAvailable;
  // Reduced motion: no per-second ticking; the figure moves only when a 15s
  // chain read lands, exactly as before the live counter (issue #39).
  const reducedMotion = usePrefersReducedMotion();
  const tickingLive = live.ticking && !reducedMotion;
  const loadError = live.error ? describeError(live.error) : "";

  // Auto-prefill the input with the accrued balance while the user has not
  // edited it; explicit edits (isAmountDirty) are never overwritten. The
  // state update runs in a microtask so the effect never sets state
  // synchronously (react-hooks/set-state-in-effect).
  useEffect(() => {
    if (!isAmountDirty && available !== null && available > 0n) {
      const value = available.toString();
      void Promise.resolve().then(() => setAmount(value));
    }
  }, [available, isAmountDirty]);

  // Live real-time stream push via SSE with polling fallback when disconnected
  const streamAddress = address || stream?.recipient || stream?.sender || null;

  const { isLive } = useStreamEvents({
    address: streamAddress,
    streamId: id,
    enabled: Boolean(id && streamAddress),
    onEvent: (event) => {
      if (event.streamId === id) {
        void reload();
      }
    },
    onFallbackPoll: reload,
    fallbackPollIntervalMs: 15_000,
  });

  useEffect(() => {
    if (live.error) toast.error(describeError(live.error));
  }, [live.error, toast]);

  // address and signTransaction come from WalletContext — no useEffect needed.

  const loadSponsorship = useCallback(async (beneficiary: string) => {
    if (!SPONSOR_ADDRESS) return;
    try {
      const [cfg, enrolled] = await Promise.all([
        readSponsor(SPONSOR_ADDRESS),
        readBeneficiaryKey(beneficiary),
      ]);
      setSponsor(cfg);
      setEnrolledKey(enrolled);
    } catch {
      // Sponsorship is an optional path; the self-paid claim still works.
      setSponsor(null);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      // The consent keypair lives in localStorage — an external system,
      // loaded once on mount like the wallet address above.
      setConsentPub(consentPublicKeyHex(loadOrCreateConsentKey()));
    })();
  }, []);

  useEffect(() => {
    if (!address) return;
    void (async () => {
      await loadSponsorship(address);
    })();
  }, [address, loadSponsorship]);

  // Fee-aware claim scheduling is scoped to the connected wallet; the hook is
  // inert until an address is available.
  const scheduler = useClaimScheduler(address);

  // One reference per stream view: the salt is random, so regenerating on
  // every live-accrual tick would change the QR payload under the user.
  const shareStreamId = stream?.id;
  const shareRecipient = stream?.recipient;
  useEffect(() => {
    if (!shareStreamId || !shareRecipient) return;
    let active = true;
    void encodePaymentLinkRef({
      streamId: shareStreamId,
      recipient: shareRecipient,
    })
      .then((ref) => {
        if (active) setShareRef(ref);
      })
      .catch(() => {
        if (active) setShareRef(null);
      });
    return () => {
      active = false;
    };
  }, [shareStreamId, shareRecipient]);

  if (loadError && !stream) {
    return (
      <main className="wrap">
        <h1>{t("streamDetail.streamHash")}{id}</h1>
        <p className="err">{loadError}</p>
        <Link href="/">{t("streamDetail.allStreams")}</Link>
      </main>
    );
  }
  if (!stream) {
    return <StreamDetailSkeleton streamId={id} />;
  }

  const streamId = stream.id;
  const streamToken = stream.token;
  const deposit = BigInt(stream.deposit);
  const withdrawn = BigInt(stream.withdrawn);
  const progress =
    deposit > 0n ? Math.min(100, Number((withdrawn * 100n) / deposit)) : 0;
  const isRecipient = address !== null && address === stream.recipient;
  const isSender = address !== null && address === stream.sender;
  const refundRouted = refundTarget !== null && refundTarget !== stream.sender;
  const consentEnrolled =
    consentPub !== "" && enrolledKey !== null && enrolledKey === consentPub;
  const sponsorFundsThisToken =
    sponsor !== null && sponsor.active && sponsor.token === stream.token;
  const sponsorBudgetLeft = sponsor !== null && BigInt(sponsor.remaining) > 0n;

  // The contract refuses mid-stream claims below MIN_CLAIM_AMOUNT (#78). The
  // detail page does not read the pause flag, so it assumes "not paused"; the
  // contract stays the authority (and lifts the floor while paused).
  const floorContext = {
    startTime: stream.startTime,
    endTime: stream.endTime,
    deposit,
    nowSeconds,
  };
  const readiness = claimReadiness(available, floorContext);

  // Validation is executed strictly against on-chain available balance, NOT cosmetic interpolator
  const validation = validateWithdrawal(amount, available, floorContext);

  async function doWithdraw(max: boolean) {
    if (!address) return;
    setSubmitting(true);
    try {
      if (max) {
        const paid = await withdrawMaxFromStream(address, streamId, signTransaction);
        const paidStr = assetMeta
          ? `${formatAmount(paid, assetMeta.decimals)} ${assetMeta.code}`
          : `${paid} units`;
        toast.success(t("home.claimed", { amount: paidStr, id: streamId }));
        setAmount("");
        setIsAmountDirty(false);
      } else {
        if (!validation.valid) {
          const availStr =
            available !== null && assetMeta
              ? `${formatAmount(available, assetMeta.decimals)} ${assetMeta.code}`
              : `${available?.toString()} units`;
          toast.error(
            validation.error || t("stream.amountExceedsAvailable", { amount: availStr })
          );
          return;
        }
        await withdrawFromStream(address, streamId, validation.amount.toString(), signTransaction);
        const withdrewStr = assetMeta
          ? `${formatAmount(validation.amount, assetMeta.decimals)} ${assetMeta.code}`
          : `${validation.amount} units`;
        toast.success(t("home.withdrew", { amount: withdrewStr, id: streamId }));
        setAmount("");
        setIsAmountDirty(false);
      }
      setAmount("");
      await engineRef.current?.refresh();
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function doEnableSponsorship() {
    if (!address || consentPub === "") return;
    setBusy(true);
    try {
      await enrollBeneficiary(address, consentPub, signTransaction);
      toast.success(t("stream.sponsorshipEnabled"));
      await loadSponsorship(address);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Sponsored claim: sign the intent locally, hand it to the sponsor's
   * relayer, and let the operator pay the transaction fee.
   */
  async function doClaimForFree() {
    if (!address || !sponsor) return;
    const claimAmount =
      amount !== "" ? BigInt(amount) : (displayAvailable ?? available ?? 0n);
    if (claimAmount <= 0n) {
      toast.error(t("stream.nothingAccrued"));
      return;
    }
    setBusy(true);
    try {
      const intent: ClaimIntent = {
        contractId: STREAMING_CONTRACT_ID,
        sponsor: SPONSOR_ADDRESS,
        beneficiary: address,
        token: streamToken,
        streamId: streamId,
        amount: claimAmount.toString(),
        nonce: nextNonce(`${SPONSOR_ADDRESS}:${address}`).toString(),
        deadline: intentDeadline(),
      };
      const beneficiarySig = await signClaim(
        loadOrCreateConsentKey(),
        intent
      );
      const res = await requestSponsoredClaim(RELAY_URL, {
        intent,
        beneficiarySig,
      });
      const claimedAmount = assetMeta
        ? `${formatAmount(claimAmount, assetMeta.decimals)} ${assetMeta.code}`
        : `${claimAmount} ${t("home.unitsWord")}`;
      toast.success(
        t("stream.sponsoredClaimed", { amount: claimedAmount, txHash: res.txHash })
      );
      setAmount("");
      await Promise.all([engineRef.current?.refresh(), loadSponsorship(address)]);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  async function doCancel() {
    if (!address) return;
    setSubmitting(true);
    try {
      await cancelStream(address, streamId, signTransaction);
      toast.success(
        t("home.cancelled", { id: streamId }),
        undefined,
        `stream-status:${streamId}:cancelled`
      );
      await engineRef.current?.refresh();
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      setSubmitting(false);
    }
  }

  const handlePrefillMax = () => {
    if (available !== null && available > 0n) {
      setAmount(available.toString());
      setIsAmountDirty(true);
    }
  };

  return (
    <main className="wrap">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <p className="kicker mono">{t("streamDetail.streamHashUpper")}{stream.id}</p>
        {isLive && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              color: "var(--status-success)",
              background: "var(--status-success-subtle)",
              padding: "2px 8px",
              borderRadius: "999px",
              border: "1px solid var(--status-success-border)",
              fontSize: "11px",
              fontWeight: 600,
            }}
          >
            <span
              style={{
                width: "6px",
                height: "6px",
                borderRadius: "50%",
                background: "var(--status-success)",
                boxShadow: "0 0 6px var(--status-success)",
              }}
            />
            {t("streamDetail.liveSse")}</span>
        )}
      </div>
      <h1>
        {stream.status === "Active" ? t("streamDetail.streaming") : `⏹ ${stream.status}`}
      </h1>

      <section className="card">
        <div className="row" style={{ alignItems: "center" }}>
          <progress value={progress} max={100} style={{ flex: 1 }} />
          <span className="mono">{progress}{t("streamDetail.percentWithdrawn")}</span>
        </div>
        <table>
          <tbody>
            <tr>
              <th>{t("streamDetail.sender")}</th>
              <td className="mono">{stream.sender}</td>
            </tr>
            <tr>
              <th>{t("streamDetail.recipient")}</th>
              <td className="mono">{stream.recipient}</td>
            </tr>
            <tr>
              <th>{t("streamDetail.token")}</th>
              <td className="mono" style={{ wordBreak: "break-all" }}>
                {isNativeXlm(stream.token)
                  ? `Native XLM — ${stream.token}`
                  : assetMeta
                  ? `${assetMeta.code} — ${stream.token}`
                  : stream.token}
              </td>
            </tr>
            <tr>
              <th>{t("streamDetail.deposit")}</th>
              <td className="mono" title={`${stream.deposit} base units`}>
                {assetMeta
                  ? `${formatAmount(deposit, assetMeta.decimals)} ${assetMeta.code}`
                  : stream.deposit}
              </td>
            </tr>
            <tr>
              <th>{t("streamDetail.withdrawn")}</th>
              <td className="mono" title={`${stream.withdrawn} base units`}>
                {assetMeta
                  ? `${formatAmount(withdrawn, assetMeta.decimals)} ${assetMeta.code}`
                  : stream.withdrawn}
              </td>
            </tr>
            <tr>
              <th>{t("streamDetail.availableNow")}</th>
              <td className="mono">
                <span
                  className="accrual-counter"
                  data-live={tickingLive ? "true" : "false"}
                  title={
                    tickingLive
                      ? t("streamDetail.tickingTitle")
                      : t("streamDetail.onChainTitle")
                  }
                >
                  {(() => {
                    const availVal =
                      tickingLive && snapshot?.status === "Active"
                        ? (displayAvailable ?? available)
                        : available;
                    if (availVal === null) return "…";
                    if (!assetMeta) return availVal.toString();
                    return `${formatAmount(availVal, assetMeta.decimals)} ${assetMeta.code}`;
                  })()}
                </span>
                {tickingLive && (
                  // The dot is decorative; the text "Live" carries the meaning.
                  // The counter itself is deliberately not an aria-live region,
                  // so screen readers are not interrupted every second.
                  <span className="live-indicator accrual-live" aria-label={t("streamDetail.liveAccrualAria")}>
                    <span className="live-dot" aria-hidden="true" />
                    {t("streamDetail.live")}</span>
                )}
                {stream.status === "Active" && (
                  <button
                    onClick={async () => {
                      setRefreshing(true);
                      try {
                        await engineRef.current?.refresh();
                      } finally {
                        setRefreshing(false);
                      }
                    }}
                    disabled={refreshing}
                    style={{
                      marginLeft: "0.75rem",
                      padding: "0.2rem 0.5rem",
                      fontSize: "0.8rem",
                    }}
                    title={t("streamDetail.refreshTitle")}
                  >
                    {refreshing ? t("streamDetail.fetching") : t("streamDetail.refresh")}
                  </button>
                )}
              </td>
            </tr>
            <tr>
              <th>{t("streamDetail.window")}</th>
              <td className="mono">
                {new Date(stream.startTime * 1000).toISOString()} →{" "}
                {new Date(stream.endTime * 1000).toISOString()}
              </td>
            </tr>
            <tr>
              <th>{t("streamDetail.cancelable")}</th>
              <td>{stream.cancelable ? t("streamDetail.yes") : t("streamDetail.no")}</td>
            </tr>
            <tr>
              <th>{t("streamDetail.status")}</th>
              <td>{stream.status}</td>
            </tr>
          </tbody>
        </table>
      </section>

      {isRecipient && stream.status === "Active" && (
        <section className="card">
          <h2>{t("streamDetail.withdrawTitle")}</h2>
          <div className="row">
            <input
              type="number"
              min="0"
              placeholder={t("streamDetail.amountPlaceholder")}
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                setIsAmountDirty(true);
              }}
              disabled={submitting}
            />
            {amount && !isNaN(Number(amount)) && BigInt(amount || "0") > 0n && assetMeta && (
              <span
                className="mono muted"
                style={{ fontSize: "0.85rem", alignSelf: "center", whiteSpace: "nowrap" }}
              >
                ≈ {formatAmount(BigInt(amount), assetMeta.decimals)} {assetMeta.code}
              </span>
            )}
            {available !== null && available > 0n && (
              <button
                type="button"
                onClick={handlePrefillMax}
                disabled={submitting}
                title={t("streamDetail.prefillTitle")}
              >
                {t("streamDetail.prefillMax")}</button>
            )}
            <button
              onClick={() => void doWithdraw(false)}
              disabled={!validation.valid || submitting}
            >
              {submitting ? t("streamDetail.withdrawing") : t("streamDetail.withdraw")}
            </button>
            <button
              onClick={() => void doWithdraw(true)}
              disabled={submitting || available === 0n}
              title={t("streamDetail.withdrawMaxTitle")}
            >
              {t("streamDetail.withdrawMax")}</button>
          </div>
          {readiness.state === "not-worth-claiming-yet" && (
            <p className="muted" role="status" data-testid="claim-dust-notice">
              {t("streamDetail.dustBefore")}{" "}
              {assetMeta
                ? `${formatAmount(MIN_CLAIM_AMOUNT, assetMeta.decimals)} ${assetMeta.code}`
                : `${MIN_CLAIM_AMOUNT.toString()} units`}{" "}
              {t("streamDetail.dustMid")}{" "}
              {new Date(readiness.readyAt * 1000).toISOString()}{t("streamDetail.dustAfter")}</p>
          )}
          {!validation.valid && validation.error && (
            <p className="err">{validation.error}</p>
          )}
        </section>
      )}

      {isRecipient && stream.status === "Active" && SPONSOR_ADDRESS !== "" && (
        <section className="card">
          <h2>{t("streamDetail.claimFree")}</h2>
          {sponsor === null && (
            <p className="muted">
              {t("streamDetail.noSponsorBefore")}{" "}
              <span className="mono">{SPONSOR_ADDRESS}</span>{t("streamDetail.ownFeeAfter")}</p>
          )}
          {sponsor !== null && !sponsorFundsThisToken && (
            <p className="muted">
              <span className="mono">{SPONSOR_ADDRESS}</span> {t("streamDetail.sponsorNoFund")}</p>
          )}
          {sponsor !== null && sponsorFundsThisToken && !sponsorBudgetLeft && (
            <p className="muted">
              {t("streamDetail.budgetUsedBefore")}{sponsor.spend} {t("streamDetail.of")}{" "}{sponsor.perPeriodLimit} {t("streamDetail.budgetResetMid")}{" "}
              {sponsor.windowSeconds}{t("streamDetail.budgetResetAfter")}</p>
          )}
          {sponsorFundsThisToken && sponsorBudgetLeft && (
            <>
              <p className="muted">
                <strong>{t("streamDetail.youPayNothing")}</strong>{" "}
                <span className="mono">{SPONSOR_ADDRESS}</span> {t("streamDetail.sponsorIs")}{" "}
                {sponsor?.remaining} {t("streamDetail.of")}{" "}{sponsor?.perPeriodLimit} {t("streamDetail.sponsorUnitsMid")}{" "}{DEFAULT_INTENT_TTL_SECONDS}{t("streamDetail.sponsorExpiryAfter")}</p>
              {!consentEnrolled && (
                <>
                  <button
                    onClick={() => void doEnableSponsorship()}
                    disabled={busy}
                  >
                    {t("streamDetail.enableSponsored")}</button>
                  <p className="muted">
                    {t("streamDetail.sponsoredSetup")}</p>
                </>
              )}
              {consentEnrolled && RELAY_URL === "" && (
                <p className="muted">
                  {t("streamDetail.noRelay")}</p>
              )}
              {consentEnrolled && RELAY_URL !== "" && (
                <button
                  onClick={() => void doClaimForFree()}
                  disabled={busy}
                  title={t("streamDetail.sponsoredWithdrawTitle")}
                >
                  {busy ? "Relaying…" : "Claim for free"}
                </button>
              )}
            </>
          )}
        </section>
      )}
      {isRecipient && stream.status === "Active" && (
        <ClaimSchedulerSettings stream={stream} scheduler={scheduler} />
      )}
      {/* Auto-off-ramp rules (#775): recipient-only, any stream status so
          paused/cancelled streams suspend their rules. Polls the canonical
          available balance + anchor health/fee; the claim leg prompts for
          a wallet signature via onClaimAmount and is never auto-signed. */}
      {isRecipient && address && (
        <OfframpRulesSection
          streamId={streamId}
          address={address}
          networkLabel={NETWORK_LABEL}
          streamStatus={stream.status}
          available={available}
          withdrawn={withdrawn}
          assetCode={assetMeta?.code}
          assetDecimals={assetMeta?.decimals}
          onClaimAmount={async (amount) => {
            await withdrawFromStream(
              address,
              streamId,
              amount.toString(),
              signTransaction
            );
            await engineRef.current?.refresh();
          }}
        />
      )}
      {PAYOUT_ROUTER_ID && isRecipient && address && stream.status === "Active" && (
        <PayoutBindingPanel
          streamId={streamId}
          recipient={address}
          signTransaction={signTransaction}
        />
      )}

      {(isSender || (isRecipient && stream.cancelable)) &&
        stream.status === "Active" && (
          <section className="card">
            <h2>{t("streamDetail.cancelStream")}</h2>
            <p className="muted">
              {t("streamDetail.cancelHelp")}</p>
            {refundRouted && (
              <p className="warn" role="note">
                {t("streamDetail.unspentBefore")}{" "}
                <span className="mono">{refundTarget}</span>{t("streamDetail.unspentAfter")}</p>
            )}
            <button onClick={() => void doCancel()} disabled={submitting}>
              {submitting ? "Cancelling…" : "Cancel stream"}
            </button>
          </section>
        )}

      {(isSender || isRecipient) && (
        <section className="card">
          <h2>{t("streamDetail.discoveryTitle")}</h2>
          <p className="muted">
            {t("streamDetail.discoveryHelp")}</p>
          <button
            type="button"
            onClick={() => setDiscoveryModalOpen(true)}
          >
            {t("streamDetail.manageDiscovery")}</button>
        </section>
      )}

      {discoveryModalOpen && address && stream && (
        <DiscoveryConsentModal
          stream={stream}
          currentUserAddress={address}
          isOpen={discoveryModalOpen}
          onClose={() => setDiscoveryModalOpen(false)}
        />
      )}

      <section className="card">
        <h2>{t("streamDetail.shareLinkTitle")}</h2>
        <p className="muted">
          {t("streamDetail.shareLinkHelp")}</p>
        {shareRef ? (
          <PaymentShareActions refValue={shareRef} showHeading={false} />
        ) : (
          <p className="muted">{t("streamDetail.generatingLink")}</p>
        )}
      </section>

      {/* Conversion / cash-out helpers wired to this stream's real data:
          FX slippage guard (801), anchor off-ramp recovery (776), and the
          off-chain travel-rule packet builder (805, disabled by default). */}
      <FxSlippageGuardPanel
        streamId={streamId}
        sendAssetCode={assetMeta?.code}
        sendAmount={
          amount !== "" && /^\d+$/.test(amount) ? BigInt(amount) : available
        }
      />
      {isRecipient && address && <Sep24WithdrawalPanel streamId={streamId} address={address} assetCode={assetMeta?.code} decimals={assetMeta?.decimals} available={available} signTransaction={signTransaction} />}
      <OfframpRecoveryPanel
        streamId={streamId}
        assetCode={assetMeta?.code}
        amount={
          available !== null && assetMeta
            ? formatAmount(available, assetMeta.decimals)
            : undefined
        }
        streamWithdrawn={withdrawn > 0n}
      />
      <TravelRulePanel
        defaultStreamId={streamId}
        defaultAssetCode={assetMeta?.code ?? ""}
        defaultAmount={
          available !== null && assetMeta
            ? formatAmount(available, assetMeta.decimals)
            : ""
        }
      />

      <p style={{ display: "flex", gap: "16px" }}>
        <Link href="/">{t("streamDetail.allStreams")}</Link>
        <Link href="/listings" style={{ color: "var(--accent2)" }}>
          {t("streamDetail.browseDirectory")}</Link>
      </p>
    </main>
  );
}
