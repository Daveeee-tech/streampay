"use client";

import { useState, type FormEvent } from "react";
import {
  actionSummary,
  canReviewMutation,
  formatCountdown,
  proposalView,
  shortAddress,
  validatePolicy,
  validateSignerSet,
  validateVetoWindow,
  type AuditEntry,
  type GovernanceMutation,
  type GovernanceSnapshot,
  type StreamPolicy,
} from "@/lib/governance";
import { validateGovernanceAddress } from "@/lib/governance-client";
import { useT } from "@/lib/i18n/provider";

interface PanelProps {
  snapshot: GovernanceSnapshot;
  address: string | null;
  now: bigint;
  busy: boolean;
  onReview(mutation: GovernanceMutation): void;
}

const EMPTY_POLICY: StreamPolicy = {
  minRate: "0",
  maxRate: "0",
  minDuration: "0",
  maxDuration: "0",
  minDeposit: "0",
};

function ReadOnlyNotice({ snapshot, address }: { snapshot: GovernanceSnapshot; address: string | null }) {
  const t = useT();
  if (!address) return <p className="muted">{t("governance.connectWallet")}</p>;
  const signer = snapshot.signers.includes(address);
  const policyAdmin = snapshot.policyAdmin === address;
  if (signer || policyAdmin || snapshot.pendingGovernor === address || snapshot.pendingPolicyAdmin === address) return null;
  return <p className="warn" role="status">{t("governance.readOnlyNotice")}</p>;
}

export function GovernanceQueuePanel({ snapshot, address, now, busy, onReview }: PanelProps) {
  const t = useT();
  const proposals = [...snapshot.proposals].reverse();
  return (
    <section className="card governance-panel" aria-labelledby="governance-queue-title">
      <div className="governance-panel__heading">
        <div><h2 id="governance-queue-title">{t("governance.queueTitle")}</h2><p className="muted">{snapshot.proposalCount.toString()} {t("governance.queueSummary")}{" "}{formatCountdown(snapshot.vetoWindow)}</p></div>
        <ReadOnlyNotice snapshot={snapshot} address={address} />
      </div>
      {proposals.length === 0 ? <p className="muted">{t("governance.queueEmpty")}</p> : (
        <div className="table-responsive">
          <table>
            <thead><tr><th scope="col">{t("governance.proposal")}</th><th scope="col">{t("governance.effect")}</th><th scope="col">{t("governance.status")}</th><th scope="col">{t("governance.signatures")}</th><th scope="col">{t("governance.actions")}</th></tr></thead>
            <tbody>
              {proposals.map((proposal) => {
                const view = proposalView(proposal, snapshot.signers, now);
                const canSign = canReviewMutation({ kind: "sign", proposalId: proposal.id }, snapshot, address)
                  && !proposal.executed && !proposal.vetoed && !proposal.signers.includes(address ?? "");
                const canVeto = canReviewMutation({ kind: "veto", proposalId: proposal.id }, snapshot, address)
                  && view.status === "awaiting_timelock";
                const canExecute = canReviewMutation({ kind: "execute", proposalId: proposal.id }, snapshot, address)
                  && view.status === "ready";
                return (
                  <tr key={proposal.id} data-proposal-id={proposal.id}>
                    <td><strong>#{proposal.id}</strong><br /><span className="muted">{t("governance.by")}{" "}{shortAddress(proposal.proposedBy)}</span></td>
                    <td>{actionSummary(proposal.action)}</td>
                    <td><span className={`status-badge governance-status governance-status--${view.status}`}>{view.status.replaceAll("_", " ")}</span><br /><span className="muted">{view.remaining > 0n ? t("governance.remaining", { time: formatCountdown(view.remaining) }) : t("governance.timelockElapsed")}</span></td>
                    <td>{view.liveSignatures}/{view.requiredSignatures} {t("governance.currentSigners")}<br /><span className="muted">{proposal.signers.map(shortAddress).join(", ") || t("governance.none")}</span></td>
                    <td>
                      <div className="governance-actions">
                        {canSign && <button type="button" className="btn-secondary" disabled={busy} onClick={() => onReview({ kind: "sign", proposalId: proposal.id })}>{t("governance.sign")}</button>}
                        {canVeto && <button type="button" className="btn-secondary governance-danger" disabled={busy} onClick={() => onReview({ kind: "veto", proposalId: proposal.id })}>{t("governance.veto")}</button>}
                        {canExecute && <button type="button" disabled={busy} onClick={() => onReview({ kind: "execute", proposalId: proposal.id })}>{t("governance.execute")}</button>}
                        {!canSign && !canVeto && !canExecute && <span className="muted">{t("governance.noAction")}</span>}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function PolicyBoundsPanel({ snapshot, address, busy, onReview }: PanelProps) {
  const t = useT();
  const [policy, setPolicy] = useState<StreamPolicy>(snapshot.globalPolicy ?? EMPTY_POLICY);
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      validatePolicy(policy);
      if (token) validateGovernanceAddress(token, "Token");
      onReview({ kind: "propose", action: { variant: "SetStreamPolicy", payload: [token || null, policy] } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const allowed = snapshot.initialized && Boolean(address && snapshot.signers.includes(address));
  return (
    <section className="card governance-panel" aria-labelledby="policy-bounds-title">
      <h2 id="policy-bounds-title">{t("governance.policyTitle")}</h2>
      <p className="muted">{t("governance.policyHelp")}</p>
      {snapshot.globalPolicy ? (
        <dl className="governance-facts">
          <div><dt>{t("governance.rate")}</dt><dd>{snapshot.globalPolicy.minRate}–{snapshot.globalPolicy.maxRate}</dd></div>
          <div><dt>{t("governance.duration")}</dt><dd>{snapshot.globalPolicy.minDuration}–{snapshot.globalPolicy.maxDuration}{t("governance.secondsUnit")}</dd></div>
          <div><dt>{t("governance.minDeposit")}</dt><dd>{snapshot.globalPolicy.minDeposit}</dd></div>
        </dl>
      ) : <p className="muted">{t("governance.policyEmpty")}</p>}
      <ReadOnlyNotice snapshot={snapshot} address={address} />
      <form onSubmit={submit}>
        <label htmlFor="policy-token">{t("governance.tokenContract")}</label>
        <input id="policy-token" type="text" value={token} onChange={(event) => setToken(event.target.value.trim())} placeholder={t("governance.contractPlaceholder")} disabled={!allowed || busy} />
        <div className="row">
          {(["minRate", "maxRate", "minDuration", "maxDuration", "minDeposit"] as const).map((field) => (
            <div key={field}>
              <label htmlFor={`policy-${field}`}>{field.replace(/([A-Z])/g, " $1")}</label>
              <input id={`policy-${field}`} type="text" inputMode="numeric" value={policy[field]} onChange={(event) => setPolicy((current) => ({ ...current, [field]: event.target.value }))} disabled={!allowed || busy} />
            </div>
          ))}
        </div>
        {error && <p className="err" role="alert">{error}</p>}
        {allowed && <button type="submit" disabled={busy}>{t("governance.reviewPolicy")}</button>}
      </form>
    </section>
  );
}

interface AssetPanelProps extends PanelProps {
  assetImpact?: Record<string, number> | null;
  onInspect(asset: string): void;
}

export function AssetAllowlistPanel({ snapshot, assetImpact = null, address, now, busy, onReview, onInspect }: AssetPanelProps) {
  const t = useT();
  const [asset, setAsset] = useState("");
  const [error, setError] = useState<string | null>(null);
  const allowed = snapshot.policyAdmin !== null && snapshot.policyAdmin === address;
  const pendingNominee = Boolean(address && snapshot.pendingPolicyAdmin === address);

  function inspect() {
    setError(null);
    try {
      validateGovernanceAddress(asset, "Asset");
      if (snapshot.assets.some((item) => item.asset === asset)) return;
      onInspect(asset);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <section className="card governance-panel" aria-labelledby="allowlist-title">
      <h2 id="allowlist-title">{t("governance.allowlistTitle")}</h2>
      <p className="muted">{t("governance.allowlistHelp")}</p>
      <p className="muted" role="note"><strong>{t("governance.antiBrickTitle")}</strong> {t("governance.antiBrickBody")}</p>
      <dl className="governance-facts">
        <div><dt>{t("governance.policyAdmin")}</dt><dd>{snapshot.policyAdmin ? shortAddress(snapshot.policyAdmin) : t("governance.uninitialized")}</dd></div>
        <div><dt>{t("governance.pendingPolicyAdmin")}</dt><dd>{snapshot.pendingPolicyAdmin ? shortAddress(snapshot.pendingPolicyAdmin) : t("governance.none")}</dd></div>
        <div><dt>{t("governance.timelockDelay")}</dt><dd>{t("governance.timelockSeconds", { seconds: snapshot.policyTimelockDelay.toString() })}</dd></div>
      </dl>
      {snapshot.pendingPolicyAdmin && (
        <div className="row" style={{ marginBottom: 12 }}>
          {allowed && <button type="button" className="btn-secondary" disabled={busy} onClick={() => onReview({ kind: "policyCancelHandoff" })}>{t("governance.cancelHandoff")}</button>}
          {pendingNominee && <button type="button" disabled={busy} onClick={() => onReview({ kind: "policyAcceptHandoff" })}>{t("governance.acceptHandoff")}</button>}
        </div>
      )}
      <ReadOnlyNotice snapshot={snapshot} address={address} />
      <div className="row governance-inspect">
        <div><label htmlFor="allowlist-asset">{t("governance.assetContract")}</label><input id="allowlist-asset" type="text" value={asset} onChange={(event) => setAsset(event.target.value.trim())} placeholder={t("governance.contractPlaceholder")} /></div>
        <button type="button" className="btn-secondary" onClick={inspect} disabled={busy || !asset}>{t("governance.inspectAsset")}</button>
      </div>
      {error && <p className="err" role="alert">{error}</p>}
      {snapshot.assets.length === 0 ? <p className="muted">{t("governance.assetsEmpty")}</p> : (
        <div className="table-responsive"><table><thead><tr><th scope="col">{t("governance.asset")}</th><th scope="col">{t("governance.current")}</th><th scope="col">{t("governance.activeStreams")}</th><th scope="col">{t("governance.queued")}</th><th scope="col">{t("governance.actions")}</th></tr></thead><tbody>
          {snapshot.assets.map((item) => {
            const remaining = item.queued ? (item.queued.executableAfter > now ? item.queued.executableAfter - now : 0n) : 0n;
            const matured = Boolean(item.queued && item.queued.executableAfter <= now);
            const activeCount = assetImpact === null ? null : (assetImpact[item.asset] ?? 0);
            return (
            <tr key={item.asset}>
              <td><code>{shortAddress(item.asset)}</code></td>
              <td>{item.allowed ? t("governance.allowed") : t("governance.blocked")}</td>
              <td>{activeCount === null ? t("governance.activeUnknown") : t("governance.activeCount", { count: activeCount })}</td>
              <td>{item.queued ? <>{item.queued.allowed ? t("governance.allow") : t("governance.remove")} · {matured ? t("governance.readyToExecute") : formatCountdown(remaining)}</> : t("governance.none")}</td>
              <td><div className="governance-actions">
                {allowed && <><button type="button" className="btn-secondary" disabled={busy} onClick={() => onReview({ kind: "assetPropose", asset: item.asset, allowed: true })}>{t("governance.queueAllow")}</button><button type="button" className="btn-secondary governance-danger" disabled={busy} onClick={() => onReview({ kind: "assetPropose", asset: item.asset, allowed: false })}>{t("governance.queueRemoval")}</button></>}
                {address && item.queued && <button type="button" disabled={busy || !matured} title={matured ? t("governance.permissionlessTitle") : t("governance.timelockExpiresIn", { time: formatCountdown(remaining) })} onClick={() => onReview({ kind: "assetExecute", asset: item.asset })}>{t("governance.executeQueued")}</button>}
                {!allowed && !item.queued && <span className="muted">{t("governance.readOnly")}</span>}
              </div></td>
            </tr>
            );
          })}
        </tbody></table></div>
      )}
      {(allowed || pendingNominee) && <details className="governance-advanced" open={pendingNominee}><summary>{t("governance.policyAdminControls")}</summary>
        {allowed && <>
          <label htmlFor="policy-delay">{t("governance.allowlistDelay")}</label>
          <input id="policy-delay" type="text" inputMode="numeric" defaultValue={snapshot.policyTimelockDelay.toString()} />
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => {
            const input = document.getElementById("policy-delay") as HTMLInputElement;
            onReview({ kind: "policySetDelay", delay: input.value });
          }}>{t("governance.reviewDelay")}</button>
          <label htmlFor="policy-handoff">{t("governance.newPolicyAdmin")}</label>
          <input id="policy-handoff" type="text" placeholder={t("governance.addressPlaceholder")} />
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => {
            const input = document.getElementById("policy-handoff") as HTMLInputElement;
            try { validateGovernanceAddress(input.value, "Policy admin"); onReview({ kind: "policyProposeHandoff", newAdmin: input.value }); }
            catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
          }}>{t("governance.reviewHandoff")}</button>
        </>}
        {snapshot.pendingPolicyAdmin && <div className="row">
          {allowed && <button type="button" className="btn-secondary" disabled={busy} onClick={() => onReview({ kind: "policyCancelHandoff" })}>{t("governance.cancelHandoff")}</button>}
          {pendingNominee && <button type="button" disabled={busy} onClick={() => onReview({ kind: "policyAcceptHandoff" })}>{t("governance.acceptHandoff")}</button>}
        </div>}
      </details>}
    </section>
  );
}

export function GovernorSetPanel({ snapshot, address, busy, onReview }: PanelProps) {
  const t = useT();
  const [nominee, setNominee] = useState("");
  const [error, setError] = useState<string | null>(null);
  const canNominate = snapshot.initialized && Boolean(address && snapshot.signers.includes(address));
  return (
    <section className="card governance-panel" aria-labelledby="governor-title">
      <h2 id="governor-title">{t("governance.governorTitle")}</h2>
      <dl className="governance-facts">
        <div><dt>{t("governance.currentGovernor")}</dt><dd>{snapshot.governor ? shortAddress(snapshot.governor) : t("governance.unavailable")}</dd></div>
        <div><dt>{t("governance.pendingNominee")}</dt><dd>{snapshot.pendingGovernor ? shortAddress(snapshot.pendingGovernor) : t("governance.none")}</dd></div>
      </dl>
      <p className="muted">{t("governance.governorHelpBefore")}{" "}<code>{t("governance.acceptGovernorFn")}</code> {t("governance.governorHelpAfter")}</p>
      <ReadOnlyNotice snapshot={snapshot} address={address} />
      <form onSubmit={(event) => {
        event.preventDefault();
        try { validateGovernanceAddress(nominee, "Nominee"); onReview({ kind: "propose", action: { variant: "NominateGovernor", payload: [nominee] } }); }
        catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
      }}>
        <label htmlFor="governor-nominee">{t("governance.nomineeAddress")}</label>
        <input id="governor-nominee" type="text" value={nominee} onChange={(event) => setNominee(event.target.value.trim())} placeholder={t("governance.addressPlaceholder")} disabled={!canNominate || busy} />
        {error && <p className="err" role="alert">{error}</p>}
        {canNominate && <button type="submit" disabled={busy}>{t("governance.reviewNomination")}</button>}
      </form>
      {snapshot.pendingGovernor === address && address && <button type="button" disabled={busy} onClick={() => onReview({ kind: "governorAccept" })}>{t("governance.reviewAcceptance")}</button>}
    </section>
  );
}

export function KeyRotationPanel({ snapshot, address, busy, onReview }: PanelProps) {
  const t = useT();
  const [signers, setSigners] = useState(snapshot.signers.join("\n"));
  const [vetoWindow, setVetoWindow] = useState(snapshot.vetoWindow.toString());
  const [error, setError] = useState<string | null>(null);
  const allowed = snapshot.initialized && Boolean(address && snapshot.signers.includes(address));

  function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      const candidate = signers.split(/\s+/).map((item) => item.trim()).filter(Boolean);
      validateSignerSet(candidate);
      onReview({ kind: "propose", action: { variant: "SetSigners", payload: [candidate] } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <section className="card governance-panel" aria-labelledby="key-rotation-title">
      <h2 id="key-rotation-title">{t("governance.rotationTitle")}</h2>
      <p className="warn">{t("governance.rotationHelpBefore")}{formatCountdown(snapshot.vetoWindow * 4n)}{t("governance.rotationHelpAfter")}</p>
      <ReadOnlyNotice snapshot={snapshot} address={address} />
      <form onSubmit={submit}>
        <label htmlFor="rotation-signers">{t("governance.candidateSigners")}</label>
        <textarea id="rotation-signers" rows={5} value={signers} onChange={(event) => setSigners(event.target.value)} disabled={!allowed || busy} />
        <label htmlFor="rotation-veto-window">{t("governance.vetoWindow")}</label>
        <input id="rotation-veto-window" type="text" inputMode="numeric" value={vetoWindow} onChange={(event) => setVetoWindow(event.target.value)} disabled={!allowed || busy} />
        {error && <p className="err" role="alert">{error}</p>}
        {allowed && <><button type="submit" disabled={busy}>{t("governance.reviewRotation")}</button>
        <button type="button" className="btn-secondary" disabled={busy || vetoWindow === snapshot.vetoWindow.toString()} onClick={() => {
          try {
            const window = validateVetoWindow(vetoWindow).toString();
            onReview({ kind: "propose", action: { variant: "SetVetoWindow", payload: [window] } });
          } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        }}>{t("governance.reviewVetoWindow")}</button></>}
      </form>
      {!snapshot.initialized && snapshot.governor === address && <BootstrapGovernance busy={busy} onReview={onReview} />}
    </section>
  );
}

function BootstrapGovernance({ busy, onReview }: { busy: boolean; onReview(mutation: GovernanceMutation): void }) {
  const t = useT();
  const [signers, setSigners] = useState("");
  const [window, setWindow] = useState("172800");
  const [error, setError] = useState<string | null>(null);
  return <details className="governance-advanced" open><summary>{t("governance.bootstrapTitle")}</summary>
    <p className="warn">{t("governance.bootstrapHelp")}</p>
    <label htmlFor="bootstrap-signers">{t("governance.initialSigners")}</label><textarea id="bootstrap-signers" rows={4} value={signers} onChange={(event) => setSigners(event.target.value)} />
    <label htmlFor="bootstrap-window">{t("governance.vetoWindow")}</label><input id="bootstrap-window" type="text" inputMode="numeric" value={window} onChange={(event) => setWindow(event.target.value)} />
    {error && <p className="err" role="alert">{error}</p>}
    <button type="button" disabled={busy} onClick={() => {
      try {
        const candidate = signers.split(/\s+/).map((item) => item.trim()).filter(Boolean);
        validateSignerSet(candidate);
        const vetoWindow = validateVetoWindow(window).toString();
        onReview({ kind: "bootstrap", signers: candidate, vetoWindow });
      } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    }}>{t("governance.reviewBootstrap")}</button>
  </details>;
}

export function GovernanceAuditLogPanel({ entries, onClear }: { entries: AuditEntry[]; onClear(): void }) {
  const t = useT();
  return (
    <section className="card governance-panel" aria-labelledby="governance-audit-title">
      <div className="governance-panel__heading"><div><h2 id="governance-audit-title">{t("governance.auditTitle")}</h2><p className="muted">{t("governance.auditHelp")}</p></div><button type="button" className="btn-secondary" onClick={onClear} disabled={entries.length === 0}>{t("governance.clearLog")}</button></div>
      {entries.length === 0 ? <p className="muted">{t("governance.auditEmpty")}</p> : <ol className="governance-audit">
        {entries.map((entry) => <li key={entry.id}><time dateTime={entry.at}>{entry.at}</time><span className={`status-badge governance-status--${entry.status}`}>{entry.status}</span><div><strong>{entry.action}</strong><br /><span className="muted">{shortAddress(entry.actor)}{entry.txHash ? ` · ${entry.txHash}` : ""}</span>{entry.error && <p className="err">{entry.error}</p>}</div></li>)}
      </ol>}
    </section>
  );
}
