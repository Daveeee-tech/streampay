"use client";

/**
 * Interactive template preflight (#793), mounted on the simulator page:
 * proposal inputs plus the live, fail-closed policy read
 * (`readTemplatePolicyAction`). Until the read for the *current* token
 * resolves — and whenever it fails — the panel passes an `unavailable`
 * policy input, so the verdict is "cannot verify", never a stale pass
 * against another token's policy.
 */

import { useEffect, useId, useMemo, useState } from "react";

import { readTemplatePolicyAction } from "@/app/actions";
import TemplatePreflight from "@/components/TemplatePreflight";
import { isContractAddress } from "@/lib/multisig";
import { NATIVE_XLM, tokenContractId } from "@/lib/stellar";
import type {
  PolicyInput,
  TemplateProposal,
} from "@/lib/template-preflight";

/** Parse a non-negative integer field; `null` when it is not one. */
function parseAmount(value: string): bigint | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return BigInt(trimmed);
}

export default function TemplatePreflightPanel() {
  const uid = useId();
  const [token, setToken] = useState(() => tokenContractId(NATIVE_XLM));
  const [durationSeconds, setDurationSeconds] = useState("3600");
  const [minDeposit, setMinDeposit] = useState("360000");
  const [maxDeposit, setMaxDeposit] = useState("720000");
  const [instantiationDeposit, setInstantiationDeposit] = useState("");
  const [cancelable, setCancelable] = useState(true);
  const [useOracle, setUseOracle] = useState(false);
  // Bumping this re-runs the live policy read for the current token.
  const [refreshCount, setRefreshCount] = useState(0);
  const [loaded, setLoaded] = useState<{
    token: string;
    refreshCount: number;
    input: PolicyInput;
  } | null>(null);

  const trimmedToken = token.trim();
  const tokenValid = isContractAddress(trimmedToken);

  useEffect(() => {
    if (!tokenValid) return;
    let active = true;
    // Small debounce so typing a token address does not fire a read per
    // keystroke; the read itself is the live onchain policy lookup.
    const timer = setTimeout(() => {
      readTemplatePolicyAction(trimmedToken)
        .then((input) => {
          if (active) setLoaded({ token: trimmedToken, refreshCount, input });
        })
        .catch((error: unknown) => {
          if (active) {
            setLoaded({
              token: trimmedToken,
              refreshCount,
              input: {
                status: "unavailable",
                reason:
                  error instanceof Error ? error.message : String(error),
              },
            });
          }
        });
    }, 300);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [trimmedToken, tokenValid, refreshCount]);

  const policyInput: PolicyInput = !tokenValid
    ? {
        status: "unavailable",
        reason: "enter a valid token contract address (C…)",
      }
    : loaded?.token === trimmedToken &&
        loaded.refreshCount === refreshCount
      ? loaded.input
      : {
          status: "unavailable",
          reason: "reading live policy for this token…",
        };

  const proposal = useMemo<TemplateProposal | null>(() => {
    const duration = parseAmount(durationSeconds);
    const min = parseAmount(minDeposit);
    const max = parseAmount(maxDeposit);
    const instantiation =
      instantiationDeposit.trim() === ""
        ? undefined
        : parseAmount(instantiationDeposit);
    if (
      duration === null ||
      min === null ||
      max === null ||
      instantiation === null
    ) {
      return null;
    }
    return {
      token: trimmedToken,
      durationSeconds: duration,
      cancelable,
      useOracle,
      minDeposit: min,
      maxDeposit: max,
      ...(instantiation === undefined
        ? {}
        : { instantiationDeposit: instantiation }),
    };
  }, [
    trimmedToken,
    durationSeconds,
    minDeposit,
    maxDeposit,
    instantiationDeposit,
    cancelable,
    useOracle,
  ]);

  const field = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    hint?: string
  ) => {
    const id = `${uid}-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
    return (
      <div>
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          type="text"
          inputMode="numeric"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        {hint ? <p className="muted">{hint}</p> : null}
      </div>
    );
  };

  return (
    <section className="card" aria-label="Template preflight simulator">
      <h2>Template preflight</h2>
      <p className="muted">
        Validate a proposed stream template against the live onchain policy
        (token-specific policy, or the global default) and dry-run its
        accrual before governance approval or signing. Amounts are in the
        token&apos;s smallest unit.
      </p>
      <div className="row">
        <div>
          <label htmlFor={`${uid}-token`}>Token contract address</label>
          <input
            id={`${uid}-token`}
            type="text"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
          {!tokenValid ? (
            <p role="alert">Enter a valid token contract address (C…).</p>
          ) : null}
        </div>
        {field("Duration (seconds)", durationSeconds, setDurationSeconds)}
      </div>
      <div className="row">
        {field("Minimum deposit", minDeposit, setMinDeposit)}
        {field("Maximum deposit", maxDeposit, setMaxDeposit)}
        {field(
          "Instantiation deposit (optional)",
          instantiationDeposit,
          setInstantiationDeposit,
          "Leave blank to preflight the template alone."
        )}
      </div>
      <div className="row">
        <label>
          <input
            type="checkbox"
            checked={cancelable}
            onChange={(event) => setCancelable(event.target.checked)}
          />{" "}
          Cancelable
        </label>
        <label>
          <input
            type="checkbox"
            checked={useOracle}
            onChange={(event) => setUseOracle(event.target.checked)}
          />{" "}
          Use oracle clock
        </label>
        <button
          type="button"
          onClick={() => setRefreshCount((count) => count + 1)}
        >
          Re-read live policy
        </button>
      </div>
      {proposal === null ? (
        <p role="alert" data-testid="preflight-input-error">
          Duration and deposits must be non-negative integers (smallest
          unit); preflight cannot run until they are.
        </p>
      ) : (
        <TemplatePreflight proposal={proposal} policyInput={policyInput} />
      )}
    </section>
  );
}
