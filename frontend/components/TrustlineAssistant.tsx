"use client";

/**
 * Guided trustline setup (issue #865). Detects a missing / unauthorized /
 * too-small trustline for a classic stream asset on the connected account,
 * explains it in plain language, and (for a missing trustline only) walks the
 * user through signing a `changeTrust` in their own wallet. The app never
 * holds keys or funds, and never retries the original stream/claim for you.
 */

import { useCallback, useEffect, useReducer, useRef } from "react";
import { useWallet } from "@/lib/wallet-context";
import { useT } from "@/lib/i18n/provider";
import { findNetworkMismatch, networkDisplayName, APP_NETWORK_LABEL } from "@/lib/network";
import {
  INITIAL_PHASE,
  checkTrustline,
  reduce,
  runTrustlineSetup,
  type AssistantDeps,
  type PollOptions,
  type Phase,
} from "@/lib/trustline-assistant";
import { defaultDeps } from "@/lib/trustline-chain";
import { formatAmount } from "@/lib/format";
import type { TrustlineStatus } from "@/lib/trustline";

export interface TrustlineAssistantProps {
  /** Stream asset: a token contract id (C…) or the native sentinel. */
  token: string;
  /** Connected account that must hold the trustline. */
  address: string;
  /** Wallet's network passphrase, for the wrong-network guard. */
  walletNetwork: string | null;
  /** Signs through the existing wallet plumbing (`useWallet().signTransaction`). */
  sign: (xdr: string) => Promise<string>;
  /** What the user was doing, e.g. "claim" or "create the stream". */
  actionLabel: string;
  /** Expected incoming amount in stroops, for the limit check. */
  expectedStroops?: bigint | null;
  deps?: AssistantDeps;
  poll?: PollOptions;
}

function Guidance({ children, role = "status" }: { children: React.ReactNode; role?: "status" | "alert" }) {
  const t = useT();
  return (
    <section className="card" role={role} aria-label={t("trustline.aria")} data-testid="trustline-assistant">
      <h3>{t("trustline.title")}</h3>
      {children}
    </section>
  );
}

export default function TrustlineAssistant({
  token,
  address,
  walletNetwork,
  sign,
  actionLabel,
  expectedStroops = null,
  deps = defaultDeps,
  poll,
}: TrustlineAssistantProps) {
  const t = useT();
  const [phase, dispatch] = useReducer(reduce, INITIAL_PHASE as Phase);
  // Refs (synced in an effect) keep the focus handler and live-updating
  // amounts from re-triggering network reads.
  const phaseRef = useRef(phase);
  const expectedRef = useRef(expectedStroops);
  useEffect(() => {
    phaseRef.current = phase;
    expectedRef.current = expectedStroops;
  }, [phase, expectedStroops]);
  const onWrongNetwork = findNetworkMismatch({ networkPassphrase: walletNetwork ?? undefined }) !== null;

  const recheck = useCallback(async () => {
    const status = await checkTrustline(deps, { token, address, expectedStroops: expectedRef.current });
    dispatch({ type: "CHECK_DONE", status, onWrongNetwork });
  }, [deps, token, address, onWrongNetwork]);

  useEffect(() => {
    void recheck();
  }, [recheck]);

  // Picks up a trustline created elsewhere while this is open.
  useEffect(() => {
    const onFocus = () => {
      const k = phaseRef.current.kind;
      if (k === "status" || k === "wrong-network" || k === "still-pending" || k === "failed" || k === "rejected") {
        void recheck();
      }
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [recheck]);

  const startSetup = (status: Extract<TrustlineStatus, { kind: "missing" }>) =>
    void runTrustlineSetup(deps, { token, address, expectedStroops: expectedRef.current, status, sign, dispatch, poll });

  const recheckButton = (label = t("trustline.recheck")) => (
    <button type="button" onClick={() => { dispatch({ type: "CHECK_START" }); void recheck(); }}>
      {label}
    </button>
  );

  switch (phase.kind) {
    case "checking":
      return null;
    case "wrong-network":
      return (
        <Guidance role="alert">
          <p>{t("trustline.wrongNetwork", { network: networkDisplayName(APP_NETWORK_LABEL) })}</p>
          {recheckButton()}
        </Guidance>
      );
    case "awaiting-signature":
      return <Guidance><p>{t("trustline.awaitingSignature")}</p></Guidance>;
    case "submitting":
    case "confirming":
      return <Guidance><p>{t("trustline.submitted")}</p></Guidance>;
    case "still-pending":
      return (
        <Guidance>
          <p>{t("trustline.stillPending")}</p>
          {recheckButton()}
        </Guidance>
      );
    case "rejected":
      return (
        <Guidance>
          <p>{t("trustline.rejected")}</p>
          {recheckButton(t("trustline.tryAgain"))}
        </Guidance>
      );
    case "failed":
      return (
        <Guidance role="alert">
          <p>{t("trustline.failed", { message: phase.message })}</p>
          {recheckButton(t("trustline.tryAgain"))}
        </Guidance>
      );
    case "confirmed":
      return phase.status.kind === "unauthorized" ? (
        <Guidance role="alert">
          <p>{t("trustline.unauthorizedAfter", { code: phase.status.code })}</p>
          {recheckButton()}
        </Guidance>
      ) : (
        <Guidance>
          <p data-testid="trustline-ready">
            {t("trustline.ready", { action: actionLabel })}
          </p>
        </Guidance>
      );
    case "status":
      break;
  }

  const s = phase.status;
  switch (s.kind) {
    case "account-unfunded":
      return (
        <Guidance role="alert">
          <p>{t("trustline.unfunded", { code: s.code })}</p>
          {recheckButton()}
        </Guidance>
      );
    case "missing":
      return (
        <Guidance>
          <p>
            {t("trustline.missing", { code: s.code, action: actionLabel })} {t("trustline.why")}
          </p>
          {s.issuerAuthRequired && (
            <p>{t("trustline.issuerAuth", { code: s.code })}</p>
          )}
          <p data-testid="trustline-unlimited">
            <strong>{t("trustline.unlimitedHead")}</strong> {t("trustline.unlimitedBody", { code: s.code })}
          </p>
          {!s.canAffordReserve && (
            <p role="alert">{t("trustline.noReserve")}</p>
          )}
          <button type="button" disabled={!s.canAffordReserve} onClick={() => startSetup(s)}>
            {t("trustline.create")}
          </button>{" "}
          {recheckButton()}
        </Guidance>
      );
    case "unauthorized":
      return (
        <Guidance role="alert">
          <p>{t("trustline.unauthorized", { code: s.code })}</p>
          {recheckButton()}
        </Guidance>
      );
    case "limit-too-low":
      return (
        <Guidance role="alert">
          <p>
            {t("trustline.limitLow", {
              code: s.code,
              headroom: formatAmount(s.headroom < 0n ? 0n : s.headroom, 7),
              needed: formatAmount(s.needed, 7),
            })}
          </p>
          {recheckButton()}
        </Guidance>
      );
    default:
      return null;
  }
}

/** Reads the connected wallet from context; renders nothing when disconnected. */
export function ConnectedTrustlineAssistant(
  props: Omit<TrustlineAssistantProps, "address" | "walletNetwork" | "sign">
) {
  const { address, network, signTransaction } = useWallet();
  if (!address) return null;
  return (
    <TrustlineAssistant {...props} address={address} walletNetwork={network} sign={signTransaction} />
  );
}
