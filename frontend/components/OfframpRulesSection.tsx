"use client";

/**
 * Live wiring section for auto-off-ramp rules (#775), mounted on the
 * stream detail page for the recipient.
 *
 * Owns the persisted store (network + wallet scoped), polls observations
 * (canonical available balance + stream status from the page, anchor
 * health/fee via SEP-24 `/info`), evaluates stream-scoped rules, delivers
 * notifications as toasts, and renders honest prompts: claim first via a
 * wallet signature the user initiates (never auto-signed), then the
 * anchor's hosted KYC/bank page, then the payment signature. See
 * `lib/offramp-wiring.ts` for the adapter layer and its honesty rules.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import OfframpRulesPanel from "./OfframpRulesPanel";
import { useToast } from "./toast";
import {
  EMPTY_OFFRAMP_STORE,
  loadOfframpStore,
  previewOfframpRule,
  resumeRuleState,
  saveOfframpStore,
  type AccrualSample,
  type OfframpKeyValueStorage,
  type OfframpPreview,
  type OfframpStore,
} from "@/lib/offramp-rules";
import {
  createPromptClaimPreparer,
  LiveSepAnchorClient,
  OFFRAMP_WIRING_COPY as copy,
  preparePendingOfframp,
  resolveOfframpPending,
  runOfframpPoll,
  type OfframpPollResult,
  type OfframpPrompt,
  type OfframpWiringDeps,
} from "@/lib/offramp-wiring";

export const OFFRAMP_POLL_INTERVAL_MS = 30_000;

export interface OfframpRulesSectionProps {
  streamId: string;
  /** Connected wallet (the stream recipient); null renders disconnected. */
  address: string | null;
  networkLabel: string;
  streamStatus: string;
  /** Canonical accrued-but-unwithdrawn balance; null before first read. */
  available: bigint | null;
  withdrawn: bigint;
  assetCode?: string;
  assetDecimals?: number;
  /**
   * Claims `amount` smallest units to the user's wallet. Supplied by the
   * page; must prompt the wallet for a signature (never auto-sign).
   */
  onClaimAmount: (amount: bigint) => Promise<void>;
  pollIntervalMs?: number;
  /** Injectable seams for tests. */
  deps?: Partial<OfframpWiringDeps>;
  storage?: OfframpKeyValueStorage | null;
  nowSeconds?: () => number;
}

export default function OfframpRulesSection({
  streamId,
  address,
  networkLabel,
  streamStatus,
  available,
  withdrawn,
  assetCode,
  assetDecimals,
  onClaimAmount,
  pollIntervalMs = OFFRAMP_POLL_INTERVAL_MS,
  deps: injectedDeps,
  storage,
  nowSeconds,
}: OfframpRulesSectionProps) {
  const toast = useToast();
  const now = useCallback(
    () => (nowSeconds ? nowSeconds() : Math.floor(Date.now() / 1000)),
    [nowSeconds]
  );

  const [store, setStore] = useState<OfframpStore>(EMPTY_OFFRAMP_STORE);
  const [boundAddress, setBoundAddress] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<Record<string, OfframpPrompt>>({});
  const [messages, setMessages] = useState<string[]>([]);
  const [preview, setPreview] = useState<{
    ruleId: string;
    preview: OfframpPreview;
  } | null>(null);
  const [token, setToken] = useState("");
  const [claimingRuleId, setClaimingRuleId] = useState<string | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null);

  const storeRef = useRef(store);
  const inFlightRef = useRef(false);
  const propsRef = useRef({ streamId, address, streamStatus, available, withdrawn });
  const tokenRef = useRef("");
  const decimalsRef = useRef<number | undefined>(undefined);
  const claimedKeysRef = useRef<Set<string>>(new Set());
  const samplesRef = useRef<AccrualSample[]>([]);
  const liveClientRef = useRef<LiveSepAnchorClient | null>(null);

  // Sync refs after render, before the polling effects below run.
  useEffect(() => {
    propsRef.current = { streamId, address, streamStatus, available, withdrawn };
    tokenRef.current = token;
    decimalsRef.current = assetDecimals;
  });
  useEffect(() => {
    storeRef.current = store;
  }, [store]);

  // Reset per-wallet state when the connected address changes (React's
  // documented adjust-state-during-render pattern, as in use-claim-scheduler).
  if (boundAddress !== address) {
    setBoundAddress(address);
    const loaded = address
      ? loadOfframpStore(networkLabel, address, storage)
      : EMPTY_OFFRAMP_STORE;
    setStore(loaded);
    setPrompts({});
    setMessages([]);
    setPreview(null);
    setToken("");
    setLastCheckedAt(null);
  }

  useEffect(() => {
    claimedKeysRef.current.clear();
    samplesRef.current = [];
  }, [address]);

  const updateStore = useCallback(
    (next: OfframpStore) => {
      storeRef.current = next;
      setStore(next);
      const owner = propsRef.current.address;
      if (owner) saveOfframpStore(networkLabel, owner, next, storage);
    },
    [networkLabel, storage]
  );

  // Built lazily outside render so the client/preparer callbacks can read
  // the token/decimals/claimed-key refs at call time.
  const getDeps = useCallback((): OfframpWiringDeps => {
    if (!liveClientRef.current) {
      liveClientRef.current = new LiveSepAnchorClient({
        authToken: () => tokenRef.current || undefined,
        assetDecimals: () => decimalsRef.current,
      });
    }
    const liveClient = liveClientRef.current;
    return {
      anchorClient: injectedDeps?.anchorClient ?? liveClient,
      claimPreparer:
        injectedDeps?.claimPreparer ??
        createPromptClaimPreparer({
          claimedIdempotencyKeys: () => claimedKeysRef.current,
        }),
      observeAnchor:
        injectedDeps?.observeAnchor ??
        ((rule) => liveClient.observe(rule.target, rule.assetCode)),
    };
  }, [injectedDeps]);

  const applyResult = useCallback(
    (result: OfframpPollResult) => {
      updateStore(result.store);
      for (const notification of result.notifications) {
        toast.info(
          `${notification.title}: ${notification.body}`,
          undefined,
          notification.dedupeKey
        );
      }
      if (result.prompts.length > 0) {
        setPrompts((prev) => {
          const next = { ...prev };
          for (const prompt of result.prompts) next[prompt.ruleId] = prompt;
          return next;
        });
      }
      if (result.messages.length > 0) setMessages(result.messages);
    },
    [toast, updateStore]
  );

  const tick = useCallback(async () => {
    if (inFlightRef.current) return;
    const current = propsRef.current;
    if (current.available === null || current.address === null) return;
    const streamRules = storeRef.current.rules.filter(
      (rule) => rule.scope.kind === "stream" && rule.scope.streamId === current.streamId
    );
    if (!streamRules.some((rule) => rule.enabled)) return;
    inFlightRef.current = true;
    try {
      const at = now();
      const totalAccrued = current.available + current.withdrawn;
      samplesRef.current = [
        ...samplesRef.current.slice(-99),
        { at, available: current.available, totalAccrued, streamStatus: current.streamStatus },
      ];
      const result = await runOfframpPoll({
        store: storeRef.current,
        streamId: current.streamId,
        accountAddress: current.address,
        streamStatus: current.streamStatus,
        available: current.available,
        totalAccrued,
        now: at,
        deps: getDeps(),
      });
      applyResult(result);
      setLastCheckedAt(at);
    } finally {
      inFlightRef.current = false;
    }
  }, [applyResult, getDeps, now]);

  // Poll while mounted and visible; also tick once the balance first lands.
  const hasBalance = available !== null;
  useEffect(() => {
    if (hasBalance) void tick();
  }, [hasBalance, address, tick]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void tick();
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [pollIntervalMs, tick]);

  const continueToAnchor = useCallback(
    async (ruleId: string) => {
      const result = await preparePendingOfframp({
        store: storeRef.current,
        ruleId,
        accountAddress: propsRef.current.address,
        now: now(),
        deps: getDeps(),
      });
      applyResult(result);
    },
    [applyResult, getDeps, now]
  );

  async function handleClaim(prompt: OfframpPrompt) {
    setClaimingRuleId(prompt.ruleId);
    setMessages([]);
    try {
      // The one signature in this flow, initiated by this click and
      // approved in the user's wallet by the page's claim handler.
      await onClaimAmount(BigInt(prompt.amount));
      claimedKeysRef.current.add(prompt.idempotencyKey);
      await continueToAnchor(prompt.ruleId);
    } catch (error) {
      setMessages([
        copy.claimFailed(error instanceof Error ? error.message : String(error)),
      ]);
    } finally {
      setClaimingRuleId(null);
    }
  }

  async function handleAlreadyClaimed(prompt: OfframpPrompt) {
    claimedKeysRef.current.add(prompt.idempotencyKey);
    setMessages([]);
    await continueToAnchor(prompt.ruleId);
  }

  function handleResolve(ruleId: string, outcome: "completed" | "abandoned") {
    updateStore(
      resolveOfframpPending({ store: storeRef.current, ruleId, outcome, now: now() })
    );
    setPrompts((prev) => {
      const next = { ...prev };
      delete next[ruleId];
      return next;
    });
  }

  const streamRules = store.rules.filter(
    (rule) => rule.scope.kind === "stream" && rule.scope.streamId === streamId
  );
  const hasAccountRules = store.rules.some((rule) => rule.scope.kind === "account");

  // Pending executions persisted from an earlier session get a resume
  // prompt even before the next poll produces one.
  const visiblePrompts: OfframpPrompt[] = streamRules.flatMap((rule) => {
    const prompt = prompts[rule.id];
    if (prompt) return [prompt];
    const pending = store.states[rule.id]?.pending;
    if (!pending) return [];
    return [
      {
        ruleId: rule.id,
        idempotencyKey: pending.idempotencyKey,
        amount: pending.amount.toString(),
        stage: pending.interactiveUrl
          ? ("anchor-hosted-kyc-bank" as const)
          : ("claim-signature" as const),
        message: copy.pendingResume,
        manualSteps: [],
        interactiveUrl: pending.interactiveUrl,
        anchorTxId: pending.anchorTxId,
      },
    ];
  });

  return (
    <>
      {streamRules.length > 0 && (
        <section className="card">
          <p className="muted">
            {copy.pollingNote(Math.round(pollIntervalMs / 1000))}
          </p>
          {available === null && <p className="muted">{copy.waitingForBalance}</p>}
          {lastCheckedAt !== null && (
            <p className="muted">
              {copy.lastChecked(new Date(lastCheckedAt * 1000).toISOString())}
            </p>
          )}
          {hasAccountRules && <p className="muted">{copy.accountScopeNote}</p>}
          <div className="row">
            <label htmlFor="offramp-sep10-token">
              <span>{copy.tokenLabel}</span>
              <input
                id="offramp-sep10-token"
                type="password"
                autoComplete="off"
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
          </div>
          <p className="muted">{copy.tokenHelp}</p>
          {messages.map((message) => (
            <p key={message} className="err" role="alert">
              {message}
            </p>
          ))}
          {messages.length > 0 && (
            <button type="button" onClick={() => setMessages([])}>
              {copy.dismissButton}
            </button>
          )}
        </section>
      )}

      {visiblePrompts.map((prompt) => {
        const rule = streamRules.find((candidate) => candidate.id === prompt.ruleId);
        const claiming = claimingRuleId === prompt.ruleId;
        return (
          <section
            key={prompt.idempotencyKey}
            className="card"
            aria-labelledby={`offramp-prompt-${prompt.ruleId}`}
          >
            <h2 id={`offramp-prompt-${prompt.ruleId}`}>{copy.promptHeading}</h2>
            <p role="status">{prompt.message}</p>
            {prompt.manualSteps.length > 0 && (
              <ul>
                {prompt.manualSteps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ul>
            )}
            {prompt.stage === "ready-to-sign-payment" &&
              prompt.withdrawAnchorAccount && (
                <p className="mono">
                  {copy.paymentInstructions(
                    prompt.withdrawAnchorAccount,
                    prompt.withdrawMemo
                  )}
                </p>
              )}
            <div className="row">
              {prompt.stage === "claim-signature" && (
                <>
                  <button
                    type="button"
                    disabled={claiming}
                    onClick={() => void handleClaim(prompt)}
                  >
                    {claiming
                      ? copy.claiming
                      : copy.claimButton(prompt.amount, rule?.assetCode ?? assetCode ?? "")}
                  </button>
                  <button
                    type="button"
                    disabled={claiming}
                    onClick={() => void handleAlreadyClaimed(prompt)}
                  >
                    {copy.alreadyClaimedButton}
                  </button>
                </>
              )}
              {prompt.stage === "anchor-hosted-kyc-bank" && prompt.interactiveUrl && (
                <a
                  href={prompt.interactiveUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {copy.openAnchorButton}
                </a>
              )}
              {prompt.stage !== "claim-signature" && (
                <button
                  type="button"
                  onClick={() => handleResolve(prompt.ruleId, "completed")}
                >
                  {copy.markCompletedButton}
                </button>
              )}
              <button
                type="button"
                disabled={claiming}
                onClick={() => handleResolve(prompt.ruleId, "abandoned")}
              >
                {copy.abandonButton}
              </button>
            </div>
          </section>
        );
      })}

      <OfframpRulesPanel
        rules={streamRules}
        states={store.states}
        killSwitch={store.killSwitch}
        auditLog={store.auditLog}
        accountAddress={address}
        preview={preview?.preview ?? null}
        previewRuleId={preview?.ruleId ?? null}
        onToggleKillSwitch={(killSwitch) =>
          updateStore({ ...storeRef.current, killSwitch })
        }
        onToggleRule={(ruleId, enabled) =>
          updateStore({
            ...storeRef.current,
            rules: storeRef.current.rules.map((rule) =>
              rule.id === ruleId ? { ...rule, enabled, updatedAt: now() } : rule
            ),
          })
        }
        onResumeRule={(ruleId) => {
          const state = storeRef.current.states[ruleId];
          if (!state) return;
          updateStore({
            ...storeRef.current,
            states: { ...storeRef.current.states, [ruleId]: resumeRuleState(state) },
          });
        }}
        onRunPreview={(ruleId) => {
          const rule = storeRef.current.rules.find(
            (candidate) => candidate.id === ruleId
          );
          if (!rule) return;
          const samples: AccrualSample[] =
            samplesRef.current.length > 0
              ? samplesRef.current
              : available !== null
                ? [
                    {
                      at: now(),
                      available,
                      totalAccrued: available + withdrawn,
                      streamStatus,
                    },
                  ]
                : [];
          setPreview({
            ruleId,
            preview: previewOfframpRule(rule, samples, {
              killSwitch: storeRef.current.killSwitch,
            }),
          });
        }}
      />
    </>
  );
}
