"use client";

import {
  OFFRAMP_RULES_COPY as copy,
  type OfframpAuditEntry,
  type OfframpPreview,
  type OfframpRule,
  type OfframpRuleState,
} from "@/lib/offramp-rules";

/**
 * Settings panel for opt-in auto-off-ramp rules (#775).
 *
 * Props-driven and network-free: the caller owns rules/state/audit
 * (persisted via `lib/offramp-rules` storage helpers), runs evaluations
 * and previews, and delivers notifications. This component only renders
 * and reports user intent.
 *
 * Copy is deliberately honest: a rule prepares an off-ramp and prompts;
 * the anchor's hosted KYC/bank confirmation and the Stellar payment
 * signature always need the user. Amounts are shown in smallest units —
 * the panel makes no decimal-place assumption about the asset.
 *
 * Copy comes from `OFFRAMP_RULES_COPY` in lib/offramp-rules.ts (i18n
 * extraction follow-up; see the note above that constant).
 */
export interface OfframpRulesPanelProps {
  rules: readonly OfframpRule[];
  states: Readonly<Record<string, OfframpRuleState>>;
  /** Global kill switch: blocks every rule immediately. */
  killSwitch: boolean;
  auditLog: readonly OfframpAuditEntry[];
  /** Connected wallet; null renders the suspended/disconnected notice. */
  accountAddress: string | null;
  /** Latest preview replay for `previewRuleId`, when the user ran one. */
  preview?: OfframpPreview | null;
  previewRuleId?: string | null;
  onToggleKillSwitch: (killSwitch: boolean) => void;
  onToggleRule: (ruleId: string, enabled: boolean) => void;
  onResumeRule?: (ruleId: string) => void;
  onRunPreview?: (ruleId: string) => void;
}

function fmtUnits(amount: bigint): string {
  return amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function triggerSummary(rule: OfframpRule): string {
  switch (rule.trigger.kind) {
    case "threshold":
      return copy.thresholdTrigger(fmtUnits(rule.trigger.threshold));
    case "schedule": {
      const days = rule.trigger.intervalSeconds / 86_400;
      const period =
        rule.trigger.intervalSeconds % 86_400 === 0
          ? copy.scheduleEveryDays(days)
          : copy.scheduleEverySeconds(rule.trigger.intervalSeconds);
      return copy.scheduleTrigger(period);
    }
    case "percent-of-accrual":
      return copy.percentTrigger((rule.trigger.percentBps / 100).toFixed(2));
  }
}

function iso(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString();
}

export default function OfframpRulesPanel({
  rules,
  states,
  killSwitch,
  auditLog,
  accountAddress,
  preview,
  previewRuleId,
  onToggleKillSwitch,
  onToggleRule,
  onResumeRule,
  onRunPreview,
}: OfframpRulesPanelProps) {
  const recentAudit = [...auditLog].slice(-20).reverse();

  return (
    <section className="card" aria-labelledby="offramp-rules-heading">
      <h2 id="offramp-rules-heading">{copy.title}</h2>
      <p className="muted">
        {copy.introBeforePrepare}
        <strong>{copy.introPrepare}</strong>
        {copy.introAfterPrepare}
      </p>
      <p className="muted">{copy.storageNote}</p>

      {accountAddress === null && (
        <p className="err" role="alert">
          {copy.walletDisconnected}
        </p>
      )}

      <div className="row">
        <label className="sched-check" htmlFor="offramp-kill-switch">
          <input
            id="offramp-kill-switch"
            type="checkbox"
            checked={killSwitch}
            onChange={(event) => onToggleKillSwitch(event.target.checked)}
          />
          <span>{copy.killSwitchLabel}</span>
        </label>
      </div>
      {killSwitch && (
        <p className="muted" role="status">
          {copy.killSwitchOn}
        </p>
      )}

      {rules.length === 0 ? (
        <p className="muted">{copy.noRules}</p>
      ) : (
        <ul aria-label={copy.title}>
          {rules.map((rule) => {
            const state = states[rule.id];
            const suspended = state?.suspended ?? null;
            return (
              <li key={rule.id}>
                <h3>
                  {copy.ruleHeading(
                    rule.assetCode,
                    rule.target.anchorHomeDomain,
                    rule.scope.kind === "stream"
                      ? copy.streamScope(rule.scope.streamId)
                      : copy.accountScope
                  )}
                </h3>
                <p>
                  {copy.firesCorridor(
                    triggerSummary(rule),
                    rule.target.sellAsset,
                    rule.target.buyAsset,
                    rule.target.countryCode
                  )}
                </p>
                <p className="muted">
                  {copy.limits(
                    fmtUnits(rule.minPerExecution),
                    fmtUnits(rule.maxPerExecution),
                    rule.cooldownSeconds,
                    rule.dailyCap === null
                      ? copy.capNone
                      : fmtUnits(rule.dailyCap),
                    rule.weeklyCap === null
                      ? copy.capNone
                      : fmtUnits(rule.weeklyCap),
                    (rule.maxFeeShareBps / 100).toFixed(2),
                    rule.expiresAt !== null ? iso(rule.expiresAt) : null
                  )}
                </p>
                <p className={rule.authority ? "muted" : "err"}>
                  {rule.authority
                    ? copy.authorityRecorded(
                        rule.authority.kind,
                        rule.authority.expiresAt !== null
                          ? iso(rule.authority.expiresAt)
                          : null
                      )
                    : copy.noAuthority}
                </p>
                {suspended && (
                  <p className="err" role="status">
                    {copy.suspended(suspended.reason, iso(suspended.at))}
                  </p>
                )}
                {state?.pending && (
                  <p className="muted" role="status">
                    {copy.pending(
                      fmtUnits(state.pending.amount),
                      Boolean(state.pending.interactiveUrl)
                    )}
                  </p>
                )}
                <div className="row">
                  <label
                    className="sched-check"
                    htmlFor={`offramp-rule-enabled-${rule.id}`}
                  >
                    <input
                      id={`offramp-rule-enabled-${rule.id}`}
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={(event) =>
                        onToggleRule(rule.id, event.target.checked)
                      }
                    />
                    <span>{copy.enableRule}</span>
                  </label>
                  {onRunPreview && (
                    <button type="button" onClick={() => onRunPreview(rule.id)}>
                      {copy.previewButton}
                    </button>
                  )}
                  {suspended && onResumeRule && (
                    <button type="button" onClick={() => onResumeRule(rule.id)}>
                      {copy.resumeButton}
                    </button>
                  )}
                </div>

                {preview && previewRuleId === rule.id && (
                  <div>
                    <h4>{copy.previewHeading}</h4>
                    <p className="muted">{copy.previewNote}</p>
                    {preview.warnings.map((warning) => (
                      <p key={warning} className="muted">
                        {warning}
                      </p>
                    ))}
                    {preview.executions.length === 0 ? (
                      <p className="muted">{copy.previewEmpty}</p>
                    ) : (
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">{copy.whenUtc}</th>
                            <th scope="col">{copy.amountSmallestUnits}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {preview.executions.map((execution) => (
                            <tr key={execution.idempotencyKey}>
                              <td className="mono">{iso(execution.at)}</td>
                              <td className="mono">{fmtUnits(execution.amount)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    <p>
                      {copy.previewTotal(
                        fmtUnits(preview.totalAmount),
                        preview.executions.length
                      )}
                    </p>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <h3>{copy.auditHeading}</h3>
      <p className="muted">{copy.auditNote}</p>
      {recentAudit.length === 0 ? (
        <p className="muted">{copy.auditEmpty}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">{copy.whenUtc}</th>
              <th scope="col">{copy.auditRule}</th>
              <th scope="col">{copy.auditOutcome}</th>
              <th scope="col">{copy.auditReason}</th>
              <th scope="col">{copy.amountSmallestUnits}</th>
            </tr>
          </thead>
          <tbody>
            {recentAudit.map((entry) => (
              <tr key={entry.id}>
                <td className="mono">{iso(entry.at)}</td>
                <td className="mono">{entry.ruleId}</td>
                <td>{entry.outcome}</td>
                <td>{entry.reason}</td>
                <td className="mono">{entry.amount ?? copy.amountMissing}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
