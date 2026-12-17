"use client";

/**
 * Template preflight panel (#793): rule-by-rule policy validation, dry-run
 * accrual simulation, and an exportable JSON report. Pure/offchain and
 * labelled indicative. Fail-closed: unavailable policy renders an explicit
 * "cannot verify" state, never a pass.
 */

import { useMemo, useState } from "react";

import {
  buildPreflightReport,
  simulateTemplate,
  validateTemplatePreflight,
  type PolicyInput,
  type TemplateProposal,
} from "@/lib/template-preflight";

export interface TemplatePreflightProps {
  proposal: TemplateProposal;
  policyInput: PolicyInput;
  /** Simulation start (unix seconds); defaults to now. */
  startTime?: bigint;
  /** Absolute timestamps to simulate; defaults to quartiles of duration. */
  timestamps?: readonly bigint[];
}

export default function TemplatePreflight({
  proposal,
  policyInput,
  startTime,
  timestamps,
}: TemplatePreflightProps) {
  const [defaultStart] = useState(() => BigInt(Math.floor(Date.now() / 1000)));
  const start = startTime ?? defaultStart;
  const result = useMemo(
    () => validateTemplatePreflight(proposal, policyInput),
    [proposal, policyInput]
  );
  const points = useMemo(() => {
    const times =
      timestamps ??
      [0n, 1n, 2n, 3n, 4n].map(
        (q) => start + (proposal.durationSeconds * q) / 4n
      );
    return simulateTemplate(proposal, start, times);
  }, [proposal, start, timestamps]);

  const exportReport = () => {
    const report = buildPreflightReport(proposal, policyInput, points);
    const blob = new Blob([JSON.stringify(report, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "template-preflight-report.json";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section aria-label="Template preflight">
      <h2>Template preflight</h2>
      <p className="muted">
        Indicative dry run against current policy — the contract remains the
        authority at approval/signing time.
      </p>
      {result.verdict === "unverified" ? (
        <p role="alert" data-testid="preflight-unverified">
          Cannot verify: policy inputs are unavailable, so this template has
          NOT passed preflight. Retry when the RPC is reachable.
        </p>
      ) : (
        <p data-testid="preflight-verdict">
          Verdict: {result.verdict === "pass" ? "Pass" : "Fail"} (rate{" "}
          {String(result.rate)}/s)
        </p>
      )}
      {policyInput.status === "loaded" ? (
        <p className="muted" data-testid="preflight-policy-source">
          Policy source: {policyInput.source} (fetched {policyInput.fetchedAt})
        </p>
      ) : null}
      {points.some((point) => point.status === "unverified") ? (
        <p role="alert" data-testid="preflight-simulation-unverified">
          Simulation unverified: the accrual math overflows u128
          (MathOverflow onchain), so no payout amounts are shown for the
          affected points instead of a fabricated full-deposit accrual.
        </p>
      ) : null}
      <ul>
        {result.rules.map((rule) => (
          <li key={rule.id} data-rule={rule.id} data-status={rule.status}>
            <strong>{rule.id}</strong>: {rule.status} — {rule.message}{" "}
            <span className="muted">
              (actual {rule.actual}, bound {rule.bound}
              {rule.contractError
                ? `, mirrors ${rule.contractError.name} #${rule.contractError.code}`
                : ""}
              )
            </span>
          </li>
        ))}
      </ul>
      <table>
        <thead>
          <tr>
            <th>At</th>
            <th>Accrued</th>
            <th>Withdrawable</th>
            <th>Refundable on cancel</th>
          </tr>
        </thead>
        <tbody>
          {points.map((point) => (
            <tr key={String(point.at)} data-status={point.status}>
              <td>{String(point.at)}</td>
              {point.status === "unverified" ? (
                <td colSpan={3}>
                  Unverified — {point.error ?? "simulation unavailable"}
                </td>
              ) : (
                <>
                  <td>{String(point.accrued)}</td>
                  <td>{String(point.withdrawable)}</td>
                  <td>{String(point.refundableOnCancel)}</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" onClick={exportReport}>
        Export preflight report (JSON)
      </button>
    </section>
  );
}
