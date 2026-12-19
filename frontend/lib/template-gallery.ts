/**
 * Template marketplace gallery (issue #792): pure, network-free logic for
 * browsing the governor-approved template registry (#566).
 *
 * "Marketplace" here means discovery of approved presets only — no user
 * listings, fees, or ratings. The gallery is read-only: it enumerates the
 * admin registry (`list_templates`), reads each approved template
 * (`get_template`), and hands an Active template off to the existing stream
 * form. It never signs or submits anything.
 *
 * Amounts are never summed or compared across assets: every amount is
 * rendered in its own token's units, and when token metadata (symbol /
 * decimals) could not be read the raw smallest units are shown labelled as
 * such — no symbol or decimals are invented.
 *
 * Copy lives here rather than in JSX because the i18n extraction gate
 * (#843) forbids new hardcoded JSX strings and the message catalogs are
 * outside this change's file scope; extracting these strings into catalog
 * keys is a tracked follow-up (see docs/TEMPLATE_GALLERY.md).
 */

import { formatAmount } from "./format";

/**
 * Lifecycle status from the admin registry. Structurally identical to
 * `TemplateStatus` in `template-registry.ts`, redeclared here so client
 * components do not pull the Stellar SDK into the browser bundle through
 * the registry reader.
 */
export type GalleryTemplateStatus = "Active" | "Deprecated" | "Superseded";

/** Serializable gallery row (bigint fields as strings for server actions). */
export interface GalleryTemplate {
  id: number;
  version: number;
  status: GalleryTemplateStatus;
  /** Replacement template id when `status` is "Superseded", else null. */
  supersededBy: number | null;
  token: string;
  /** Token symbol as read onchain, or null when metadata was unavailable. */
  tokenSymbol: string | null;
  /** Token decimals as read onchain, or null when metadata was unavailable. */
  tokenDecimals: number | null;
  durationSeconds: string;
  cancelable: boolean;
  useOracle: boolean;
  minDeposit: string;
  maxDeposit: string;
}

export type GallerySnapshot =
  | {
      status: "loaded";
      templates: GalleryTemplate[];
      /** ISO timestamp of when the registry read completed. */
      fetchedAt: string;
      /** Registry entries whose `get_template` read returned nothing. */
      skippedEntries: number;
      /** True when enumeration stopped at the page cap (more may exist). */
      truncated: boolean;
    }
  | {
      status: "unavailable";
      /** Human-readable, labelled reason (never fabricated templates). */
      reason: string;
      fetchedAt: string;
    };

/** RPC data older than this is labelled stale in the gallery. */
export const GALLERY_STALE_AFTER_MS = 60_000;

export function isGalleryStale(
  fetchedAt: string,
  nowMs: number,
  staleAfterMs: number = GALLERY_STALE_AFTER_MS
): boolean {
  const fetchedMs = Date.parse(fetchedAt);
  if (Number.isNaN(fetchedMs)) return true;
  return nowMs - fetchedMs > staleAfterMs;
}

// --- Assembly (registry entries + approved templates + token metadata) ---

/** Structural view of an admin-registry entry (`template-registry.ts`). */
export interface GalleryRegistryEntry {
  templateId: number;
  version: number;
  status: GalleryTemplateStatus;
  supersededBy: number | null;
}

/** Structural view of an approved template (`ApprovedTemplateView`). */
export interface GalleryApprovedTemplate {
  id: number;
  version: number;
  token: string;
  durationSeconds: string;
  cancelable: boolean;
  useOracle: boolean;
  minDeposit: string;
  maxDeposit: string;
}

export interface GalleryTokenMetadata {
  symbol: string | null;
  decimals: number | null;
}

/**
 * Merge registry lifecycle entries with their approved-template bodies.
 * An entry whose body is missing or whose id/version does not match the
 * registry entry is skipped and counted — the gallery labels the gap
 * instead of rendering a template it could not verify.
 */
export function assembleGalleryTemplates(
  entries: GalleryRegistryEntry[],
  approvedByKey: ReadonlyMap<string, GalleryApprovedTemplate | null>,
  metadataByToken: ReadonlyMap<string, GalleryTokenMetadata>
): { templates: GalleryTemplate[]; skippedEntries: number } {
  const templates: GalleryTemplate[] = [];
  let skippedEntries = 0;
  for (const entry of entries) {
    const approved = approvedByKey.get(`${entry.templateId}:${entry.version}`);
    if (
      !approved ||
      approved.id !== entry.templateId ||
      approved.version !== entry.version
    ) {
      skippedEntries += 1;
      continue;
    }
    const metadata = metadataByToken.get(approved.token);
    templates.push({
      id: approved.id,
      version: approved.version,
      status: entry.status,
      supersededBy: entry.supersededBy,
      token: approved.token,
      tokenSymbol: metadata?.symbol ?? null,
      tokenDecimals: metadata?.decimals ?? null,
      durationSeconds: approved.durationSeconds,
      cancelable: approved.cancelable,
      useOracle: approved.useOracle,
      minDeposit: approved.minDeposit,
      maxDeposit: approved.maxDeposit,
    });
  }
  templates.sort((a, b) => a.id - b.id || a.version - b.version);
  return { templates, skippedEntries };
}

// --- Filtering / search ---

export type DurationBucket =
  | "all"
  | "up-to-1-day"
  | "1-to-7-days"
  | "7-to-30-days"
  | "over-30-days";

export const DURATION_BUCKETS: Array<{
  value: Exclude<DurationBucket, "all">;
  label: string;
  /** Inclusive upper bound in seconds; null = unbounded. */
  maxSeconds: bigint | null;
}> = [
  { value: "up-to-1-day", label: "Up to 1 day", maxSeconds: 86_400n },
  { value: "1-to-7-days", label: "Over 1 day, up to 7 days", maxSeconds: 604_800n },
  { value: "7-to-30-days", label: "Over 7 days, up to 30 days", maxSeconds: 2_592_000n },
  { value: "over-30-days", label: "Over 30 days", maxSeconds: null },
];

export type TriStateFilter = "all" | "yes" | "no";
export type StatusFilter = "all" | GalleryTemplateStatus;

export interface GalleryFilters {
  /** Free text matched against id, version, token address, and symbol. */
  query: string;
  /** Token contract address, or "all". */
  token: string;
  duration: DurationBucket;
  cancelable: TriStateFilter;
  useOracle: TriStateFilter;
  status: StatusFilter;
}

export const EMPTY_GALLERY_FILTERS: GalleryFilters = {
  query: "",
  token: "all",
  duration: "all",
  cancelable: "all",
  useOracle: "all",
  status: "all",
};

function matchesQuery(template: GalleryTemplate, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystacks = [
    String(template.id),
    `#${template.id}`,
    `v${template.version}`,
    `${template.id} v${template.version}`,
    template.token.toLowerCase(),
    (template.tokenSymbol ?? "").toLowerCase(),
    template.status.toLowerCase(),
  ];
  return haystacks.some((haystack) => haystack.includes(needle));
}

function matchesDuration(template: GalleryTemplate, bucket: DurationBucket): boolean {
  if (bucket === "all") return true;
  const duration = BigInt(template.durationSeconds);
  let lowerBound = 0n;
  for (const candidate of DURATION_BUCKETS) {
    if (candidate.value === bucket) {
      return (
        duration > lowerBound &&
        (candidate.maxSeconds === null || duration <= candidate.maxSeconds)
      );
    }
    if (candidate.maxSeconds !== null) lowerBound = candidate.maxSeconds;
  }
  return false;
}

function matchesTriState(value: boolean, filter: TriStateFilter): boolean {
  return filter === "all" || (filter === "yes") === value;
}

/** Exactly the templates matching every active filter, order preserved. */
export function filterGalleryTemplates(
  templates: GalleryTemplate[],
  filters: GalleryFilters
): GalleryTemplate[] {
  return templates.filter(
    (template) =>
      matchesQuery(template, filters.query) &&
      (filters.token === "all" || template.token === filters.token) &&
      matchesDuration(template, filters.duration) &&
      matchesTriState(template.cancelable, filters.cancelable) &&
      matchesTriState(template.useOracle, filters.useOracle) &&
      (filters.status === "all" || template.status === filters.status)
  );
}

export interface GalleryTokenOption {
  token: string;
  /** Symbol when known, else a shortened address (never an invented symbol). */
  label: string;
  templateCount: number;
}

export function shortenAddress(address: string): string {
  return address.length > 12
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address;
}

/** Distinct tokens present in the gallery, for the token filter. */
export function galleryTokenOptions(
  templates: GalleryTemplate[]
): GalleryTokenOption[] {
  const byToken = new Map<string, GalleryTokenOption>();
  for (const template of templates) {
    const existing = byToken.get(template.token);
    if (existing) {
      existing.templateCount += 1;
      if (!existing.label.includes("…") || !template.tokenSymbol) continue;
      existing.label = template.tokenSymbol;
    } else {
      byToken.set(template.token, {
        token: template.token,
        label: template.tokenSymbol ?? shortenAddress(template.token),
        templateCount: 1,
      });
    }
  }
  return [...byToken.values()].sort((a, b) => a.label.localeCompare(b.label));
}

// --- Formatting (per-asset; never summed across assets) ---

export function formatDuration(durationSeconds: string | bigint): string {
  let remaining = BigInt(durationSeconds);
  if (remaining <= 0n) return "0 seconds";
  const units: Array<[bigint, string]> = [
    [86_400n, "day"],
    [3_600n, "hour"],
    [60n, "minute"],
    [1n, "second"],
  ];
  const parts: string[] = [];
  for (const [size, name] of units) {
    const count = remaining / size;
    if (count > 0n) {
      parts.push(`${count} ${name}${count === 1n ? "" : "s"}`);
      remaining -= count * size;
    }
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}

/**
 * One amount in its own token's units. Unknown decimals render the raw
 * smallest units, labelled; an unknown symbol is never replaced.
 */
export function formatGalleryAmount(
  rawSmallestUnits: string | bigint,
  template: Pick<GalleryTemplate, "tokenSymbol" | "tokenDecimals">
): string {
  if (template.tokenDecimals === null) {
    return `${BigInt(rawSmallestUnits)} smallest units (token metadata unavailable)`;
  }
  const amount = formatAmount(BigInt(rawSmallestUnits), template.tokenDecimals);
  return template.tokenSymbol ? `${amount} ${template.tokenSymbol}` : amount;
}

export function formatDepositBand(template: GalleryTemplate): string {
  if (template.tokenDecimals === null) {
    return `${template.minDeposit}–${template.maxDeposit} smallest units (token metadata unavailable)`;
  }
  const min = formatAmount(BigInt(template.minDeposit), template.tokenDecimals);
  const max = formatAmount(BigInt(template.maxDeposit), template.tokenDecimals);
  const band = min === max ? min : `${min}–${max}`;
  return template.tokenSymbol ? `${band} ${template.tokenSymbol}` : band;
}

/**
 * Normalized rate band: deposit / duration, expressed per day in the
 * token's own units. Computed with bigint rational arithmetic (no floats)
 * and prefixed with "≈" when the exact value needs more fractional digits
 * than shown. Unknown decimals yield raw smallest units per day, labelled.
 */
export function formatRateBandPerDay(template: GalleryTemplate): string {
  const duration = BigInt(template.durationSeconds);
  if (duration <= 0n) return "rate unavailable (zero duration)";
  const min = formatRatePerDay(BigInt(template.minDeposit), duration, template);
  const max = formatRatePerDay(BigInt(template.maxDeposit), duration, template);
  return min === max ? min : `${min} – ${max}`;
}

function formatRatePerDay(
  deposit: bigint,
  durationSeconds: bigint,
  template: Pick<GalleryTemplate, "tokenSymbol" | "tokenDecimals">
): string {
  // Rate in smallest units per day is deposit * 86400 / duration.
  const numerator = deposit * 86_400n;
  if (template.tokenDecimals === null) {
    return `${formatRational(numerator, durationSeconds, 6)} smallest units/day (token metadata unavailable)`;
  }
  const denominator = durationSeconds * 10n ** BigInt(template.tokenDecimals);
  const rate = formatRational(numerator, denominator, 6);
  return template.tokenSymbol
    ? `${rate} ${template.tokenSymbol}/day`
    : `${rate}/day`;
}

/** Exact-or-approximate decimal string for numerator/denominator (>= 0). */
function formatRational(
  numerator: bigint,
  denominator: bigint,
  maxFractionDigits: number
): string {
  const whole = numerator / denominator;
  let remainder = numerator % denominator;
  let fraction = "";
  while (remainder !== 0n && fraction.length < maxFractionDigits) {
    remainder *= 10n;
    fraction += String(remainder / denominator);
    remainder %= denominator;
  }
  const trimmed = fraction.replace(/0+$/, "");
  const value = trimmed ? `${whole}.${trimmed}` : String(whole);
  return remainder !== 0n ? `≈${value}` : value;
}

// --- Instantiation handoff ---

export class TemplateGalleryError extends Error {
  readonly code: "TEMPLATE_NOT_INSTANTIABLE";
  constructor(message: string) {
    super(message);
    this.name = "TemplateGalleryError";
    this.code = "TEMPLATE_NOT_INSTANTIABLE";
  }
}

/** Only Active templates may reach the stream form / signing path. */
export function isInstantiable(template: GalleryTemplate): boolean {
  return template.status === "Active";
}

export interface TemplateInstantiateHandoff {
  kind: "template-instantiate-handoff";
  schemaVersion: 1;
  /** Exact lineage: the pinned template id + version, never upgraded. */
  lineage: { templateId: number; templateVersion: number };
  /**
   * Locked, governance-approved fields plus deposit bounds. The deposit
   * itself is deliberately not prefilled: the template carries no default,
   * so the sender chooses within [minDeposit, maxDeposit] in the form.
   */
  prefill: {
    token: string;
    durationSeconds: string;
    cancelable: boolean;
    useOracle: boolean;
    minDeposit: string;
    maxDeposit: string;
  };
  /** Link carrying the same payload as query params (see parser below). */
  url: string;
}

/**
 * Build the handoff for an Active template. Deprecated and superseded
 * templates throw here — in logic, not just in the UI — so no caller can
 * route them toward signing.
 *
 * The stream form on `/` reads these params with
 * `parseInstantiateHandoffParams`, prefills and locks the approved fields,
 * and re-reads the template before signing (see
 * `verifyInstantiateHandoff`). See docs/TEMPLATE_GALLERY.md.
 */
export function buildInstantiateHandoff(
  template: GalleryTemplate
): TemplateInstantiateHandoff {
  if (!isInstantiable(template)) {
    throw new TemplateGalleryError(
      `Template ${template.id} v${template.version} is ${template.status.toLowerCase()} and cannot be instantiated. Pick an active template.`
    );
  }
  const prefill = {
    token: template.token,
    durationSeconds: template.durationSeconds,
    cancelable: template.cancelable,
    useOracle: template.useOracle,
    minDeposit: template.minDeposit,
    maxDeposit: template.maxDeposit,
  };
  const params = new URLSearchParams({
    templateId: String(template.id),
    templateVersion: String(template.version),
    token: prefill.token,
    durationSeconds: prefill.durationSeconds,
    cancelable: String(prefill.cancelable),
    useOracle: String(prefill.useOracle),
    minDeposit: prefill.minDeposit,
    maxDeposit: prefill.maxDeposit,
  });
  return {
    kind: "template-instantiate-handoff",
    schemaVersion: 1,
    lineage: { templateId: template.id, templateVersion: template.version },
    prefill,
    url: `/?${params.toString()}`,
  };
}

/**
 * Parse handoff query params back into the typed payload. Returns null for
 * anything malformed (fail closed): a partial or edited link must not
 * silently prefill a stream. Callers must still re-read the template and
 * check it is Active before signing — params are untrusted input.
 */
export function parseInstantiateHandoffParams(
  params: URLSearchParams
): Omit<TemplateInstantiateHandoff, "url"> | null {
  const positiveInt = (name: string): number | null => {
    const raw = params.get(name);
    if (!raw || !/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  };
  const bigintString = (name: string): string | null => {
    const raw = params.get(name);
    return raw && /^\d+$/.test(raw) && BigInt(raw) > 0n ? raw : null;
  };
  const bool = (name: string): boolean | null => {
    const raw = params.get(name);
    return raw === "true" ? true : raw === "false" ? false : null;
  };

  const templateId = positiveInt("templateId");
  const templateVersion = positiveInt("templateVersion");
  const token = params.get("token");
  const durationSeconds = bigintString("durationSeconds");
  const cancelable = bool("cancelable");
  const useOracle = bool("useOracle");
  const minDeposit = bigintString("minDeposit");
  const maxDeposit = bigintString("maxDeposit");
  if (
    templateId === null ||
    templateVersion === null ||
    !token ||
    durationSeconds === null ||
    cancelable === null ||
    useOracle === null ||
    minDeposit === null ||
    maxDeposit === null ||
    BigInt(maxDeposit) < BigInt(minDeposit)
  ) {
    return null;
  }
  return {
    kind: "template-instantiate-handoff",
    schemaVersion: 1,
    lineage: { templateId, templateVersion },
    prefill: {
      token,
      durationSeconds,
      cancelable,
      useOracle,
      minDeposit,
      maxDeposit,
    },
  };
}


/** Query-param names carrying the handoff (see `buildInstantiateHandoff`). */
export const INSTANTIATE_HANDOFF_PARAM_NAMES = [
  "templateId",
  "templateVersion",
  "token",
  "durationSeconds",
  "cancelable",
  "useOracle",
  "minDeposit",
  "maxDeposit",
] as const;

/**
 * True when the URL carries any handoff param. Lets the checkout tell a
 * plain visit (no params, normal form) from a malformed/partial handoff
 * link (some params, `parseInstantiateHandoffParams` returns null), which
 * must be flagged instead of silently dropping the template.
 */
export function hasInstantiateHandoffParams(params: URLSearchParams): boolean {
  return INSTANTIATE_HANDOFF_PARAM_NAMES.some((name) => params.has(name));
}

/**
 * Exact `days` string for the stream form's days field, whose conversion
 * (`durationSecondsFromDays` in lib/duration.ts) rounds up to whole
 * seconds. Truncating duration/86400 at 18 fractional digits (the field's
 * limit) lands within a fraction of a second below the true value, so the
 * round-up reproduces `durationSeconds` exactly — never a second more or
 * less than the approved template. Null when the duration is not positive
 * or exceeds the form's 36,500-day cap; checkout must block then rather
 * than shorten the approved duration.
 */
export function durationSecondsToDaysString(
  durationSeconds: string
): string | null {
  if (!/^\d+$/.test(durationSeconds)) return null;
  const seconds = BigInt(durationSeconds);
  const secondsPerDay = 86_400n;
  if (seconds <= 0n || seconds > 36_500n * secondsPerDay) return null;
  const scale = 10n ** 18n;
  const scaled = (seconds * scale) / secondsPerDay;
  const whole = scaled / scale;
  const fraction = String(scaled % scale)
    .padStart(18, "0")
    .replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

/** Structural view of a freshly re-read approved template (`get_template`). */
export interface FreshApprovedTemplate {
  id: number;
  version: number;
  token: string;
  durationSeconds: string;
  cancelable: boolean;
  useOracle: boolean;
  minDeposit: string;
  maxDeposit: string;
}

/**
 * Submit-time verification of a handoff against the template freshly
 * re-read onchain, immediately before signing. URL params are untrusted:
 * a missing template (deprecated/removed, or the read failed), any drift
 * in the locked fields or deposit bounds, or a deposit outside the
 * *fresh* bounds blocks signing. Returns human-readable blockers; empty
 * means the handoff still matches the approved template exactly.
 */
export function verifyInstantiateHandoff(
  handoff: Omit<TemplateInstantiateHandoff, "url">,
  fresh: FreshApprovedTemplate | null,
  deposit: bigint
): string[] {
  const { lineage, prefill } = handoff;
  if (!fresh) {
    return [
      GALLERY_COPY.checkoutTemplateUnavailable(
        lineage.templateId,
        lineage.templateVersion
      ),
    ];
  }
  const errors: string[] = [];
  const changed = (field: string) =>
    errors.push(GALLERY_COPY.checkoutTemplateChanged(field));
  if (fresh.id !== lineage.templateId || fresh.version !== lineage.templateVersion)
    changed("template");
  if (fresh.token !== prefill.token) changed("token");
  if (fresh.durationSeconds !== prefill.durationSeconds) changed("duration");
  if (fresh.cancelable !== prefill.cancelable) changed("cancelable");
  if (fresh.useOracle !== prefill.useOracle) changed("oracle use");
  if (fresh.minDeposit !== prefill.minDeposit) changed("minimum deposit");
  if (fresh.maxDeposit !== prefill.maxDeposit) changed("maximum deposit");
  if (errors.length > 0) return errors;
  if (deposit < BigInt(fresh.minDeposit) || deposit > BigInt(fresh.maxDeposit)) {
    errors.push(
      GALLERY_COPY.checkoutDepositOutOfBounds(fresh.minDeposit, fresh.maxDeposit)
    );
  }
  return errors;
}

// --- Side-by-side comparison ---

export interface GalleryComparisonRow {
  label: string;
  a: string;
  b: string;
}

export interface GalleryComparison {
  rows: GalleryComparisonRow[];
  sameToken: boolean;
  /** Set when amounts belong to different assets and must not be compared. */
  crossAssetNote: string | null;
}

function statusLabel(template: GalleryTemplate): string {
  if (template.status === "Superseded" && template.supersededBy !== null) {
    return `Superseded by template ${template.supersededBy}`;
  }
  return template.status;
}

function tokenLabel(template: GalleryTemplate): string {
  return template.tokenSymbol
    ? `${template.tokenSymbol} (${shortenAddress(template.token)})`
    : shortenAddress(template.token);
}

const yesNo = (value: boolean): string => (value ? "Yes" : "No");

/**
 * Normalized side-by-side rows. Deposit and rate bands are each rendered
 * in their own token's units; when the tokens differ the comparison says
 * so explicitly and never produces a combined or converted amount.
 */
export function compareGalleryTemplates(
  a: GalleryTemplate,
  b: GalleryTemplate
): GalleryComparison {
  const sameToken = a.token === b.token;
  return {
    sameToken,
    crossAssetNote: sameToken
      ? null
      : "These templates use different tokens. Amounts are shown in each token's own units and are not converted, summed, or directly comparable.",
    rows: [
      { label: "Template", a: `#${a.id} v${a.version}`, b: `#${b.id} v${b.version}` },
      { label: "Status", a: statusLabel(a), b: statusLabel(b) },
      { label: "Token", a: tokenLabel(a), b: tokenLabel(b) },
      {
        label: "Duration",
        a: formatDuration(a.durationSeconds),
        b: formatDuration(b.durationSeconds),
      },
      { label: "Deposit band", a: formatDepositBand(a), b: formatDepositBand(b) },
      {
        label: "Rate band (deposit ÷ duration)",
        a: formatRateBandPerDay(a),
        b: formatRateBandPerDay(b),
      },
      { label: "Cancelable", a: yesNo(a.cancelable), b: yesNo(b.cancelable) },
      { label: "Uses oracle", a: yesNo(a.useOracle), b: yesNo(b.useOracle) },
      {
        label: "Instantiable",
        a: isInstantiable(a) ? "Yes" : `No (${a.status.toLowerCase()})`,
        b: isInstantiable(b) ? "Yes" : `No (${b.status.toLowerCase()})`,
      },
    ],
  };
}

// --- UI copy (see module header re: i18n extraction follow-up) ---

export const GALLERY_COPY = {
  title: "Approved stream templates",
  intro:
    "Browse governor-approved stream presets from the on-chain template registry. This gallery is read-only discovery: no listings, fees, or ratings, and nothing here signs a transaction.",
  loading: "Loading approved templates from the registry…",
  unavailableTitle: "Template registry unavailable",
  unavailableBody:
    "The approved-template registry could not be read, so no templates are shown. Nothing has been substituted or fabricated.",
  retry: "Retry",
  refresh: "Refresh",
  emptyTitle: "No approved templates yet",
  emptyBody:
    "The registry returned no templates. You can still create a stream manually with your own parameters.",
  emptyAction: "Create a stream manually",
  filteredEmptyTitle: "No templates match these filters",
  filteredEmptyBody: "Try widening the search or clearing a filter.",
  clearFilters: "Clear filters",
  searchLabel: "Search templates",
  searchPlaceholder: "Id, version, token address, or symbol",
  tokenFilterLabel: "Token",
  durationFilterLabel: "Duration",
  cancelableFilterLabel: "Cancelable",
  oracleFilterLabel: "Oracle use",
  statusFilterLabel: "Status",
  allTokens: "All tokens",
  allDurations: "All durations",
  allCancelable: "Cancelable or not",
  allOracle: "Oracle or not",
  allStatuses: "All statuses",
  yes: "Yes",
  no: "No",
  filtersLegend: "Filter templates",
  compareHeading: "Compare templates",
  compareButton: "Compare",
  compareField: "Field",
  compareHint: "Select two templates to compare them side by side.",
  compareSelected: (count: number): string =>
    count === 1
      ? "1 template selected for comparison. Select one more."
      : `${count} templates selected for comparison.`,
  useTemplate: "Use this template",
  compareToggle: (template: GalleryTemplate): string =>
    `Compare template ${template.id} version ${template.version}`,
  cardHeading: (template: GalleryTemplate): string =>
    `Template ${template.id} · version ${template.version}`,
  resultsCount: (shown: number, total: number): string =>
    `Showing ${shown} of ${total} approved template${total === 1 ? "" : "s"}.`,
  fetchedAt: (iso: string): string => `Registry data fetched at ${iso}.`,
  stale:
    "Stale data: this registry snapshot is more than a minute old. Refresh before relying on a template's status.",
  skipped: (count: number): string =>
    `${count} registry entr${count === 1 ? "y" : "ies"} could not be loaded and ${count === 1 ? "is" : "are"} not shown.`,
  truncated:
    "The registry has more templates than this gallery loaded; showing the first page set only.",
  notInstantiable: (template: GalleryTemplate): string =>
    template.status === "Superseded" && template.supersededBy !== null
      ? `Superseded by template ${template.supersededBy}; cannot be instantiated.`
      : `${template.status}; cannot be instantiated.`,
  fieldToken: "Token",
  fieldDuration: "Duration",
  fieldDepositBand: "Deposit band",
  fieldRateBand: "Rate band",
  fieldCancelable: "Cancelable",
  fieldOracle: "Uses oracle",
  fieldStatus: "Status",
  checkoutHeading: (templateId: number, templateVersion: number): string =>
    `Using approved template ${templateId} · version ${templateVersion}`,
  checkoutLockedNote:
    "Token, duration, cancelable, and oracle use are locked to the approved template and cannot be changed here. Choose a recipient and a deposit within the template bounds. The template is re-read onchain before signing; if it changed or is no longer available, signing is blocked.",
  checkoutDepositBounds: (minDeposit: string, maxDeposit: string): string =>
    `Deposit must be between ${minDeposit} and ${maxDeposit} smallest token units (inclusive).`,
  checkoutDurationTooLong:
    "This template's duration is longer than the stream form can represent, so it cannot be instantiated here. Nothing was shortened or changed.",
  checkoutUnavailable:
    "Template checkout is not available in this form, so nothing was signed.",
  invalidHandoff:
    "This template link is incomplete or malformed, so no template was applied. Pick the template again from the gallery, or create a stream manually below.",
  checkoutTemplateUnavailable: (templateId: number, templateVersion: number): string =>
    `Template ${templateId} v${templateVersion} could not be re-read onchain before signing (it may have been deprecated or removed, or the read failed). Nothing was signed; refresh the gallery and pick a current template.`,
  checkoutTemplateChanged: (field: string): string =>
    `The approved template's ${field} no longer matches this link, so signing is blocked. Refresh the gallery and pick the template again.`,
  checkoutDepositOutOfBounds: (minDeposit: string, maxDeposit: string): string =>
    `Deposit is outside the template bounds ${minDeposit}–${maxDeposit} smallest token units. Nothing was signed.`,
} as const;
