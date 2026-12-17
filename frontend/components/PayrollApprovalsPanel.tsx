"use client";

import { useMemo, useState } from "react";
import { formatAmount } from "@/lib/format";
import {
  buildAttestationPayload,
  canExecute,
  canonicalJsonStringify,
  diffPayrollRuns,
  evaluateRun,
  serializeRunReport,
  type ApprovalDecision,
  type PayrollApproval,
  type PayrollApprovalPolicy,
  type PayrollAuditEntry,
  type PayrollRun,
  type RecordDecisionInput,
} from "@/lib/payroll-approvals";

/**
 * Maker-checker approval panel for payroll runs (issue #780).
 *
 * Presentational: the parent owns run/policy/audit state and persistence.
 * The panel renders the approver inbox (runs awaiting the connected
 * address first), each run's blocked/ready state, the diff against the
 * previous revision, and the append-only audit trail. Decisions are
 * attested by the checker's wallet: pass `signAttestation` wired to
 * Freighter `signMessage` (see `lib/discovery/client.ts` for the pattern)
 * and the panel signs the canonical decision payload before handing the
 * decision to `onDecision`, which should persist it via `recordDecision`
 * from `lib/payroll-approvals` and return its error message, if any.
 *
 * Approvals gate this execution path only — they are not on-chain
 * enforcement. The panel says so, because a checker who believes
 * otherwise is a false sense of security. See docs/PAYROLL_APPROVALS.md.
 */

export interface PayrollRunView {
  run: PayrollRun;
  approvals: PayrollApproval[];
  auditLog: PayrollAuditEntry[];
  /** Previous revision, when the run was edited, for the diff view. */
  previousRun?: PayrollRun;
  /** Set once released; the run is consumed and cannot release again. */
  executedAt?: number;
}

export interface PayrollApprovalsPanelProps {
  policy: PayrollApprovalPolicy;
  runs: PayrollRunView[];
  /** Connected wallet address, or null when disconnected. */
  currentAddress: string | null;
  /** Unix seconds; the parent refreshes this so expiry stays honest. */
  now: number;
  /** Network passphrase bound into every signed attestation payload. */
  network: string;
  /** Asset decimals for amount display. Defaults to 7 (XLM stroops). */
  decimals?: number;
  signAttestation?: (
    canonicalPayload: string,
    approver: string,
  ) => Promise<string>;
  onDecision: (
    runId: string,
    input: RecordDecisionInput,
  ) => Promise<string | null> | string | null;
  onExportReport?: (runId: string, reportJson: string) => void;
}

function shortAddress(address: string): string {
  return address.length > 12
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address;
}

export default function PayrollApprovalsPanel({
  policy,
  runs,
  currentAddress,
  now,
  network,
  decimals = 7,
  signAttestation,
  onDecision,
  onExportReport,
}: PayrollApprovalsPanelProps) {
  const [comments, setComments] = useState<Record<string, string>>({});
  const [busyRunId, setBusyRunId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const evaluated = useMemo(
    () =>
      runs.map((view) => ({
        view,
        evaluation: evaluateRun(policy, view.run, view.approvals, now, network),
        gate: canExecute(policy, view.run, view.approvals, now, network),
      })),
    [policy, runs, now, network],
  );

  const awaitingMe = evaluated.filter(
    ({ view, evaluation }) =>
      view.executedAt === undefined &&
      currentAddress !== null &&
      evaluation.status === "pending" &&
      evaluation.eligibleApprovers.includes(currentAddress),
  );
  const rest = evaluated.filter((entry) => !awaitingMe.includes(entry));

  async function decide(view: PayrollRunView, decision: ApprovalDecision) {
    if (!currentAddress) return;
    const run = view.run;
    const comment = comments[run.id]?.trim() || undefined;
    setBusyRunId(run.id);
    setErrors((prev) => ({ ...prev, [run.id]: "" }));
    try {
      const seat = policy.approvers.includes(currentAddress)
        ? undefined
        : policy.delegations?.find(
            (d) => d.to === currentAddress && d.expiresAt > now,
          )?.from;
      let attestation: string | undefined;
      if (signAttestation) {
        const payload = buildAttestationPayload({
          run,
          approver: currentAddress,
          decision,
          comment,
          decidedAt: now,
          onBehalfOf: seat,
          network,
        });
        attestation = await signAttestation(
          canonicalJsonStringify(payload),
          currentAddress,
        );
      }
      const error = await onDecision(run.id, {
        approver: currentAddress,
        decision,
        comment,
        attestation,
        decidedAt: now,
        network,
      });
      if (error) {
        setErrors((prev) => ({ ...prev, [run.id]: error }));
      } else {
        setComments((prev) => ({ ...prev, [run.id]: "" }));
      }
    } catch (cause) {
      setErrors((prev) => ({
        ...prev,
        [run.id]: cause instanceof Error ? cause.message : String(cause),
      }));
    } finally {
      setBusyRunId(null);
    }
  }

  function exportReport(view: PayrollRunView) {
    const reportJson = serializeRunReport(
      policy,
      view.run,
      view.approvals,
      view.auditLog,
      now,
      network,
    );
    if (onExportReport) {
      onExportReport(view.run.id, reportJson);
      return;
    }
    const blob = new Blob([reportJson], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `payroll-run-${view.run.id}-report.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function renderRun(entry: (typeof evaluated)[number]) {
    const { view, evaluation, gate } = entry;
    const { run } = view;
    const mine =
      view.executedAt === undefined &&
      currentAddress !== null &&
      evaluation.status === "pending" &&
      evaluation.eligibleApprovers.includes(currentAddress);
    const diff = view.previousRun
      ? diffPayrollRuns(view.previousRun, run)
      : null;

    return (
      <section
        key={run.id}
        aria-label={`Payroll run ${run.id}`}
        style={{
          border: "1px solid var(--line)",
          borderRadius: 12,
          padding: 16,
          marginBottom: 16,
          background: "var(--panel)",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <h3 style={{ margin: 0 }}>
            {run.id} <span className="muted">rev {run.revision}</span>
          </h3>
          <span>
            {formatAmount(evaluation.totalAmount, decimals)}{" "}
            {run.asset === "native" ? "XLM" : shortAddress(run.asset)} ·{" "}
            {run.lineItems.length} line item
            {run.lineItems.length === 1 ? "" : "s"}
          </span>
        </div>
        <p className="muted" style={{ margin: "4px 0" }}>
          Prepared by {shortAddress(run.maker)} · run hash{" "}
          {evaluation.runHash.slice(0, 12)}…
        </p>
        <p aria-live="polite" style={{ margin: "8px 0" }}>
          {view.executedAt !== undefined ? (
            <>
              <strong>executed</strong> — this run instance is consumed
              and cannot be released again; an identical future payroll
              needs a fresh approval request.
            </>
          ) : (
            <>
              <strong>{evaluation.status.replace("_", " ")}</strong> —{" "}
              {gate.message}
            </>
          )}
        </p>

        {evaluation.countedApprovals.length > 0 && (
          <p style={{ margin: "4px 0" }}>
            Approved by{" "}
            {evaluation.countedApprovals
              .map(
                (approval) =>
                  `${shortAddress(approval.approver)}${
                    approval.onBehalfOf
                      ? ` (for ${shortAddress(approval.onBehalfOf)})`
                      : ""
                  }`,
              )
              .join(", ")}
          </p>
        )}
        {evaluation.invalidApprovals.length > 0 && (
          <p className="muted" style={{ margin: "4px 0" }}>
            {evaluation.invalidApprovals.length} earlier decision
            {evaluation.invalidApprovals.length === 1 ? "" : "s"} no longer
            count (
            {evaluation.invalidApprovals
              .map((entry) => entry.reason.replace(/_/g, " "))
              .join(", ")}
            ) — kept in the audit log below.
          </p>
        )}

        {diff && (
          <div style={{ margin: "8px 0" }}>
            <h4 style={{ margin: "0 0 4px" }}>Changes since last revision</h4>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              {diff.changed.map((change) => (
                <li key={change.recipient}>
                  {shortAddress(change.recipient)}:{" "}
                  {formatAmount(change.amountBefore, decimals)} →{" "}
                  {formatAmount(change.amountAfter, decimals)}
                </li>
              ))}
              {diff.added.map((item, index) => (
                <li key={`added-${index}`}>
                  Added {shortAddress(item.recipient)}:{" "}
                  {formatAmount(item.amount, decimals)}
                </li>
              ))}
              {diff.removed.map((item, index) => (
                <li key={`removed-${index}`}>
                  Removed {shortAddress(item.recipient)}:{" "}
                  {formatAmount(item.amount, decimals)}
                </li>
              ))}
              {diff.changed.length === 0 &&
                diff.added.length === 0 &&
                diff.removed.length === 0 && <li>No line-item changes.</li>}
            </ul>
          </div>
        )}

        {mine && (
          <div style={{ marginTop: 12 }}>
            <label
              htmlFor={`payroll-comment-${run.id}`}
              style={{ display: "block", marginBottom: 4 }}
            >
              Comment (required to reject)
            </label>
            <textarea
              id={`payroll-comment-${run.id}`}
              value={comments[run.id] ?? ""}
              onChange={(event) =>
                setComments((prev) => ({ ...prev, [run.id]: event.target.value }))
              }
              rows={2}
              style={{ width: "100%", boxSizing: "border-box" }}
            />
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button
                type="button"
                disabled={busyRunId === run.id}
                onClick={() => void decide(view, "approve")}
                style={{
                  padding: "8px 16px",
                  borderRadius: 8,
                  border: "1px solid var(--accent)",
                  background: "var(--accent)",
                  color: "var(--foreground-on-accent)",
                  fontWeight: 600,
                }}
              >
                Approve
              </button>
              <button
                type="button"
                disabled={busyRunId === run.id}
                onClick={() => void decide(view, "reject")}
                style={{
                  padding: "8px 16px",
                  borderRadius: 8,
                  border: "1px solid var(--line)",
                  background: "transparent",
                  color: "var(--foreground-danger-emphasis)",
                  fontWeight: 600,
                }}
              >
                Reject
              </button>
            </div>
          </div>
        )}
        {errors[run.id] && (
          <p role="alert" style={{ color: "var(--foreground-danger-emphasis)" }}>
            {errors[run.id]}
          </p>
        )}

        {view.auditLog.length > 0 && (
          <details style={{ marginTop: 12 }}>
            <summary>Audit log ({view.auditLog.length})</summary>
            <ol style={{ margin: "8px 0", paddingLeft: 20 }}>
              {view.auditLog.map((entry) => (
                <li key={entry.seq}>
                  {new Date(entry.at * 1000).toISOString()} ·{" "}
                  {shortAddress(entry.actor)} ·{" "}
                  {entry.action.replace(/_/g, " ")}
                  {entry.comment ? ` — ${entry.comment}` : ""}
                  {entry.detail ? ` (${entry.detail})` : ""}
                </li>
              ))}
            </ol>
          </details>
        )}
        <button
          type="button"
          onClick={() => exportReport(view)}
          style={{
            marginTop: 8,
            padding: "6px 12px",
            borderRadius: 8,
            border: "1px solid var(--line)",
            background: "transparent",
            color: "var(--accent)",
          }}
        >
          Export run report (JSON)
        </button>
      </section>
    );
  }

  return (
    <div>
      <h2>Payroll approvals</h2>
      <p className="muted">
        Maker-checker separation of duties: runs above the threshold need{" "}
        {policy.requiredApprovals} checker approval
        {policy.requiredApprovals === 1 ? "" : "s"} before they can be
        released here. Approvals gate this execution path only — they are
        not on-chain enforcement.
      </p>
      {currentAddress === null && (
        <p>Connect a wallet to see runs awaiting your decision.</p>
      )}
      {awaitingMe.length > 0 && (
        <>
          <h3>Awaiting your decision ({awaitingMe.length})</h3>
          {awaitingMe.map(renderRun)}
        </>
      )}
      {rest.length > 0 && (
        <>
          <h3>{awaitingMe.length > 0 ? "Other runs" : "Runs"}</h3>
          {rest.map(renderRun)}
        </>
      )}
      {runs.length === 0 && <p className="muted">No payroll runs yet.</p>}
    </div>
  );
}
