"use client";

import React, { useEffect, useRef, useState } from "react";
import { useT } from "../lib/i18n/provider";
import {
  exportTravelRulePacket,
  importTravelRulePacket,
  shouldCollectTravelRuleData,
  TRAVEL_RULE_CHANNEL_NOTICE,
  TRAVEL_RULE_SCHEMA_VERSION,
  validateTravelRulePacket,
  type TravelRuleFieldError,
  type TravelRulePacket,
  type TravelRuleThresholdConfig,
} from "../lib/travel-rule";

export interface TravelRulePanelProps {
  defaultStreamId?: string;
  defaultTxHash?: string;
  defaultAssetCode?: string;
  defaultAmount?: string;
}

export default function TravelRulePanel({
  defaultStreamId = "",
  defaultTxHash = "",
  defaultAssetCode = "",
  defaultAmount = "",
}: TravelRulePanelProps) {
  const t = useT();
  // Data minimization: disabled by default; fields are not collected until operator enables.
  const [enabled, setEnabled] = useState(false);
  const [thresholdAmount, setThresholdAmount] = useState("1000");
  const [thresholdCurrency, setThresholdCurrency] = useState("USD");

  const [streamId, setStreamId] = useState(defaultStreamId);
  const [txHash, setTxHash] = useState(defaultTxHash);
  const [assetCode, setAssetCode] = useState(defaultAssetCode);
  const [amount, setAmount] = useState(defaultAmount);

  // The stream page passes real stream data that may arrive after first
  // render (asset metadata / balance reads). Follow those defaults until
  // the operator edits a field by hand; manual edits are never overwritten.
  const referenceEditedRef = useRef(false);
  useEffect(() => {
    if (referenceEditedRef.current) return;
    void Promise.resolve().then(() => {
      if (referenceEditedRef.current) return;
      setStreamId(defaultStreamId);
      setAssetCode(defaultAssetCode);
      setAmount(defaultAmount);
    });
  }, [defaultStreamId, defaultAssetCode, defaultAmount]);

  const [origName, setOrigName] = useState("");
  const [origAccount, setOrigAccount] = useState("");
  const [origInstitution, setOrigInstitution] = useState("");
  const [origCountry, setOrigCountry] = useState("");

  const [beneName, setBeneName] = useState("");
  const [beneAccount, setBeneAccount] = useState("");
  const [beneInstitution, setBeneInstitution] = useState("");
  const [beneCountry, setBeneCountry] = useState("");

  const [errors, setErrors] = useState<TravelRuleFieldError[]>([]);
  const [exportedJson, setExportedJson] = useState("");
  const [importText, setImportText] = useState("");
  const [statusMessage, setStatusMessage] = useState("");

  const thresholdConfig: TravelRuleThresholdConfig = {
    enabled,
    threshold_amount: thresholdAmount.trim() || "0",
    threshold_currency: thresholdCurrency.trim() || undefined,
  };

  const thresholdTriggered = enabled
    ? shouldCollectTravelRuleData(amount.trim() || "0", thresholdConfig)
    : false;

  function handleBuildAndExport() {
    setErrors([]);
    setStatusMessage("");
    const candidate: TravelRulePacket = {
      schema_version: TRAVEL_RULE_SCHEMA_VERSION,
      packet_id: `trp_${Date.now()}`,
      created_at: new Date().toISOString(),
      reference: {
        stream_id: streamId.trim(),
        tx_hash: txHash.trim(),
        asset_code: assetCode.trim(),
        amount: amount.trim(),
      },
      originator: {
        name: origName.trim(),
        account_number: origAccount.trim(),
        ...(origInstitution.trim() ? { institution_name: origInstitution.trim() } : {}),
        ...(origCountry.trim() ? { country: origCountry.trim().toUpperCase() } : {}),
      },
      beneficiary: {
        name: beneName.trim(),
        account_number: beneAccount.trim(),
        ...(beneInstitution.trim() ? { institution_name: beneInstitution.trim() } : {}),
        ...(beneCountry.trim() ? { country: beneCountry.trim().toUpperCase() } : {}),
      },
      operator_threshold: {
        threshold_amount: thresholdConfig.threshold_amount,
        ...(thresholdConfig.threshold_currency
          ? { threshold_currency: thresholdConfig.threshold_currency }
          : {}),
        triggered: thresholdTriggered,
      },
      channel_notice: TRAVEL_RULE_CHANNEL_NOTICE,
    };

    const result = validateTravelRulePacket(candidate);
    if (!result.valid) {
      setErrors(result.errors);
      setStatusMessage("Validation failed. Fix the highlighted fields.");
      return;
    }

    const json = exportTravelRulePacket(result.packet);
    setExportedJson(json);
    setStatusMessage("Packet validated and exported. Transmit only over an encrypted operator channel.");
  }

  function handleImport() {
    setErrors([]);
    setStatusMessage("");
    const result = importTravelRulePacket(importText);
    if (!result.valid) {
      setErrors(result.errors);
      setStatusMessage("Import rejected.");
      return;
    }
    const p = result.packet;
    referenceEditedRef.current = true;
    setEnabled(true);
    setStreamId(p.reference.stream_id);
    setTxHash(p.reference.tx_hash);
    setAssetCode(p.reference.asset_code);
    setAmount(p.reference.amount);
    setOrigName(p.originator.name);
    setOrigAccount(p.originator.account_number);
    setOrigInstitution(p.originator.institution_name ?? "");
    setOrigCountry(p.originator.country ?? "");
    setBeneName(p.beneficiary.name);
    setBeneAccount(p.beneficiary.account_number);
    setBeneInstitution(p.beneficiary.institution_name ?? "");
    setBeneCountry(p.beneficiary.country ?? "");
    if (p.operator_threshold) {
      setThresholdAmount(p.operator_threshold.threshold_amount);
      setThresholdCurrency(p.operator_threshold.threshold_currency ?? "");
    }
    setExportedJson(JSON.stringify(p, null, 2));
    setStatusMessage(`Imported packet ${p.packet_id} (schema v${p.schema_version}).`);
  }

  return (
    <section className="card" aria-labelledby="travel-rule-title">
      <h2 id="travel-rule-title">{t("travel.title")}</h2>
      <p className="muted" role="note">
        {TRAVEL_RULE_CHANNEL_NOTICE}
      </p>

      <label style={{ display: "flex", alignItems: "center", gap: "0.5rem", margin: "1rem 0" }}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        {t("travel.enable")}
      </label>

      {!enabled ? (
        <p className="muted">
          {t("travel.disabled")}
        </p>
      ) : (
        <div style={{ display: "grid", gap: "1rem" }}>
          <fieldset>
            <legend>{t("travel.thresholdLegend")}</legend>
            <div className="row" style={{ gap: "0.75rem", flexWrap: "wrap" }}>
              <label>
                {t("travel.thresholdAmount")}
                <input
                  value={thresholdAmount}
                  onChange={(e) => setThresholdAmount(e.target.value)}
                />
              </label>
              <label>
                {t("travel.currencyLabel")}
                <input
                  value={thresholdCurrency}
                  onChange={(e) => setThresholdCurrency(e.target.value)}
                />
              </label>
              <span>
                {t("travel.status", {
                  status: thresholdTriggered ? t("travel.statusReached") : t("travel.statusBelow"),
                })}
              </span>
            </div>
          </fieldset>

          <fieldset>
            <legend>{t("travel.streamRefLegend")}</legend>
            <div className="row" style={{ gap: "0.75rem", flexWrap: "wrap" }}>
              <label>
                {t("travel.streamId")}
                <input value={streamId} onChange={(e) => { referenceEditedRef.current = true; setStreamId(e.target.value); }} />
              </label>
              <label>
                {t("travel.txHash")}
                <input value={txHash} onChange={(e) => setTxHash(e.target.value)} />
              </label>
              <label>
                {t("travel.assetCode")}
                <input value={assetCode} onChange={(e) => { referenceEditedRef.current = true; setAssetCode(e.target.value); }} />
              </label>
              <label>
                {t("travel.amount")}
                <input value={amount} onChange={(e) => { referenceEditedRef.current = true; setAmount(e.target.value); }} />
              </label>
            </div>
          </fieldset>

          <fieldset>
            <legend>{t("travel.originatorLegend")}</legend>
            <div className="row" style={{ gap: "0.75rem", flexWrap: "wrap" }}>
              <label>
                {t("travel.name")}
                <input value={origName} onChange={(e) => setOrigName(e.target.value)} />
              </label>
              <label>
                {t("travel.accountNumber")}
                <input value={origAccount} onChange={(e) => setOrigAccount(e.target.value)} />
              </label>
              <label>
                {t("travel.institution")}
                <input value={origInstitution} onChange={(e) => setOrigInstitution(e.target.value)} />
              </label>
              <label>
                {t("travel.country")}
                <input value={origCountry} maxLength={2} onChange={(e) => setOrigCountry(e.target.value)} />
              </label>
            </div>
          </fieldset>

          <fieldset>
            <legend>{t("travel.beneficiaryLegend")}</legend>
            <div className="row" style={{ gap: "0.75rem", flexWrap: "wrap" }}>
              <label>
                {t("travel.name")}
                <input value={beneName} onChange={(e) => setBeneName(e.target.value)} />
              </label>
              <label>
                {t("travel.accountNumber")}
                <input value={beneAccount} onChange={(e) => setBeneAccount(e.target.value)} />
              </label>
              <label>
                {t("travel.institution")}
                <input value={beneInstitution} onChange={(e) => setBeneInstitution(e.target.value)} />
              </label>
              <label>
                {t("travel.country")}
                <input value={beneCountry} maxLength={2} onChange={(e) => setBeneCountry(e.target.value)} />
              </label>
            </div>
          </fieldset>

          <div className="row" style={{ gap: "0.75rem" }}>
            <button type="button" onClick={handleBuildAndExport}>
              {t("travel.validateExport")}
            </button>
          </div>

          {exportedJson && (
            <div>
              <label>
                {t("travel.exportedPacket")}
                <textarea readOnly rows={10} value={exportedJson} style={{ width: "100%" }} />
              </label>
            </div>
          )}

          <div>
            <label>
                {t("travel.importPacket")}
              <textarea
                rows={6}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                style={{ width: "100%" }}
              />
            </label>
            <button type="button" onClick={handleImport}>
              {t("travel.importValidate")}
            </button>
          </div>
        </div>
      )}

      {statusMessage && <p role="status">{statusMessage}</p>}
      {errors.length > 0 && (
        <ul role="alert">
          {errors.map((err, idx) => (
            <li key={`${err.path}-${idx}`}>
              <code>{err.path || "packet"}</code>: {err.message}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
