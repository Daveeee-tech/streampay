"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type {
  PublicListingView,
  RateBucket,
  DurationBucket,
  ListingStatus,
} from "@/lib/discovery/types";
import { fetchDiscoveryListings } from "@/lib/discovery/client";
import { useT } from "@/lib/i18n/provider";
import EmptyState from "@/components/EmptyState";

type RateBucketKey =
  | "listings.rateMicro" | "listings.rateLow" | "listings.rateMedium"
  | "listings.rateHigh" | "listings.rateWhale";
const RATE_BUCKET_LABELS: Record<RateBucket, RateBucketKey> = {
  RATE_MICRO: "listings.rateMicro",
  RATE_LOW: "listings.rateLow",
  RATE_MEDIUM: "listings.rateMedium",
  RATE_HIGH: "listings.rateHigh",
  RATE_WHALE: "listings.rateWhale",
};

type DurationBucketKey =
  | "listings.durFlash" | "listings.durWeek" | "listings.durMonth"
  | "listings.durQuarter" | "listings.durLong";
const DURATION_BUCKET_LABELS: Record<DurationBucket, DurationBucketKey> = {
  DUR_FLASH: "listings.durFlash",
  DUR_WEEK: "listings.durWeek",
  DUR_MONTH: "listings.durMonth",
  DUR_QUARTER: "listings.durQuarter",
  DUR_LONG: "listings.durLong",
};

export default function DiscoveryBrowsePage() {
  const t = useT();
  const [listings, setListings] = useState<PublicListingView[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [page, setPage] = useState<number>(1);
  const [kThreshold, setKThreshold] = useState<number>(3);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");

  // Filters
  const [assetFilter, setAssetFilter] = useState<string>("");
  const [rateFilter, setRateFilter] = useState<string>("");
  const [durationFilter, setDurationFilter] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [includeLowAnonymity, setIncludeLowAnonymity] = useState<boolean>(false);

  // Verification modal
  const [selectedListing, setSelectedListing] = useState<PublicListingView | null>(null);
  const [refreshKey, setRefreshKey] = useState<number>(0);

  useEffect(() => {
    let ignore = false;

    async function loadData() {
      try {
        const data = await fetchDiscoveryListings({
          asset: assetFilter.trim() || undefined,
          rateBucket: (rateFilter as RateBucket) || undefined,
          durationBucket: (durationFilter as DurationBucket) || undefined,
          status: (statusFilter as ListingStatus) || undefined,
          includeLowAnonymity,
          page,
          limit: 15,
        });
        if (!ignore) {
          setListings(data.listings);
          setTotal(data.total);
          setKThreshold(data.kThreshold);
          setError("");
          setLoading(false);
        }
      } catch (err: unknown) {
        if (!ignore) {
          const message = err instanceof Error ? err.message : String(err);
          setError(message);
          setLoading(false);
        }
      }
    }

    void loadData();
    return () => {
      ignore = true;
    };
  }, [assetFilter, rateFilter, durationFilter, statusFilter, includeLowAnonymity, page, refreshKey]);

  const maxPages = Math.max(1, Math.ceil(total / 15));

  return (
    <main className="wrap">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap" }}>
        <div>
          <p className="kicker mono" style={{ margin: "0 0 4px", color: "var(--accent)" }}>
            {t("listings.kicker")}</p>
          <h1>{t("listings.title")}</h1>
        </div>
        <Link href="/" style={{ color: "var(--accent2)", fontSize: "14px" }}>
          {t("listings.backToApp")}</Link>
      </div>

      <p className="muted" style={{ margin: "4px 0 20px" }}>
        {t("listings.introBefore")}{kThreshold}{t("listings.introAfter")}</p>

      {/* Filter Bar */}
      <section className="card" style={{ marginBottom: "20px" }}>
        <div style={{ fontSize: "12px", textTransform: "uppercase", color: "var(--muted)", marginBottom: "10px" }}>
          {t("listings.filterTitle")}</div>
        <div className="row">
          <div>
            <label htmlFor="filter-asset">{t("listings.asset")}</label>
            <input
              id="filter-asset"
              type="text"
              placeholder={t("listings.assetPlaceholder")}
              value={assetFilter}
              onChange={(e) => {
                setAssetFilter(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <div>
            <label htmlFor="filter-rate">{t("listings.rateBand")}</label>
            <select
              id="filter-rate"
              value={rateFilter}
              onChange={(e) => {
                setRateFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">{t("listings.allRates")}</option>
              {Object.entries(RATE_BUCKET_LABELS).map(([key, label]) => (
                <option key={key} value={key}>
                  {t(label)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="filter-duration">{t("listings.durationBand")}</label>
            <select
              id="filter-duration"
              value={durationFilter}
              onChange={(e) => {
                setDurationFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">{t("listings.allDurations")}</option>
              {Object.entries(DURATION_BUCKET_LABELS).map(([key, label]) => (
                <option key={key} value={key}>
                  {t(label)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="filter-status">{t("listings.status")}</label>
            <select
              id="filter-status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="">{t("listings.allStatuses")}</option>
              <option value="Active">{t("listings.active")}</option>
              <option value="Completed">{t("listings.completed")}</option>
            </select>
          </div>
        </div>

        <div style={{ marginTop: "14px", display: "flex", alignItems: "center", gap: "8px" }}>
          <input
            id="toggle-low-anonymity"
            type="checkbox"
            checked={includeLowAnonymity}
            onChange={(e) => {
              setIncludeLowAnonymity(e.target.checked);
              setPage(1);
            }}
          />
          <label htmlFor="toggle-low-anonymity" style={{ margin: 0, textTransform: "none", cursor: "pointer" }}>
            {t("listings.lowAnonymityToggleBefore")}{" "}{kThreshold} {t("listings.lowAnonymityToggleAfter")}</label>
        </div>
      </section>

      {/* Results View */}
      {loading ? (
        <div className="card" style={{ textAlign: "center", padding: "40px" }}>
          <div className="mono" style={{ color: "var(--accent)" }}>{t("listings.loading")}</div>
        </div>
      ) : error ? (
        <div className="card" style={{ borderColor: "var(--red)" }}>
          <p className="err">{error}</p>
          <button type="button" onClick={() => { setLoading(true); setRefreshKey((k) => k + 1); }}>
            {t("listings.retry")}</button>
        </div>
      ) : listings.length === 0 ? (
        <div className="card" style={{ textAlign: "center", padding: "40px" }}>
          <EmptyState
            headingLevel={2}
            title={t("empty.listings.title")}
            body={t("empty.listings.body")}
            action={{ href: "/", label: t("empty.listings.action") }}
          />
        </div>
      ) : (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
            <span className="muted" style={{ fontSize: "13px" }}>
              {t("listings.showing")}{" "}{listings.length} {t("listings.of")}{" "}{total} {t("listings.verifiedListings")}</span>
            <span className="muted" style={{ fontSize: "13px" }}>
              {t("listings.kThreshold")}{" "}<strong>{t("listings.kAtLeast")}{" "}{kThreshold}</strong>
            </span>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {listings.map((l) => (
              <div
                key={l.listingId}
                className="card"
                style={{
                  margin: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: "10px",
                  borderColor: l.anonymityFlag === "low" ? "var(--status-warning-border)" : "var(--line)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "8px" }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span className="mono" style={{ fontSize: "12px", color: "var(--muted)" }}>
                        {t("listings.idLabel")}{" "}{l.listingId.slice(0, 8)}…
                      </span>
                      <span
                        className={`status-badge ${
                          l.status === "Active" ? "status-active" : "status-completed"
                        }`}
                      >
                        {l.status === "Active" ? t("listings.active") : t("listings.completed")}
                      </span>
                      {l.anonymityFlag === "low" ? (
                        <span
                          className="status-badge"
                          style={{ background: "var(--status-warning-subtle)", color: "var(--status-warning)", border: "1px solid var(--status-warning-border)" }}
                          title={t("listings.lowAnonymityTitle")}
                        >
                          {t("listings.lowAnonymity")}{l.anonymitySetSize})
                        </span>
                      ) : (
                        <span
                          className="status-badge"
                          style={{ background: "var(--status-success-subtle)", color: "var(--status-success)", border: "1px solid var(--status-success-border)" }}
                        >
                          ✓ {l.anonymitySetSize}{t("listings.anonymousSuffix")}</span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setSelectedListing(l)}
                    style={{
                      margin: 0,
                      padding: "5px 12px",
                      fontSize: "12px",
                      background: "transparent",
                      border: "1px solid var(--accent)",
                      color: "var(--accent)",
                    }}
                  >
                    {t("listings.verifyOnChain")}</button>
                </div>

                <div className="row" style={{ marginTop: "4px" }}>
                  <div>
                    <div style={{ fontSize: "11px", textTransform: "uppercase", color: "var(--muted)" }}>{t("listings.tokenAsset")}</div>
                    <div className="mono" style={{ fontSize: "13px", wordBreak: "break-all" }}>
                      {l.asset}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: "11px", textTransform: "uppercase", color: "var(--muted)" }}>{t("listings.rateBand")}</div>
                    <div style={{ fontSize: "13px", fontWeight: 600, color: "var(--accent2)" }}>
                      {t(RATE_BUCKET_LABELS[l.rateBucket])}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: "11px", textTransform: "uppercase", color: "var(--muted)" }}>{t("listings.durationBand")}</div>
                    <div style={{ fontSize: "13px", fontWeight: 600 }}>
                      {t(DURATION_BUCKET_LABELS[l.durationBucket])}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: "11px", textTransform: "uppercase", color: "var(--muted)" }}>{t("listings.listedDate")}</div>
                    <div className="mono" style={{ fontSize: "13px" }}>
                      {l.listedDay}
                    </div>
                  </div>
                </div>

                {/* Identity disclosure banner */}
                <div style={{ fontSize: "12px", borderTop: "1px solid var(--line)", paddingTop: "8px", display: "flex", justifyContent: "space-between" }}>
                  {l.sender && l.recipient ? (
                    <span style={{ color: "var(--accent)" }}>
                      {t("listings.mutualDisclosure")}{" "}<code className="mono">{l.sender.slice(0, 6)}…{l.sender.slice(-4)}</code> {t("listings.toRecipient")}{" "}<code className="mono">{l.recipient.slice(0, 6)}…{l.recipient.slice(-4)}</code>
                    </span>
                  ) : (
                    <span style={{ color: "var(--muted)" }}>
                      {t("listings.addressesPrivate")}</span>
                  )}
                  <span className="mono" style={{ color: "var(--muted)" }}>
                    {t("listings.hmac")}{" "}{l.verificationHash.slice(0, 10)}…
                  </span>
                </div>
              </div>
            ))}
          </div>

          {/* Pagination */}
          {maxPages > 1 && (
            <div style={{ display: "flex", justifyContent: "center", gap: "12px", marginTop: "24px" }}>
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                style={{ background: "var(--panel)", border: "1px solid var(--line)", color: "var(--text)" }}
              >
                {t("listings.previous")}</button>
              <span style={{ alignSelf: "center", fontSize: "13px" }}>
                {t("listings.page")}{" "}{page} {t("listings.of")}{" "}{maxPages}
              </span>
              <button
                type="button"
                disabled={page >= maxPages}
                onClick={() => setPage((p) => Math.min(maxPages, p + 1))}
                style={{ background: "var(--panel)", border: "1px solid var(--line)", color: "var(--text)" }}
              >
                {t("listings.next")}</button>
            </div>
          )}
        </>
      )}

      {/* Verification Deep-Link Modal */}
      {selectedListing && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "var(--surface-scrim)",
            backdropFilter: "blur(4px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
            padding: "16px",
          }}
        >
          <div className="card" style={{ maxWidth: "600px", width: "100%" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h2 style={{ margin: 0, fontSize: "20px" }}>{t("listings.attestationTitle")}</h2>
              <button
                onClick={() => setSelectedListing(null)}
                style={{ background: "transparent", color: "var(--muted)", fontSize: "18px", padding: "4px 8px", margin: 0 }}
              >
                ✕
              </button>
            </div>

            <p className="muted" style={{ margin: "12px 0 16px" }}>
              {t("listings.attestationBody")}</p>

            <table style={{ marginBottom: "16px" }}>
              <tbody>
                <tr>
                  <th style={{ width: "160px" }}>{t("listings.listingUuid")}</th>
                  <td className="mono">{selectedListing.listingId}</td>
                </tr>
                <tr>
                  <th>{t("listings.tokenAsset")}</th>
                  <td className="mono">{selectedListing.asset}</td>
                </tr>
                <tr>
                  <th>{t("listings.rateBandShort")}</th>
                  <td>{t(RATE_BUCKET_LABELS[selectedListing.rateBucket])}</td>
                </tr>
                <tr>
                  <th>{t("listings.durationBand")}</th>
                  <td>{t(DURATION_BUCKET_LABELS[selectedListing.durationBucket])}</td>
                </tr>
                <tr>
                  <th>{t("listings.blindHash")}</th>
                  <td className="mono" style={{ wordBreak: "break-all", color: "var(--accent2)" }}>
                    {selectedListing.verificationHash}
                  </td>
                </tr>
                <tr>
                  <th>{t("listings.privacyStatus")}</th>
                  <td>
                    {selectedListing.sender && selectedListing.recipient ? (
                      <span style={{ color: "var(--accent)" }}>
                        {t("listings.bothDisclosed")}</span>
                    ) : (
                      <span style={{ color: "var(--green)" }}>
                        {t("listings.zeroDisclosure")}</span>
                    )}
                  </td>
                </tr>
              </tbody>
            </table>

            {selectedListing.sender && selectedListing.recipient ? (
              <div style={{ marginBottom: "16px", padding: "12px", background: "var(--surface-inset)", borderRadius: "8px" }}>
                <div style={{ fontSize: "12px", color: "var(--muted)", marginBottom: "4px" }}>
                  {t("listings.explorerLinks")}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  <a
                    href={`https://stellar.expert/explorer/testnet/account/${selectedListing.sender}`}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: "var(--accent2)", fontSize: "13px" }}
                  >
                    {t("listings.viewSender")}</a>
                  <a
                    href={`https://stellar.expert/explorer/testnet/account/${selectedListing.recipient}`}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: "var(--accent2)", fontSize: "13px" }}
                  >
                    {t("listings.viewRecipient")}</a>
                </div>
              </div>
            ) : (
              <div
                style={{
                  marginBottom: "16px",
                  padding: "12px",
                  background: "var(--status-success-subtle)",
                  border: "1px solid var(--status-success-border)",
                  borderRadius: "8px",
                  fontSize: "13px",
                  color: "var(--text)",
                }}
              >
                🔒 <strong>{t("listings.privacyActive")}</strong>{t("listings.privacyActiveBody")}</div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => setSelectedListing(null)}
                style={{ background: "var(--panel)", border: "1px solid var(--line)", color: "var(--text)" }}
              >
                {t("listings.close")}</button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
