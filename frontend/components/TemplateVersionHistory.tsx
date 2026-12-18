"use client";

import { useEffect, useState } from "react";
import { formatAmount } from "@/lib/format";
import type { TemplateVersionHistoryEntry } from "@/lib/stellar-read";
import { fetchAssetMeta } from "@/lib/stellar";

type History = {
  latestVersion: number;
  entries: TemplateVersionHistoryEntry[];
  gaps: number[];
};

function duration(value: string) {
  if (!/^\d+$/.test(value)) return "Unavailable";
  const seconds = BigInt(value);
  const days = seconds / 86400n;
  const hours = (seconds % 86400n) / 3600n;
  const minutes = (seconds % 3600n) / 60n;
  const remainder = seconds % 60n;
  return [
    days ? `${days}d` : null,
    hours ? `${hours}h` : null,
    minutes ? `${minutes}m` : null,
    remainder ? `${remainder}s` : null,
  ].filter(Boolean).join(" ") || "0s";
}

function createdAt(value: string) {
  if (!/^\d+$/.test(value)) return "Unavailable";
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 0) return "Unavailable";
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? "Unavailable" : date.toLocaleString();
}

const fields: [keyof TemplateVersionHistoryEntry, string][] = [
  ["token", "Token"],
  ["durationSeconds", "Duration"],
  ["cancelable", "Cancelable"],
  ["useOracle", "Oracle"],
  ["minDeposit", "Minimum deposit"],
  ["maxDeposit", "Maximum deposit"],
  ["createdAt", "Created at"],
];

export default function TemplateVersionHistory({ history }: { history: History }) {
  const [meta, setMeta] = useState<Record<string, { code: string; decimals: number }>>({});

  useEffect(() => {
    let live = true;
    const tokens = [...new Set(history.entries.map((entry) => entry.token))];
    Promise.all(tokens.map(async (token) => {
      try {
        return [token, await fetchAssetMeta(token)] as const;
      } catch {
        return [token, null] as const;
      }
    })).then((rows) => {
      if (live) setMeta(Object.fromEntries(rows.filter((row) => row[1] !== null)));
    });
    return () => { live = false; };
  }, [history.entries]);

  const label = (entry: TemplateVersionHistoryEntry, key: keyof TemplateVersionHistoryEntry) => {
    const value = entry[key];
    if (key === "durationSeconds") return duration(String(value));
    if (key === "createdAt") return createdAt(String(value));
    if (key === "minDeposit" || key === "maxDeposit") {
      const asset = meta[entry.token];
      return asset
        ? `${formatAmount(String(value), asset.decimals)} ${asset.code}`
        : `${String(value)} smallest units`;
    }
    return String(value);
  };

  return (
    <section aria-label="Template version history">
      <p>
        Latest version: {history.latestVersion || "Unavailable"}.
        Showing {history.entries.length} readable version(s), newest first.
      </p>
      {history.gaps.length > 0 && (
        <p role="alert">
          Missing or unreadable versions: {history.gaps.join(", ")}.
          Comparisons are only made between directly consecutive readable versions.
        </p>
      )}
      {history.entries.length === 0 ? (
        <p>No readable versions were returned. Check the Soroban RPC and retry.</p>
      ) : (
        <ol>
          {history.entries.map((entry, index) => {
            const previous = history.entries[index + 1];
            const consecutive = previous && previous.version === entry.version - 1;
            const changes = consecutive
              ? fields.filter(([key]) => entry[key] !== previous[key])
              : [];

            return (
              <li key={entry.version}>
                <h2>Version {entry.version}</h2>
                <p>Created at: {createdAt(entry.createdAt)}</p>
                {!previous && entry.version === 1 ? (
                  <p>This is the first version; no earlier versions exist.</p>
                ) : !previous ? (
                  <p role="note">The preceding version is outside the loaded history window.</p>
                ) : !consecutive ? (
                  <p role="note">
                    Cannot compare with version {previous.version}: an intermediate version is missing.
                  </p>
                ) : changes.length === 0 ? (
                  <p>No parameter changes.</p>
                ) : (
                  <ul>
                    {changes.map(([key, name]) => (
                      <li key={key}>
                        <strong>{name}:</strong> {label(previous, key)} → {label(entry, key)}
                        {key === "token" ? " (asset changed; amounts use each version's own asset)" : ""}
                      </li>
                    ))}
                  </ul>
                )}
                <details>
                  <summary>All parameters</summary>
                  <dl>
                    {fields.map(([key, name]) => (
                      <div key={key}>
                        <dt>{name}</dt>
                        <dd>{label(entry, key)}</dd>
                      </div>
                    ))}
                  </dl>
                </details>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
