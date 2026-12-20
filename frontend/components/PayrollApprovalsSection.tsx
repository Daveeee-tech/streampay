"use client";

import { useEffect, useId, useState } from "react";
import type { BatchStreamEntry } from "@/lib/batch";
import {
  APP_NETWORK_LABEL,
  PUBLIC_PASSPHRASE,
  TESTNET_PASSPHRASE,
} from "@/lib/network";
import {
  approvalNotificationIntents,
  validatePolicy,
  type PayrollApprovalPolicy,
  type RecordDecisionInput,
} from "@/lib/payroll-approvals";
import {
  applyPayrollDecision,
  batchToPayrollRun,
  loadPayrollApprovalState,
  payrollReleaseGate,
  policyForMaker,
  requestPayrollApproval,
  savePayrollApprovalState,
  setPolicyForMaker,
  type PayrollApprovalState,
} from "@/lib/payroll-approval-store";
import PayrollApprovalsPanel from "@/components/PayrollApprovalsPanel";
import { classifySenderMultisig, encodePayrollMultisigProposals } from "@/lib/payroll-multisig";

/**
 * Real-app wiring for maker-checker payroll approvals (issue #780),
 * mounted inside the payroll batch form.
 *
 * Owns the persisted policy/run/audit state (localStorage, see
 * `lib/payroll-approval-store`), the policy setup form, the
 * request-approval action for the batch currently in the form, and the
 * approver panel with Freighter SEP-53 signing. The batch form's
 * release action consults `payrollReleaseGate` against the same
 * persisted state, so a run above threshold cannot be released from
 * this page until quorum is reached.
 *
 * Notification intents are computed and shown in-app; external delivery
 * via `lib/notifications/` is future work (that dispatcher is
 * server-side and stream-event-shaped — see `approvalNotificationIntents`).
 */

const NETWORK_PASSPHRASE =
  APP_NETWORK_LABEL === "public" ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE;

async function signWithFreighter(
  canonicalPayload: string,
  approver: string,
): Promise<string> {
  const { signMessage } = await import("@stellar/freighter-api");
  const res = await signMessage(canonicalPayload, {
    address: approver,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  if (res.error || !res.signedMessage) {
    throw new Error(
      typeof res.error === "string" && res.error
        ? res.error
        : "Freighter did not return a signature.",
    );
  }
  return typeof res.signedMessage === "string"
    ? res.signedMessage
    : Buffer.from(res.signedMessage).toString("base64");
}

export default function PayrollApprovalsSection({
  makerAddress,
  token,
  entries,
  cancelable,
}: {
  /** Connected wallet address (maker, or a checker deciding). */
  makerAddress: string;
  token: string;
  /** Parsed batch rows from the form, or null while invalid/incomplete. */
  entries: BatchStreamEntry[] | null;
  /** Form's cancelable flag; part of the approved batch content. */
  cancelable: boolean;
}) {
  const [state, setState] = useState<PayrollApprovalState>({
    policies: {},
    runs: [],
  });
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [message, setMessage] = useState("");
  const [approversText, setApproversText] = useState("");
  const [requiredText, setRequiredText] = useState("1");
  const [thresholdText, setThresholdText] = useState("0");
  const [ttlDaysText, setTtlDaysText] = useState("7");
  const baseId = useId();

  useEffect(() => {
    // Deferred like GovernanceConsole's audit load: localStorage is an
    // external system, read after mount rather than during render.
    const timer = window.setTimeout(() => {
      const loaded = loadPayrollApprovalState();
      setState(loaded);
      // Pre-fill from this maker's policy, or from a legacy unscoped
      // policy (which gates nobody until re-saved under this maker).
      const existing = policyForMaker(loaded, makerAddress) ?? loaded.unscopedPolicy;
      if (existing) {
        setApproversText(existing.approvers.join("\n"));
        setRequiredText(String(existing.requiredApprovals));
        setThresholdText(existing.thresholdAmount.toString());
        setTtlDaysText(
          String(
            Math.max(1, Math.round(existing.approvalTtlSeconds / 86400)),
          ),
        );
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [makerAddress]);

  function persist(next: PayrollApprovalState) {
    setState(next);
    savePayrollApprovalState(next);
    setNow(Math.floor(Date.now() / 1000));
  }

  function savePolicy() {
    const approvers = approversText
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    let thresholdAmount: bigint;
    try {
      thresholdAmount = BigInt(thresholdText.trim() || "0");
    } catch {
      setMessage("Threshold must be a whole number of smallest token units.");
      return;
    }
    const policy: PayrollApprovalPolicy = {
      approvers,
      requiredApprovals: Number(requiredText),
      thresholdAmount,
      approvalTtlSeconds: Number(ttlDaysText) * 86400,
    };
    const problems = validatePolicy(policy, makerAddress);
    if (problems.length > 0) {
      setMessage(problems.join(" "));
      return;
    }
    persist(setPolicyForMaker(state, makerAddress, policy));
    setMessage(
      "Approval policy saved for this maker. Batches above the threshold now need checker quorum before release.",
    );
  }

  const makerPolicy = policyForMaker(state, makerAddress);

  function requestApproval() {
    if (!makerPolicy) {
      setMessage("Save an approval policy for this maker first.");
      return;
    }
    if (!entries || !token.trim()) {
      setMessage("Enter a token contract and valid CSV rows first.");
      return;
    }
    const at = Math.floor(Date.now() / 1000);
    const run = batchToPayrollRun({
      maker: makerAddress,
      token: token.trim(),
      entries,
      cancelable,
      now: at,
    });
    const result = requestPayrollApproval(state, run, at);
    persist(result.state);
    const intents = approvalNotificationIntents({
      kind: "approval_requested",
      policy: makerPolicy,
      run: result.run,
      actor: makerAddress,
      now: at,
    });
    setMessage(
      result.created
        ? `Approval requested for run ${result.run.id}. Awaiting ${intents.length} checker(s) — they connect their wallet here to decide. (External notifications are future work; intents are shown in-app only.)`
        : `Run ${result.run.id} already has an approval request; see its status below.`,
    );
  }

  function onDecision(runId: string, input: RecordDecisionInput) {
    const at = Math.floor(Date.now() / 1000);
    const result = applyPayrollDecision(state, runId, input, at);
    if (result.error) return result.error;
    persist(result.state);
    return null;
  }

  const gate =
    entries && token.trim()
      ? payrollReleaseGate(state, {
          maker: makerAddress,
          token: token.trim(),
          entries,
          cancelable,
          network: NETWORK_PASSPHRASE,
          now,
        })
      : null;

  return (
    <section
      aria-label="Payroll maker-checker approvals"
      style={{
        border: "1px solid var(--line)",
        borderRadius: 12,
        padding: 16,
        marginTop: 16,
        marginBottom: 16,
      }}
    >
      <h3 style={{ marginTop: 0 }}>Maker-checker approval</h3>
      <p className="muted">
        Separation of duties for payroll release: batches above the
        threshold stay blocked until the required checker approvals are
        recorded. Policies are scoped per maker address; policy,
        approvals and the audit log are saved in this browser.
      </p>

      <label htmlFor={`${baseId}-approvers`}>
        Approver addresses (one per line, G…)
      </label>
      <textarea
        id={`${baseId}-approvers`}
        rows={3}
        value={approversText}
        onChange={(event) => setApproversText(event.target.value)}
        style={{ width: "100%", boxSizing: "border-box" }}
        autoComplete="off"
      />
      <div className="row">
        <div>
          <label htmlFor={`${baseId}-required`}>Approvals required</label>
          <input
            id={`${baseId}-required`}
            type="number"
            min={1}
            value={requiredText}
            onChange={(event) => setRequiredText(event.target.value)}
          />
        </div>
        <div>
          <label htmlFor={`${baseId}-threshold`}>
            Threshold (smallest units)
          </label>
          <input
            id={`${baseId}-threshold`}
            type="text"
            inputMode="numeric"
            value={thresholdText}
            onChange={(event) => setThresholdText(event.target.value)}
            autoComplete="off"
          />
        </div>
        <div>
          <label htmlFor={`${baseId}-ttl`}>Approval validity (days)</label>
          <input
            id={`${baseId}-ttl`}
            type="number"
            min={1}
            value={ttlDaysText}
            onChange={(event) => setTtlDaysText(event.target.value)}
          />
        </div>
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
        <button type="button" onClick={savePolicy}>
          Save approval policy
        </button>
        <button type="button" onClick={requestApproval}>
          Request approval for this batch
        </button>
      </div>

      {entries && token.trim() && (()=>{try{const run=batchToPayrollRun({maker:makerAddress,token,entries,cancelable,now});const plan=encodePayrollMultisigProposals(run,token);const cls=classifySenderMultisig(makerAddress);return <p aria-live="polite"><strong>Multisig payroll:</strong> {cls.kind} · {plan.chunks.length} proposal chunk(s), hash {plan.runHash}. Execution stays blocked until a configured multisig adapter is connected; no fake release is sent.</p>}catch{return null}})()}
      {gate && (
        <p aria-live="polite" style={{ marginTop: 12 }}>
          <strong>{gate.allowed ? "Release unlocked." : "Release blocked."}</strong>{" "}
          {gate.message}
        </p>
      )}
      {message && (
        <p role="status" style={{ marginTop: 8 }}>
          {message}
        </p>
      )}

      {Object.entries(state.policies)
        .filter(
          ([maker]) =>
            maker === makerAddress ||
            state.runs.some((view) => view.run.maker === maker),
        )
        .map(([maker, policy]) => (
          <PayrollApprovalsPanel
            key={maker}
            policy={policy}
            runs={state.runs.filter((view) => view.run.maker === maker)}
            currentAddress={makerAddress}
            now={now}
            network={NETWORK_PASSPHRASE}
            signAttestation={signWithFreighter}
            onDecision={onDecision}
          />
        ))}
    </section>
  );
}
