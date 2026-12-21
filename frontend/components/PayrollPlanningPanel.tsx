"use client";

/**
 * Payroll planning panel (#782 roster, #786 forecast, #796 portfolio,
 * #789 template clone). Computation is the pure lib modules; real data
 * comes from the connected wallet's onchain streams (props from the home
 * page) and fail-closed server reads (`readAssetPreflightAction`,
 * `readApprovedTemplateAction`). Nothing here signs or submits: roster
 * import produces a reviewed diff and a draft run, the saved roster only
 * changes when that draft is separately approved, forecasts label their
 * balance source (unknown balance = no runway claim), portfolio legs stay
 * blocked until real preflight verifies, and template drafts are checked
 * against a freshly-read approved template before submit.
 */
import { useEffect, useMemo, useState } from "react";
import { useT } from "@/lib/i18n/provider";
import {
  confirmDiffToDraftRun, deleteRoster, exportRosterCsv, exportRosterJson, loadRoster,
  parseRosterCsv, parseRosterJson, previewRosterImport, saveRoster,
  type DraftPayrollRun, type RosterEmployee,
} from "@/lib/payroll-roster";
import { forecastPayroll, exportForecastCsv, type ForecastStream } from "@/lib/payroll-forecast";
import { planMultiAssetPortfolio, type AssetPreflight } from "@/lib/multi-asset-portfolio";
import {
  cloneTemplate, diffTemplateDraft, exportDraftJson, importDraftJson,
  lockedFields, validateDraftForSubmit, withOverrides,
  type ApprovedTemplate, type TemplateDraft,
} from "@/lib/template-clone";
import { readApprovedTemplateAction, readAssetPreflightAction } from "@/app/actions";
import type { StreamView } from "@/lib/stream-types";
import PayrollBudgetsPanel from "@/components/PayrollBudgetsPanel";

const ROSTER_PLACEHOLDER =
  "id,displayName,payoutAddress,assetId,salaryPerPeriod,periodSeconds,department,startDate,endDate,status";

function download(name: string, text: string, type: string) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}

export default function PayrollPlanningPanel({
  address, streams,
}: { address?: string | null; streams?: StreamView[] }) {
  const t = useT();
  const [input, setInput] = useState("");
  const [format, setFormat] = useState<"csv" | "json">("csv");
  const [sensitiveConfirmed, setSensitiveConfirmed] = useState(false);
  const [draftRun, setDraftRun] = useState<DraftPayrollRun | null>(null);
  const [pendingRoster, setPendingRoster] = useState<RosterEmployee[] | null>(null);
  const [message, setMessage] = useState("");
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const [rosterVersion, setRosterVersion] = useState(0);
  const [balances, setBalances] = useState<Record<string, bigint> | null>(null);
  const [preflight, setPreflight] = useState<Record<string, AssetPreflight> | null>(null);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [templateId, setTemplateId] = useState("");
  const [templateVersion, setTemplateVersion] = useState("");
  const [approved, setApproved] = useState<ApprovedTemplate | null>(null);
  const [draft, setDraft] = useState<TemplateDraft | null>(null);
  const [templateDeposit, setTemplateDeposit] = useState("");
  const [templateRecipient, setTemplateRecipient] = useState("");
  const [draftJson, setDraftJson] = useState("");
  const [templateMessage, setTemplateMessage] = useState("");

  const stored: RosterEmployee[] = useMemo(() => {
    try {
      void rosterVersion;
      return typeof window === "undefined" ? [] : loadRoster(window.localStorage, address);
    } catch { return []; }
  }, [rosterVersion, address]);

  const preview = useMemo(
    () => (input.trim()
      ? previewRosterImport(stored, format === "csv" ? parseRosterCsv(input) : parseRosterJson(input))
      : null),
    [input, format, stored]
  );

  // Real employer streams: only streams this wallet sends are payroll outflow.
  const realStreams: ForecastStream[] = useMemo(
    () => (streams ?? [])
      .filter((s) => address && s.sender === address)
      .map((s) => ({
        id: s.id, assetId: s.token, deposit: BigInt(s.deposit),
        startTime: s.startTime, endTime: s.endTime, status: s.status,
      })),
    [streams, address]
  );

  // Real balances per token contract, fail-closed: a failed read leaves the
  // balance unknown and the forecast makes no runway claim for that asset.
  useEffect(() => {
    if (!address || realStreams.length === 0) return;
    let cancelled = false;
    const tokens = [...new Set(realStreams.map((s) => s.assetId))];
    void (async () => {
      const entries: Array<[string, bigint]> = [];
      for (const token of tokens) {
        try {
          const view = await readAssetPreflightAction(token, address, address);
          if (view.balance !== null) entries.push([token, BigInt(view.balance)]);
        } catch { /* unknown balance: no runway claim */ }
      }
      if (!cancelled) setBalances(Object.fromEntries(entries));
    })();
    return () => { cancelled = true; };
  }, [address, realStreams]);

  const forecast = useMemo(() => {
    const planned: ForecastStream[] = (preview?.diff.added ?? [])
      .filter((e) => e.status === "active")
      .map((e) => ({
        id: `planned-${e.id}`, assetId: e.assetId,
        deposit: (e.salaryPerPeriod * BigInt(90 * 86_400)) / BigInt(e.periodSeconds),
        startTime: now, endTime: now + 90 * 86_400, status: "Active", department: e.department,
      }));
    const all = [...realStreams, ...planned];
    if (all.length === 0) return null;
    return forecastPayroll({
      asOf: now, horizonDays: 90, granularity: "weekly",
      streams: all, balances: balances ?? undefined,
    });
  }, [preview, realStreams, balances, now]);

  const portfolio = useMemo(() => {
    if (!preview || preview.diff.added.length === 0) return null;
    const legs = preview.diff.added.map((e) => ({
      assetId: e.assetId, recipient: e.payoutAddress,
      deposit: e.salaryPerPeriod, durationSeconds: BigInt(e.periodSeconds),
    }));
    const facts = preflight ?? Object.fromEntries(
      legs.map((l) => [l.assetId, { assetAllowed: null, balance: null, trustline: null }])
    );
    return planMultiAssetPortfolio({
      label: "Roster payroll portfolio", legs, preflight: facts,
      onLegFailure: "block-all", duplicateAsset: "allow",
    });
  }, [preview, preflight]);

  async function runPreflight() {
    if (!address || !preview) return;
    setPreflightBusy(true);
    try {
      const byAsset = new Map<string, AssetPreflight>();
      for (const e of preview.diff.added) {
        // assetId must be the token contract (C…) address for real checks;
        // anything else reads back unverified and the leg stays blocked.
        // Same asset to several recipients: combine fail-closed (any
        // recipient without a trustline blocks; unknown stays unknown).
        const view = await readAssetPreflightAction(e.assetId, address, e.payoutAddress);
        const next: AssetPreflight = {
          assetAllowed: view.assetAllowed,
          balance: view.balance === null ? null : BigInt(view.balance),
          trustline: view.trustline,
        };
        const prev = byAsset.get(e.assetId);
        byAsset.set(e.assetId, prev ? {
          assetAllowed: prev.assetAllowed === false || next.assetAllowed === false ? false
            : prev.assetAllowed === null || next.assetAllowed === null ? null : true,
          balance: prev.balance ?? next.balance,
          trustline: prev.trustline === false || next.trustline === false ? false
            : prev.trustline === null || next.trustline === null ? null : true,
        } : next);
      }
      setPreflight(Object.fromEntries(byAsset));
    } catch {
      setMessage("Preflight read failed; legs stay blocked until checks verify.");
    } finally { setPreflightBusy(false); }
  }

  function onInputChange(value: string) {
    setInput(value);
    // Any edit invalidates prior confirmations and drafts.
    setSensitiveConfirmed(false);
    setDraftRun(null);
    setPendingRoster(null);
    setPreflight(null);
  }

  function confirmImport() {
    if (!preview) return;
    try {
      const run = confirmDiffToDraftRun(preview.diff, { confirmed: true, sensitiveConfirmed });
      const next = stored
        .filter((e) => !preview.diff.removed.some((r) => r.id === e.id))
        .map((e) => preview.diff.changed.find((c) => c.id === e.id)?.employee ?? e)
        .concat(preview.diff.added);
      // Draft only: the saved roster does NOT change until approval below.
      setPendingRoster(next);
      setDraftRun(run);
      setMessage(
        `Draft run ${run.id} created with ${run.actions.length} action(s). ` +
        "Saved roster is unchanged and no streams were created or cancelled. " +
        "Approve the draft to save the new roster."
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  }

  function approveDraft() {
    if (!pendingRoster || !draftRun) return;
    if (!address) { setMessage("Connect a wallet before saving the roster; rosters are stored per wallet."); return; }
    saveRoster(window.localStorage, pendingRoster, address);
    setRosterVersion((v) => v + 1);
    setMessage(`Draft ${draftRun.id} approved; roster saved in this browser. Stream execution is still a separate signing step.`);
    setPendingRoster(null);
    setDraftRun(null);
    setSensitiveConfirmed(false);
  }

  async function fetchTemplate() {
    const id = Number(templateId); const version = Number(templateVersion);
    if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(version) || version <= 0) {
      setTemplateMessage("Enter a positive template id and version.");
      return;
    }
    try {
      const view = await readApprovedTemplateAction(id, version);
      if (!view) {
        setApproved(null); setDraft(null);
        setTemplateMessage(`Template ${id} v${version} was not found onchain (or the read failed). Nothing to clone — check the id/version and contract configuration.`);
        return;
      }
      const template: ApprovedTemplate = {
        id: view.id, version: view.version, token: view.token,
        durationSeconds: BigInt(view.durationSeconds), cancelable: view.cancelable,
        useOracle: view.useOracle, minDeposit: BigInt(view.minDeposit),
        maxDeposit: BigInt(view.maxDeposit),
      };
      setApproved(template);
      setDraft(cloneTemplate(template, { mode: "inherit" }));
      setTemplateMessage(`Loaded approved template ${id} v${version} from chain. Locked fields below come from that read, not from any local copy.`);
    } catch (err) {
      setTemplateMessage(err instanceof Error ? err.message : String(err));
    }
  }

  const templateCheck = useMemo(() => {
    if (!draft) return null;
    const deposit = /^\d+$/.test(templateDeposit.trim()) ? BigInt(templateDeposit.trim()) : undefined;
    const overrides = {
      ...(deposit !== undefined ? { deposit } : {}),
      ...(templateRecipient.trim() ? { recipient: templateRecipient.trim() } : {}),
    };
    const result = withOverrides(draft, overrides);
    return { draft: result.draft, errors: result.errors };
  }, [draft, templateDeposit, templateRecipient]);

  async function verifyForSubmit() {
    if (!templateCheck) return;
    const { lineage } = templateCheck.draft;
    // Re-read the approved template at submit time; never trust the copy
    // embedded in an imported/edited draft.
    const view = await readApprovedTemplateAction(lineage.templateId, lineage.templateVersion)
      .catch(() => null);
    const fresh: ApprovedTemplate | null = view ? {
      id: view.id, version: view.version, token: view.token,
      durationSeconds: BigInt(view.durationSeconds), cancelable: view.cancelable,
      useOracle: view.useOracle, minDeposit: BigInt(view.minDeposit),
      maxDeposit: BigInt(view.maxDeposit),
    } : null;
    const check = validateDraftForSubmit(templateCheck.draft,
      { deprecated: false }, { approvedTemplate: fresh });
    setTemplateMessage(check.ok
      ? "Verified against the freshly-read approved template: locked fields match and overrides are in bounds. Ready for the signing flow."
      : `Blocked: ${check.errors.map((e) => e.message).join(" ")}`);
  }

  return (
    <section className="card" aria-labelledby="payroll-planning-heading">
      <h2 id="payroll-planning-heading">{t("payrollPlanning.title")}</h2>
      <p className="muted">
        {t("payrollPlanning.introBefore")}{address ? "" : ` ${t("payrollPlanning.connectHint")}`} {t("payrollPlanning.introAfter")}</p>

      <div className="row">
        <label>
          {t("payrollPlanning.rosterFormat")}{" "}
          <select value={format} onChange={(e) => { setFormat(e.target.value as "csv" | "json"); onInputChange(input); }}>
            <option value="csv">CSV</option>
            <option value="json">JSON</option>
          </select>
        </label>
        <button type="button" disabled={stored.length === 0}
          onClick={() => download("payroll-roster.csv", exportRosterCsv(stored), "text/csv;charset=utf-8")}>
          {t("payrollPlanning.exportRosterCsv")}
        </button>
        <button type="button" disabled={stored.length === 0}
          onClick={() => download("payroll-roster.json", exportRosterJson(stored), "application/json")}>
          {t("payrollPlanning.exportRoster")}</button>
        <button type="button" disabled={stored.length === 0}
          onClick={() => {
            deleteRoster(window.localStorage, address);
            setRosterVersion((v) => v + 1);
            setMessage(t("payrollPlanning.rosterDeleted"));
          }}>
          {t("payrollPlanning.deleteRoster")}</button>
      </div>
      <label htmlFor="roster-input">{t("payrollPlanning.employeeRoster")}{" "}{format.toUpperCase()}</label>
      <textarea id="roster-input" value={input} rows={5} style={{ width: "100%" }}
        onChange={(e) => onInputChange(e.target.value)}
        placeholder={format === "csv" ? ROSTER_PLACEHOLDER : '{"employees":[{...}]}'} />
      {preview && (
        <div>
          <p>
            {t("payrollPlanning.diff")}{" "}{preview.diff.added.length} {t("payrollPlanning.added")}{" "}{preview.diff.changed.length} {t("payrollPlanning.changed")}{" "}
            {preview.diff.removed.length} {t("payrollPlanning.removed")}{" "}{preview.diff.unchanged.length} {t("payrollPlanning.unchanged")}</p>
          {preview.warnings.map((w, i) => (
            <p key={i} className="muted" role="alert">{t("payrollPlanning.warning")}{" "}{w.message}</p>
          ))}
          {preview.diff.changed.map((c) => (
            <div key={c.id}>
              <p>{c.id}:</p>
              <ul>
                {c.changes.map((ch) => (
                  <li key={ch.field}>
                    {ch.field}: <code>{ch.from ?? t("payrollPlanning.none")}</code> → <code>{ch.to ?? t("payrollPlanning.none")}</code>
                    {ch.field === "payoutAddress" &&
                      ` ${t("payrollPlanning.payoutWarning")}`}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {preview.diff.errors.map((e, i) => (
            <p key={i} className="err" role="alert">{t("payrollPlanning.line")}{" "}{e.line} ({e.field}): {e.message}</p>
          ))}
          {preview.diff.requiresSensitiveConfirmation && (
            <label>
              <input type="checkbox" checked={sensitiveConfirmed}
                onChange={(e) => setSensitiveConfirmed(e.target.checked)} />{" "}
              {t("payrollPlanning.sensitiveConfirm")}</label>
          )}
          <div className="row">
            <button type="button" onClick={confirmImport} disabled={!preview.canConfirm}>
              {t("payrollPlanning.confirmDiff")}</button>
            {draftRun && pendingRoster && (
              <>
                <button type="button" onClick={approveDraft}>
                  {t("payrollPlanning.approveDraft")}{" "}{draftRun.id} {t("payrollPlanning.andSaveRoster")}</button>
                <button type="button" onClick={() => { setDraftRun(null); setPendingRoster(null); setMessage(t("payrollPlanning.draftDiscarded")); }}>
                  {t("payrollPlanning.discardDraft")}</button>
              </>
            )}
          </div>
        </div>
      )}
      {message && <p role="status">{message}</p>}

      {forecast && (
        <div>
          <h3>{t("payrollPlanning.forecastTitle")}</h3>
          <p className="muted">
            {t("payrollPlanning.asOf")}{" "}{new Date(forecast.asOf * 1000).toISOString()} · {realStreams.length} {t("payrollPlanning.forecastBasis")}{" "}
            {forecast.assumptions.join(" ")}
          </p>
          <ul>
            {forecast.byAsset.map((a) => (
              <li key={a.assetId}>
                {a.assetId}{t("payrollPlanning.obligation")}{" "}{a.totalObligation.toString()} {t("payrollPlanning.smallestUnitsOver")}{" "}
                {forecast.horizonDays} {t("payrollPlanning.days")}{a.balance === null
                  ? ` ${t("payrollPlanning.balanceNotRead")}`
                  : a.runwayAt
                    ? ` ${t("payrollPlanning.runwayEnds", { date: new Date(a.runwayAt * 1000).toISOString() })}`
                    : ` ${t("payrollPlanning.noShortfall")}`}
              </li>
            ))}
          </ul>
          <button type="button"
            onClick={() => download("payroll-forecast.csv", exportForecastCsv(forecast), "text/csv")}>
            {t("payrollPlanning.exportForecast")}</button>
        </div>
      )}

      {portfolio && (
        <div>
          <h3>{t("payrollPlanning.portfolioTitle")}</h3>
          <p>
            {portfolio.canProceed
              ? t("payrollPlanning.portfolioReady")
              : t("payrollPlanning.portfolioBlocked")}
          </p>
          <button type="button" onClick={runPreflight} disabled={!address || preflightBusy}>
            {preflightBusy ? t("payrollPlanning.runningPreflight") : t("payrollPlanning.runPreflight")}
          </button>
          {!address && <p className="muted">{t("payrollPlanning.connectForPreflight")}</p>}
          <ul>
            {portfolio.legs.map((leg, i) => (
              <li key={i}>
                {leg.assetId} → {leg.recipient}: {leg.status}
                {leg.errors.length > 0 && ` — ${leg.errors.map((e) => e.message).join("; ")}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <h3>{t("payrollPlanning.templateCloneTitle")}</h3>
        <div className="row">
          <label>{t("payrollPlanning.templateId")}{" "}
            <input inputMode="numeric" value={templateId} onChange={(e) => setTemplateId(e.target.value)} />
          </label>
          <label>{t("payrollPlanning.version")}{" "}
            <input inputMode="numeric" value={templateVersion} onChange={(e) => setTemplateVersion(e.target.value)} />
          </label>
          <button type="button" onClick={fetchTemplate}>{t("payrollPlanning.loadTemplate")}</button>
        </div>
        {approved && templateCheck && (
          <>
            <p className="muted">
              {t("payrollPlanning.template")}{" "}{approved.id} {t("payrollPlanning.versionShort")}{approved.version}{t("payrollPlanning.tokenLabel")}{" "}{approved.token}{t("payrollPlanning.durationLabel")}{" "}
              {approved.durationSeconds.toString()}{t("payrollPlanning.depositBounds")}{" "}
              {approved.minDeposit.toString()}–{approved.maxDeposit.toString()} {t("payrollPlanning.smallestUnits")}</p>
            <label htmlFor="template-deposit">{t("payrollPlanning.depositOverride")}</label>
            <input id="template-deposit" inputMode="numeric" value={templateDeposit}
              onChange={(e) => setTemplateDeposit(e.target.value)} />
            <label htmlFor="template-recipient">{t("payrollPlanning.recipientOverride")}</label>
            <input id="template-recipient" value={templateRecipient}
              onChange={(e) => setTemplateRecipient(e.target.value)} />
            {templateCheck.errors.map((e, i) => (
              <p key={i} className="err" role="alert">{e.message}</p>
            ))}
            <ul>
              {diffTemplateDraft(templateCheck.draft).entries.map((d) => (
                <li key={d.field}>{d.field}: {String(d.parentValue)} → {String(d.overrideValue)}</li>
              ))}
              {lockedFields(templateCheck.draft).map((f) => (
                <li key={f.field}>{f.explanation}</li>
              ))}
            </ul>
            <div className="row">
              <button type="button" onClick={verifyForSubmit}>
                {t("payrollPlanning.verifyDraft")}</button>
              <button type="button"
                onClick={() => download("template-draft.json", exportDraftJson(templateCheck.draft), "application/json")}>
                {t("payrollPlanning.exportDraft")}</button>
            </div>
          </>
        )}
        <label htmlFor="draft-json">{t("payrollPlanning.importDraftLabel")}</label>
        <textarea id="draft-json" value={draftJson} rows={3} style={{ width: "100%" }}
          onChange={(e) => setDraftJson(e.target.value)} />
        <button type="button" onClick={() => {
          try {
            const imported = importDraftJson(draftJson);
            setDraft(imported);
            setApproved(null);
            setTemplateMessage(
              `Draft imported (template ${imported.lineage.templateId} v${imported.lineage.templateVersion}). ` +
              "Its embedded locked fields are untrusted — run the submit check to verify against the approved template onchain.");
          } catch (err) {
            setTemplateMessage(err instanceof Error ? err.message : String(err));
          }
        }}>
          {t("payrollPlanning.importDraft")}</button>
        {draft && !approved && (
          <button type="button" onClick={verifyForSubmit}>
            {t("payrollPlanning.verifyImported")}</button>
        )}
        {templateMessage && <p role="status">{templateMessage}</p>}
      </div>
      <PayrollBudgetsPanel roster={stored} address={address} />
    </section>
  );
}
