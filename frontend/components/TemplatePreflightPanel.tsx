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
import { APP_NETWORK_LABEL } from "@/lib/network";
import { useT } from "@/lib/i18n/provider";
import {
  copyTemplateJsonToClipboard,
  exportTemplateJson,
  importTemplateJson,
  TEMPLATE_JSON_MAX_BYTES,
  type TemplateJsonImportResult,
  type TemplateValues,
} from "@/lib/templates/template-json";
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
  const t = useT();
  const uid = useId();
  const [token, setToken] = useState(() => tokenContractId(NATIVE_XLM));
  const [durationSeconds, setDurationSeconds] = useState("3600");
  const [minDeposit, setMinDeposit] = useState("360000");
  const [maxDeposit, setMaxDeposit] = useState("720000");
  const [instantiationDeposit, setInstantiationDeposit] = useState("");
  const [cancelable, setCancelable] = useState(true);
  const [useOracle, setUseOracle] = useState(false);
  // Template import/export state.
  const [pasteJson, setPasteJson] = useState("");
  const [preview, setPreview] = useState<TemplateJsonImportResult | null>(null);
  const [confirmNetwork, setConfirmNetwork] = useState(false);
  const [importStatus, setImportStatus] = useState("");
  const [exportStatus, setExportStatus] = useState("");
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

  /** Build the current form values as a template parameter set. */
  function currentValues(): TemplateValues | null {
    const duration = parseAmount(durationSeconds);
    const min = parseAmount(minDeposit);
    const max = parseAmount(maxDeposit);
    if (duration === null || min === null || max === null) return null;
    return {
      id: 0,
      version: 0,
      token: trimmedToken,
      durationSeconds: String(duration),
      cancelable,
      useOracle,
      minDeposit: String(min),
      maxDeposit: String(max),
    };
  }

  function download(name: string, text: string, type: string) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }

  /** Build and validate the template JSON envelope so exports always round-trip. */
  function buildValidatedExportJson(): { json: string } | { error: string } {
    if (!tokenValid) {
      return { error: "Enter a valid token contract address (C…) before exporting." };
    }
    const values = currentValues();
    if (!values) {
      return { error: "Fill in token, duration and deposits before exporting." };
    }
    const json = exportTemplateJson(values, {
      network: APP_NETWORK_LABEL,
      label: undefined,
    });
    try {
      importTemplateJson(json, {
        currentNetwork: APP_NETWORK_LABEL,
        maxBytes: TEMPLATE_JSON_MAX_BYTES,
      });
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return { json };
  }

  function handleExportDownload() {
    const built = buildValidatedExportJson();
    if ("error" in built) {
      setExportStatus(built.error);
      return;
    }
    download("stream-template.json", built.json, "application/json");
    setExportStatus("Template exported to stream-template.json.");
  }

  async function handleExportClipboard() {
    const built = buildValidatedExportJson();
    if ("error" in built) {
      setExportStatus(built.error);
      return;
    }
    try {
      const bytes = await copyTemplateJsonToClipboard(built.json);
      setExportStatus(`Template copied to clipboard (${bytes} bytes).`);
    } catch (err) {
      setExportStatus(err instanceof Error ? err.message : "Clipboard copy failed.");
    }
  }

  function previewText(text: string) {
    setPasteJson(text);
    setConfirmNetwork(false);
    try {
      const result = importTemplateJson(text, {
        currentNetwork: APP_NETWORK_LABEL,
        maxBytes: TEMPLATE_JSON_MAX_BYTES,
      });
      setPreview(result);
      setImportStatus(result.networkMismatch
        ? "Import preview ready — confirm the network mismatch warning below before applying."
        : "Import preview ready. Review the diff below, then apply.");
    } catch (err) {
      setPreview(null);
      setImportStatus(err instanceof Error ? err.message : String(err));
    }
  }

  function handleFileImport(file: File) {
    setConfirmNetwork(false);
    if (file.size > TEMPLATE_JSON_MAX_BYTES) {
      setImportStatus(`File is ${file.size} bytes, over the ${TEMPLATE_JSON_MAX_BYTES}-byte cap.`);
      setPreview(null);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => previewText(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => {
      setPreview(null);
      setImportStatus("Failed to read the imported file.");
    };
    reader.readAsText(file);
  }

  function handleApplyImport() {
    if (!preview) return;
    if (preview.networkMismatch && !confirmNetwork) {
      setImportStatus("Confirm the network mismatch warning before applying the import.");
      return;
    }
    const { values } = preview;
    setToken(values.token);
    setDurationSeconds(values.durationSeconds);
    setMinDeposit(values.minDeposit);
    setMaxDeposit(values.maxDeposit);
    setCancelable(values.cancelable);
    setUseOracle(values.useOracle);
    setPreview(null);
    setConfirmNetwork(false);
    setPasteJson("");
    setImportStatus("Imported into the form. Review and run preflight — nothing is submitted yet.");
  }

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

      <div className="row">
        <h3>{t("templateJson.heading")}</h3>
        <p className="muted">{t("templateJson.description")}</p>
        <div className="row">
          <button type="button" onClick={handleExportDownload}>
            {t("templateJson.exportButton")}
          </button>
          <button type="button" onClick={handleExportClipboard}>
            {t("templateJson.copyButton")}
          </button>
          {exportStatus && <p className="muted" role="status">{exportStatus}</p>}
        </div>
        <label htmlFor={`${uid}-import-file`}>{t("templateJson.importFileLabel")}</label>
        <input
          id={`${uid}-import-file`}
          type="file"
          accept=".json"
          onChange={(event) => {
            const file = event.target instanceof HTMLInputElement
              ? event.target.files?.[0]
              : null;
            if (file) handleFileImport(file);
            event.target.value = "";
          }}
        />
        <label htmlFor={`${uid}-paste-json`}>{t("templateJson.pasteLabel")}</label>
        <textarea
          id={`${uid}-paste-json`}
          value={pasteJson}
          rows={3}
          style={{ width: "100%" }}
          onChange={(event) => setPasteJson(event.target.value)}
        />
        <div className="row">
          <button type="button" onClick={() => previewText(pasteJson)}>
            {t("templateJson.previewButton")}
          </button>
          {importStatus && <p className="muted" role="status">{importStatus}</p>}
        </div>
        {preview && (
          <div>
            <h4>{t("templateJson.previewHeading")}</h4>
            <table>
              <thead>
                <tr>
                  <th>{t("templateJson.colField")}</th>
                  <th>{t("templateJson.colCurrent")}</th>
                  <th>{t("templateJson.colImported")}</th>
                  <th>{t("templateJson.colChanged")}</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>{t("templateJson.fieldToken")}</td>
                  <td>{token}</td>
                  <td>{preview.values.token}</td>
                  <td>{preview.values.token !== token ? "yes" : "no"}</td>
                </tr>
                <tr>
                  <td>{t("templateJson.fieldDuration")}</td>
                  <td>{durationSeconds}</td>
                  <td>{preview.values.durationSeconds}</td>
                  <td>{preview.values.durationSeconds !== durationSeconds ? "yes" : "no"}</td>
                </tr>
                <tr>
                  <td>{t("templateJson.fieldMinDeposit")}</td>
                  <td>{minDeposit}</td>
                  <td>{preview.values.minDeposit}</td>
                  <td>{preview.values.minDeposit !== minDeposit ? "yes" : "no"}</td>
                </tr>
                <tr>
                  <td>{t("templateJson.fieldMaxDeposit")}</td>
                  <td>{maxDeposit}</td>
                  <td>{preview.values.maxDeposit}</td>
                  <td>{preview.values.maxDeposit !== maxDeposit ? "yes" : "no"}</td>
                </tr>
                <tr>
                  <td>{t("templateJson.fieldCancelable")}</td>
                  <td>{String(cancelable)}</td>
                  <td>{String(preview.values.cancelable)}</td>
                  <td>{String(preview.values.cancelable) !== String(cancelable) ? "yes" : "no"}</td>
                </tr>
                <tr>
                  <td>{t("templateJson.fieldUseOracle")}</td>
                  <td>{String(useOracle)}</td>
                  <td>{String(preview.values.useOracle)}</td>
                  <td>{String(preview.values.useOracle) !== String(useOracle) ? "yes" : "no"}</td>
                </tr>
              </tbody>
            </table>
            <p className="muted">
              {t("templateJson.metadataNote", {
                id: preview.values.id,
                version: preview.values.version,
              })}
            </p>
            {preview.warnings.length > 0 && (
              <ul>
                {preview.warnings.map((w, i) => (
                  <li key={i} className="muted" role="warning">
                    {w}
                  </li>
                ))}
              </ul>
            )}
            {preview.networkMismatch && (
              <label>
                <input
                  type="checkbox"
                  checked={confirmNetwork}
                  onChange={(event) => setConfirmNetwork(event.target.checked)}
                />{" "}
                {t("templateJson.confirmNetwork")}
              </label>
            )}
            <div className="row">
              <button
                type="button"
                onClick={handleApplyImport}
                disabled={preview.networkMismatch && !confirmNetwork}
              >
                {t("templateJson.applyButton")}
              </button>
              <button
                type="button"
                onClick={() => { setPreview(null); setConfirmNetwork(false); setImportStatus("Import discarded."); }}
              >
                {t("templateJson.discardButton")}
              </button>
            </div>
          </div>
        )}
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
