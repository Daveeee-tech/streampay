"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  APP_NETWORK_LABEL,
  PUBLIC_PASSPHRASE,
  TESTNET_PASSPHRASE,
} from "@/lib/network";
import { useLocale } from "@/lib/i18n/provider";
import {
  buildPayslipRequestPayload,
  canonicalPayslipRequestMessage,
  fetchPayslip,
  type PayslipRole,
} from "@/lib/payslip-client";
import {
  downloadPayslipFile,
  type PayslipDownloadFormat,
} from "@/lib/payslip-download";

/**
 * Period payslip download (issue #783), wired to the indexer endpoint.
 *
 * The connected wallet signs the exact request with Freighter
 * `signMessage` (SEP-53) — as the employee for their own payslip, or as
 * the employer sender for its run — and the indexer generates the document
 * from journal history only after verifying that signature. If the indexer
 * refuses (unfinished period, history it cannot model, no matching
 * streams) the refusal is shown verbatim; this panel never fabricates a
 * payslip locally. The roster id is a label bound into the signed request
 * and the document hash; the indexer holds no roster to verify it against.
 */

const NETWORK_PASSPHRASE =
  APP_NETWORK_LABEL === "public" ? PUBLIC_PASSPHRASE : TESTNET_PASSPHRASE;

const ADDRESS_PATTERN = /^[GC][A-Z2-7]{55}$/;

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Previous calendar month (UTC) — the period a payslip usually covers. */
function previousMonth(): { start: string; end: string } {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { start: isoDate(start), end: isoDate(end) };
}

async function signWithFreighter(message: string, address: string): Promise<string> {
  const { signMessage } = await import("@stellar/freighter-api");
  const res = await signMessage(message, {
    address,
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

export default function PayslipPanel({ address }: { address: string }) {
  const { t } = useLocale();
  const baseId = useId();
  const [role, setRole] = useState<PayslipRole>("employee");
  const [counterparty, setCounterparty] = useState("");
  const [rosterId, setRosterId] = useState("");
  const [period, setPeriod] = useState(previousMonth);
  const [format, setFormat] = useState<PayslipDownloadFormat>("html");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);

  useEffect(() => () => active.current?.abort(), []);

  async function download() {
    const other = counterparty.trim();
    const roster = rosterId.trim();
    const periodStart = Math.floor(Date.parse(`${period.start}T00:00:00Z`) / 1000);
    const periodEnd = Math.floor(Date.parse(`${period.end}T00:00:00Z`) / 1000);
    if (!ADDRESS_PATTERN.test(other)) {
      setError(t("payslip.errorCounterparty"));
      return;
    }
    if (other === address) {
      setError(t("payslip.errorSameWallet"));
      return;
    }
    if (!roster) {
      setError(t("payslip.errorRoster"));
      return;
    }
    if (
      !Number.isFinite(periodStart) ||
      !Number.isFinite(periodEnd) ||
      periodEnd <= periodStart ||
      periodEnd > Math.floor(Date.now() / 1000)
    ) {
      setError(t("payslip.errorPeriod"));
      return;
    }

    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    setStatus(t("payslip.signing"));
    try {
      const payload = buildPayslipRequestPayload({
        networkPassphrase: NETWORK_PASSPHRASE,
        role,
        requester: address,
        employeeWallet: role === "employee" ? address : other,
        employerSender: role === "employer" ? address : other,
        rosterId: roster,
        periodStart,
        periodEnd,
        format,
      });
      const signature = await signWithFreighter(
        canonicalPayslipRequestMessage(payload),
        address,
      );
      setStatus(t("payslip.fetching"));
      const payslip = await fetchPayslip(payload, signature, controller.signal);
      const result = await downloadPayslipFile(
        payslip.content,
        format,
        payslip.filename,
        controller.signal,
      );
      setStatus(t("payslip.done", { filename: result.filename }));
    } catch (cause) {
      if (controller.signal.aborted) {
        setStatus(t("payslip.cancelled"));
      } else {
        setError(cause instanceof Error ? cause.message : t("payslip.failed"));
        setStatus("");
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section className="card" aria-labelledby={`${baseId}-title`}>
      <h2 id={`${baseId}-title`}>{t("payslip.title")}</h2>
      <p className="muted">{t("payslip.body")}</p>
      <div className="row" style={{ flexWrap: "wrap", alignItems: "end" }}>
        <label>
          {t("payslip.role")}
          <select
            value={role}
            onChange={(event) => setRole(event.target.value as PayslipRole)}
            disabled={busy}
          >
            <option value="employee">{t("payslip.roleEmployee")}</option>
            <option value="employer">{t("payslip.roleEmployer")}</option>
          </select>
        </label>
        <label>
          {role === "employee" ? t("payslip.employerSender") : t("payslip.employeeWallet")}
          <input
            type="text"
            value={counterparty}
            onChange={(event) => setCounterparty(event.target.value)}
            maxLength={56}
            disabled={busy}
            aria-label={role === "employee" ? t("payslip.employerSender") : t("payslip.employeeWallet")}
          />
        </label>
        <label>
          {t("payslip.roster")}
          <input
            type="text"
            value={rosterId}
            onChange={(event) => setRosterId(event.target.value)}
            maxLength={128}
            disabled={busy}
            aria-label={t("payslip.roster")}
          />
        </label>
        <label>
          {t("payslip.periodStart")}
          <input
            type="date"
            value={period.start}
            onChange={(event) => setPeriod({ ...period, start: event.target.value })}
            disabled={busy}
            aria-label={t("payslip.periodStart")}
          />
        </label>
        <label>
          {t("payslip.periodEnd")}
          <input
            type="date"
            value={period.end}
            onChange={(event) => setPeriod({ ...period, end: event.target.value })}
            disabled={busy}
            aria-label={t("payslip.periodEnd")}
          />
        </label>
        <label>
          {t("payslip.format")}
          <select
            value={format}
            onChange={(event) => setFormat(event.target.value as PayslipDownloadFormat)}
            disabled={busy}
          >
            <option value="html">{"HTML"}</option>
            <option value="json">{"JSON"}</option>
            <option value="csv">{"CSV"}</option>
          </select>
        </label>
        <button type="button" onClick={() => void download()} disabled={busy}>
          {t("payslip.download")}
        </button>
      </div>
      {status ? <p role="status">{status}</p> : null}
      {error ? (
        <p role="alert" className="err">
          {error}
        </p>
      ) : null}
    </section>
  );
}
