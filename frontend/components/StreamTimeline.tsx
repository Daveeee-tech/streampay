"use client";

/**
 * Stream detail timeline (#840): lifecycle events, accrual segments, and
 * settlement history from the indexer replay surface
 * (`/api/stream-history`), with running totals and tx links.
 *
 * Data honesty: freshness is a real synced-vs-tip check (indexer health
 * `lastLedger` vs chain tip, via the history route); when either side is
 * unknown the badge says so instead of claiming live. Indexer-down or
 * zero events renders a labelled contract-read snapshot instead of
 * fabricated/empty history, and a history that cannot be paged to the end
 * is flagged truncated, never silently capped. Long histories paginate
 * (50/page).
 */

import { useEffect, useMemo, useState } from "react";

import { useLocale } from "@/lib/i18n/provider";
import { explorerTxUrl } from "@/lib/network";
import {
  assessTimelineFreshness,
  buildFallbackTimeline,
  buildTimeline,
  paginateTimeline,
  type TimelineEntry,
  type TimelineFreshness,
  type TimelineSourceEvent,
} from "@/lib/stream-timeline";
import type { StreamView } from "@/lib/stream-types";

const PAGE_SIZE = 50;

export interface StreamTimelineProps {
  stream: StreamView;
  /** Asset decimals for amount formatting. */
  decimals?: number;
  /** Injectable fetcher for tests; defaults to the history proxy route. */
  fetchHistory?: (streamId: string) => Promise<HistoryPage>;
  /** Current tip ledger override (tests); normally from the history route. */
  tipLedger?: number | null;
}

export interface HistoryPage {
  events: TimelineSourceEvent[];
  next_cursor: number | null;
  /** Indexer synced-through ledger (health), null when unknown. */
  syncedLedger?: number | null;
  /** Chain tip ledger, null when unknown. */
  tipLedger?: number | null;
  /** True when paging stopped before the end (non-advancing cursor). */
  truncated?: boolean;
}

async function defaultFetchHistory(streamId: string): Promise<HistoryPage> {
  const events: TimelineSourceEvent[] = [];
  let after = 0;
  let syncedLedger: number | null = null;
  let tipLedger: number | null = null;
  let truncated = false;
  // Page through the replay cursor to the end — no silent event cap. The
  // only stop besides the end is a non-advancing cursor, which is surfaced
  // as truncated instead of looping or pretending completeness.
  for (;;) {
    const response = await fetch(
      `/api/stream-history?stream_id=${streamId}&after=${after}&limit=250`
    );
    if (!response.ok) {
      throw new Error(`stream history unavailable (HTTP ${response.status})`);
    }
    const body = (await response.json()) as {
      events: TimelineSourceEvent[];
      next_cursor: number | null;
      synced_ledger?: number | null;
      tip_ledger?: number | null;
    };
    events.push(...body.events);
    if (typeof body.synced_ledger === "number") syncedLedger = body.synced_ledger;
    if (typeof body.tip_ledger === "number") tipLedger = body.tip_ledger;
    if (body.next_cursor === null || body.events.length === 0) break;
    if (body.next_cursor <= after) {
      truncated = true;
      break;
    }
    after = body.next_cursor;
  }
  return { events, next_cursor: null, syncedLedger, tipLedger, truncated };
}

export default function StreamTimeline({
  stream,
  decimals = 7,
  fetchHistory = defaultFetchHistory,
  tipLedger = null,
}: StreamTimelineProps) {
  const { t, formatToken } = useLocale();
  const [entries, setEntries] = useState<TimelineEntry[] | null>(null);
  const [freshness, setFreshness] = useState<TimelineFreshness | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [page, setPage] = useState(0);

  useEffect(() => {
    let active = true;
    fetchHistory(stream.id)
      .then((page) => {
        if (!active) return;
        setTruncated(page.truncated === true);
        if (page.events.length === 0) {
          // An existing stream with zero indexed events: the indexer has
          // not caught up to its creation. Show the labelled snapshot,
          // not an empty list implying nothing happened.
          setEntries(
            buildFallbackTimeline(stream, BigInt(Math.floor(Date.now() / 1000)))
          );
          setFreshness({
            state: "unavailable",
            reason: "indexer returned no events for this stream",
          });
          return;
        }
        setEntries(buildTimeline(page.events, stream.id));
        setFreshness(
          assessTimelineFreshness({
            lastSyncedLedger: page.syncedLedger ?? null,
            tipLedger: tipLedger ?? page.tipLedger ?? null,
          })
        );
      })
      .catch((error: unknown) => {
        if (!active) return;
        // Indexer down: labelled contract snapshot, no fabricated history.
        setEntries(
          buildFallbackTimeline(stream, BigInt(Math.floor(Date.now() / 1000)))
        );
        setFreshness({
          state: "unavailable",
          reason: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      active = false;
    };
    // stream snapshot identity changes on poll; history is keyed by id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream.id, fetchHistory, tipLedger]);

  const paged = useMemo(
    () => paginateTimeline(entries ?? [], page, PAGE_SIZE),
    [entries, page]
  );

  return (
    <section className="card" aria-label={t("timeline.title")}>
      <h2>{t("timeline.title")}</h2>
      {freshness?.state === "lagging" && (
        <p className="warn" role="status" data-testid="timeline-stale">
          {t("timeline.stale", { ledger: freshness.lastSyncedLedger })}
        </p>
      )}
      {freshness?.state === "unknown" && (
        <p className="warn" role="status" data-testid="timeline-freshness-unknown">
          {t("timeline.freshnessUnknown")}
        </p>
      )}
      {truncated && (
        <p className="warn" role="status" data-testid="timeline-truncated">
          {t("timeline.truncated")}
        </p>
      )}
      {freshness?.state === "unavailable" && (
        <p className="warn" role="status" data-testid="timeline-unavailable">
          {t("timeline.unavailable")}
        </p>
      )}
      {entries !== null && entries.length === 0 && (
        <p className="muted">{t("timeline.empty")}</p>
      )}
      <ol>
        {paged.items.map((entry) => (
          <li key={entry.id} tabIndex={0}>
            {entry.segmentBefore && entry.segmentBefore.activeSeconds > 0n && (
              <p className="muted">
                {t("timeline.segment", {
                  amount: formatToken(entry.segmentBefore.accruedDelta, decimals),
                  seconds: Number(entry.segmentBefore.activeSeconds),
                })}
              </p>
            )}
            <p>
              <strong>
                {entry.kind === "snapshot"
                  ? t("timeline.fallbackSnapshot")
                  : t("timeline.kind", { kind: entry.kind })}
              </strong>
              {entry.amount !== null &&
                ` — ${formatToken(entry.amount, decimals)}`}
              {entry.actor && <span className="mono"> {entry.actor}</span>}
            </p>
            <p className="muted">
              {entry.timeKind === "snapshot"
                ? t("timeline.snapshotTime", { time: entry.ledgerClosedAt })
                : t("timeline.ledgerTime", { time: entry.ledgerClosedAt })}
              {entry.ledger > 0 && ` · #${entry.ledger}`}
              {entry.txHash && (
                <>
                  {" · "}
                  <a
                    href={explorerTxUrl(entry.txHash)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("timeline.tx")}
                  </a>
                </>
              )}
            </p>
            <p className="muted">
              {entry.totalsAfter.claimable === null ||
              entry.totalsAfter.refundable === null
                ? // Snapshot without indexer history: claimable/refundable
                  // cannot be derived from deposit alone (paused or
                  // rate-changed streams), so they are unknown, not guessed.
                  t("timeline.snapshotTotals", {
                    deposit: formatToken(entry.totalsAfter.deposit, decimals),
                    withdrawn: formatToken(
                      entry.totalsAfter.withdrawn,
                      decimals
                    ),
                  })
                : t("timeline.totals", {
                    withdrawn: formatToken(
                      entry.totalsAfter.withdrawn,
                      decimals
                    ),
                    claimable: formatToken(
                      entry.totalsAfter.claimable,
                      decimals
                    ),
                    refundable: formatToken(
                      entry.totalsAfter.refundable,
                      decimals
                    ),
                  })}
            </p>
          </li>
        ))}
      </ol>
      {paged.pageCount > 1 && (
        <nav aria-label={t("timeline.title")}>
          <button
            type="button"
            disabled={paged.page === 0}
            onClick={() => setPage(paged.page - 1)}
          >
            {t("timeline.previous")}
          </button>
          <span>
            {t("timeline.page", {
              page: paged.page + 1,
              pages: paged.pageCount,
            })}
          </span>
          <button
            type="button"
            disabled={paged.page >= paged.pageCount - 1}
            onClick={() => setPage(paged.page + 1)}
          >
            {t("timeline.next")}
          </button>
        </nav>
      )}
    </section>
  );
}
