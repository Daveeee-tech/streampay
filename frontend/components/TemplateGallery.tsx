"use client";

/**
 * Template marketplace gallery (#792): read-only browsing, search,
 * filtering, and side-by-side comparison of governor-approved stream
 * templates, with an instantiation handoff to the existing stream form.
 *
 * Deprecated/superseded templates stay visible and badged but cannot be
 * instantiated: the action is a disabled button here and
 * `buildInstantiateHandoff` throws in the logic layer, so they cannot
 * reach signing through this surface.
 *
 * Copy comes from `GALLERY_COPY` in lib/template-gallery.ts (i18n
 * extraction follow-up; see that module's header).
 */

import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import EmptyState from "@/components/EmptyState";
import {
  buildInstantiateHandoff,
  compareGalleryTemplates,
  DURATION_BUCKETS,
  EMPTY_GALLERY_FILTERS,
  filterGalleryTemplates,
  formatDepositBand,
  formatDuration,
  formatRateBandPerDay,
  GALLERY_COPY as copy,
  galleryTokenOptions,
  isGalleryStale,
  isInstantiable,
  shortenAddress,
  type GalleryFilters,
  type GallerySnapshot,
  type GalleryTemplate,
} from "@/lib/template-gallery";

export interface TemplateGalleryProps {
  /** Loads a fresh registry snapshot (server action in the app). */
  loadGallery: () => Promise<GallerySnapshot>;
  /** Preloaded snapshot (tests/stories); skips the initial load. */
  initialSnapshot?: GallerySnapshot;
  /** Injectable clock for staleness labelling; defaults to Date.now. */
  clock?: () => number;
}

const templateKey = (template: GalleryTemplate): string =>
  `${template.id}:${template.version}`;

export default function TemplateGallery({
  loadGallery,
  initialSnapshot,
  clock,
}: TemplateGalleryProps) {
  const [snapshot, setSnapshot] = useState<GallerySnapshot | null>(
    initialSnapshot ?? null
  );
  const [loading, setLoading] = useState(initialSnapshot === undefined);
  const [filters, setFilters] = useState<GalleryFilters>(EMPTY_GALLERY_FILTERS);
  const [compareKeys, setCompareKeys] = useState<string[]>([]);
  const [nowMs, setNowMs] = useState<number>(() => (clock ?? Date.now)());
  const loadSeq = useRef(0);
  const baseId = useId();

  const fetchSnapshot = useCallback(async (): Promise<GallerySnapshot> => {
    try {
      return await loadGallery();
    } catch (error) {
      return {
        status: "unavailable",
        reason: error instanceof Error ? error.message : String(error),
        fetchedAt: new Date((clock ?? Date.now)()).toISOString(),
      };
    }
  }, [clock, loadGallery]);

  const refresh = useCallback(() => {
    const seq = (loadSeq.current += 1);
    setLoading(true);
    void fetchSnapshot().then((next) => {
      if (loadSeq.current !== seq) return;
      setSnapshot(next);
      setNowMs((clock ?? Date.now)());
      setLoading(false);
    });
  }, [clock, fetchSnapshot]);

  useEffect(() => {
    // Mount load only (initial `loading` already reflects it); refreshes
    // are user-driven. State updates happen in the promise callback, the
    // same shape as the listings page loader.
    if (initialSnapshot !== undefined) return;
    const seq = (loadSeq.current += 1);
    void fetchSnapshot().then((next) => {
      if (loadSeq.current !== seq) return;
      setSnapshot(next);
      setNowMs((clock ?? Date.now)());
      setLoading(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-evaluate the stale label as time passes (not with an injected clock).
  useEffect(() => {
    if (clock) return;
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [clock]);

  const templates = useMemo(
    () => (snapshot?.status === "loaded" ? snapshot.templates : []),
    [snapshot]
  );
  const visible = useMemo(
    () => filterGalleryTemplates(templates, filters),
    [templates, filters]
  );
  const tokenOptions = useMemo(() => galleryTokenOptions(templates), [templates]);
  const compareTemplates = useMemo(
    () =>
      compareKeys
        .map((key) => templates.find((t) => templateKey(t) === key))
        .filter((t): t is GalleryTemplate => t !== undefined),
    [compareKeys, templates]
  );
  const comparison =
    compareTemplates.length === 2
      ? compareGalleryTemplates(compareTemplates[0], compareTemplates[1])
      : null;
  const stale = snapshot !== null && isGalleryStale(snapshot.fetchedAt, nowMs);

  const toggleCompare = (template: GalleryTemplate) => {
    const key = templateKey(template);
    setCompareKeys((current) =>
      current.includes(key)
        ? current.filter((candidate) => candidate !== key)
        : current.length >= 2
          ? current
          : [...current, key]
    );
  };

  const setFilter = <K extends keyof GalleryFilters>(
    key: K,
    value: GalleryFilters[K]
  ) => setFilters((current) => ({ ...current, [key]: value }));

  return (
    <main className="wrap">
      <h1>{copy.title}</h1>
      <p className="muted">{copy.intro}</p>

      {loading && snapshot === null ? (
        <div className="card" role="status" aria-live="polite">
          <p className="muted">{copy.loading}</p>
        </div>
      ) : snapshot?.status === "unavailable" ? (
        <section className="card" aria-labelledby={`${baseId}-unavailable`}>
          <h2 id={`${baseId}-unavailable`}>{copy.unavailableTitle}</h2>
          <p role="alert" className="err">
            {copy.unavailableBody}
          </p>
          <p className="muted">{snapshot.reason}</p>
          <p className="muted">{copy.fetchedAt(snapshot.fetchedAt)}</p>
          <button type="button" onClick={refresh} disabled={loading}>
            {copy.retry}
          </button>
        </section>
      ) : snapshot?.status === "loaded" ? (
        <>
          <div
            style={{
              display: "flex",
              gap: 12,
              alignItems: "center",
              flexWrap: "wrap",
              marginBottom: 16,
            }}
          >
            <p className="muted" style={{ margin: 0 }}>
              {copy.fetchedAt(snapshot.fetchedAt)}
            </p>
            <button type="button" onClick={refresh} disabled={loading}>
              {copy.refresh}
            </button>
            {loading ? (
              <span role="status" aria-live="polite" className="muted">
                {copy.loading}
              </span>
            ) : null}
          </div>
          {stale ? (
            <p role="status" className="err">
              {copy.stale}
            </p>
          ) : null}
          {snapshot.skippedEntries > 0 ? (
            <p role="status" className="muted">
              {copy.skipped(snapshot.skippedEntries)}
            </p>
          ) : null}
          {snapshot.truncated ? (
            <p role="status" className="muted">
              {copy.truncated}
            </p>
          ) : null}

          {templates.length === 0 ? (
            <div className="card">
              <EmptyState
                headingLevel={2}
                title={copy.emptyTitle}
                body={copy.emptyBody}
                action={{ href: "/", label: copy.emptyAction }}
              />
            </div>
          ) : (
            <>
              <form
                className="card"
                aria-label={copy.filtersLegend}
                onSubmit={(event) => event.preventDefault()}
              >
                <fieldset style={{ border: 0, margin: 0, padding: 0 }}>
                  <legend>{copy.filtersLegend}</legend>
                  <div className="row">
                    <div>
                      <label htmlFor={`${baseId}-search`}>{copy.searchLabel}</label>
                      <input
                        id={`${baseId}-search`}
                        type="search"
                        value={filters.query}
                        placeholder={copy.searchPlaceholder}
                        onChange={(event) => setFilter("query", event.target.value)}
                      />
                    </div>
                    <div>
                      <label htmlFor={`${baseId}-token`}>
                        {copy.tokenFilterLabel}
                      </label>
                      <select
                        id={`${baseId}-token`}
                        value={filters.token}
                        onChange={(event) => setFilter("token", event.target.value)}
                      >
                        <option value="all">{copy.allTokens}</option>
                        {tokenOptions.map((option) => (
                          <option key={option.token} value={option.token}>
                            {`${option.label} (${option.templateCount})`}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor={`${baseId}-duration`}>
                        {copy.durationFilterLabel}
                      </label>
                      <select
                        id={`${baseId}-duration`}
                        value={filters.duration}
                        onChange={(event) =>
                          setFilter(
                            "duration",
                            event.target.value as GalleryFilters["duration"]
                          )
                        }
                      >
                        <option value="all">{copy.allDurations}</option>
                        {DURATION_BUCKETS.map((bucket) => (
                          <option key={bucket.value} value={bucket.value}>
                            {bucket.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor={`${baseId}-cancelable`}>
                        {copy.cancelableFilterLabel}
                      </label>
                      <select
                        id={`${baseId}-cancelable`}
                        value={filters.cancelable}
                        onChange={(event) =>
                          setFilter(
                            "cancelable",
                            event.target.value as GalleryFilters["cancelable"]
                          )
                        }
                      >
                        <option value="all">{copy.allCancelable}</option>
                        <option value="yes">{copy.yes}</option>
                        <option value="no">{copy.no}</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor={`${baseId}-oracle`}>
                        {copy.oracleFilterLabel}
                      </label>
                      <select
                        id={`${baseId}-oracle`}
                        value={filters.useOracle}
                        onChange={(event) =>
                          setFilter(
                            "useOracle",
                            event.target.value as GalleryFilters["useOracle"]
                          )
                        }
                      >
                        <option value="all">{copy.allOracle}</option>
                        <option value="yes">{copy.yes}</option>
                        <option value="no">{copy.no}</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor={`${baseId}-status`}>
                        {copy.statusFilterLabel}
                      </label>
                      <select
                        id={`${baseId}-status`}
                        value={filters.status}
                        onChange={(event) =>
                          setFilter(
                            "status",
                            event.target.value as GalleryFilters["status"]
                          )
                        }
                      >
                        <option value="all">{copy.allStatuses}</option>
                        <option value="Active">{"Active"}</option>
                        <option value="Deprecated">{"Deprecated"}</option>
                        <option value="Superseded">{"Superseded"}</option>
                      </select>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setFilters(EMPTY_GALLERY_FILTERS)}
                  >
                    {copy.clearFilters}
                  </button>
                </fieldset>
              </form>

              <p role="status" aria-live="polite" className="muted">
                {copy.resultsCount(visible.length, templates.length)}
              </p>
              <p role="status" aria-live="polite" className="muted">
                {compareTemplates.length === 0
                  ? copy.compareHint
                  : copy.compareSelected(compareTemplates.length)}
              </p>

              {visible.length === 0 ? (
                <section className="card" aria-labelledby={`${baseId}-none`}>
                  <h2 id={`${baseId}-none`}>{copy.filteredEmptyTitle}</h2>
                  <p className="muted">{copy.filteredEmptyBody}</p>
                  <button
                    type="button"
                    onClick={() => setFilters(EMPTY_GALLERY_FILTERS)}
                  >
                    {copy.clearFilters}
                  </button>
                </section>
              ) : (
                <ul
                  style={{
                    listStyle: "none",
                    margin: 0,
                    padding: 0,
                    display: "grid",
                    gap: 12,
                  }}
                >
                  {visible.map((template) => {
                    const key = templateKey(template);
                    const selected = compareKeys.includes(key);
                    const compareDisabled = !selected && compareKeys.length >= 2;
                    const instantiable = isInstantiable(template);
                    const reasonId = `${baseId}-reason-${key.replace(":", "-")}`;
                    return (
                      <li key={key} className="card" style={{ margin: 0 }}>
                        <div
                          style={{
                            display: "flex",
                            gap: 12,
                            alignItems: "baseline",
                            flexWrap: "wrap",
                          }}
                        >
                          <h2 style={{ margin: 0 }}>{copy.cardHeading(template)}</h2>
                          <span
                            className="status-badge"
                            data-status={template.status}
                            style={
                              instantiable
                                ? undefined
                                : {
                                    color: "var(--red)",
                                    borderColor: "var(--red)",
                                  }
                            }
                          >
                            {template.status}
                          </span>
                        </div>
                        <dl
                          style={{
                            display: "grid",
                            gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                            gap: 8,
                            margin: "12px 0",
                          }}
                        >
                          <div>
                            <dt className="muted">{copy.fieldToken}</dt>
                            <dd style={{ margin: 0 }}>
                              {template.tokenSymbol
                                ? `${template.tokenSymbol} (${shortenAddress(template.token)})`
                                : shortenAddress(template.token)}
                            </dd>
                          </div>
                          <div>
                            <dt className="muted">{copy.fieldDuration}</dt>
                            <dd style={{ margin: 0 }}>
                              {formatDuration(template.durationSeconds)}
                            </dd>
                          </div>
                          <div>
                            <dt className="muted">{copy.fieldDepositBand}</dt>
                            <dd style={{ margin: 0 }}>{formatDepositBand(template)}</dd>
                          </div>
                          <div>
                            <dt className="muted">{copy.fieldRateBand}</dt>
                            <dd style={{ margin: 0 }}>
                              {formatRateBandPerDay(template)}
                            </dd>
                          </div>
                          <div>
                            <dt className="muted">{copy.fieldCancelable}</dt>
                            <dd style={{ margin: 0 }}>
                              {template.cancelable ? copy.yes : copy.no}
                            </dd>
                          </div>
                          <div>
                            <dt className="muted">{copy.fieldOracle}</dt>
                            <dd style={{ margin: 0 }}>
                              {template.useOracle ? copy.yes : copy.no}
                            </dd>
                          </div>
                        </dl>
                        <div
                          style={{
                            display: "flex",
                            gap: 12,
                            alignItems: "center",
                            flexWrap: "wrap",
                          }}
                        >
                          {instantiable ? (
                            <Link href={buildInstantiateHandoff(template).url}>
                              {copy.useTemplate}
                            </Link>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled
                                aria-describedby={reasonId}
                              >
                                {copy.useTemplate}
                              </button>
                              <span id={reasonId} className="muted">
                                {copy.notInstantiable(template)}
                              </span>
                            </>
                          )}
                          <button
                            type="button"
                            aria-pressed={selected}
                            aria-label={copy.compareToggle(template)}
                            disabled={compareDisabled}
                            onClick={() => toggleCompare(template)}
                          >
                            {copy.compareButton}
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {comparison && compareTemplates.length === 2 ? (
                <section
                  className="card"
                  aria-labelledby={`${baseId}-compare`}
                  style={{ marginTop: 16 }}
                >
                  <h2 id={`${baseId}-compare`}>{copy.compareHeading}</h2>
                  {comparison.crossAssetNote ? (
                    <p role="note" className="muted">
                      {comparison.crossAssetNote}
                    </p>
                  ) : null}
                  <table>
                    <caption className="muted">
                      {`${copy.cardHeading(compareTemplates[0])} / ${copy.cardHeading(compareTemplates[1])}`}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">{copy.compareField}</th>
                        <th scope="col">{copy.cardHeading(compareTemplates[0])}</th>
                        <th scope="col">{copy.cardHeading(compareTemplates[1])}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {comparison.rows.map((row) => (
                        <tr key={row.label}>
                          <th scope="row">{row.label}</th>
                          <td>{row.a}</td>
                          <td>{row.b}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              ) : null}
            </>
          )}
        </>
      ) : null}
    </main>
  );
}
