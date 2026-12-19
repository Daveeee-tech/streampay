/**
 * Persistent employee roster for payroll streaming (issue #782).
 *
 * Privacy: the roster is LOCAL-ONLY — stored in browser storage under
 * {@link ROSTER_STORAGE_KEY}, never sent anywhere, no server copy. `id` is an
 * operator-chosen employee id (never a national id) and `displayName` is
 * optional, so a roster can be pseudonymous. {@link exportRosterJson} makes a
 * deliberate portable copy; {@link deleteRoster} erases the local one, which
 * is the whole deletion story because nothing was uploaded.
 *
 * Safety: import only parses/validates and {@link diffRoster} only previews
 * added/changed/removed/unchanged — an import NEVER creates or cancels
 * streams. Only an explicitly confirmed diff yields a *draft* payroll run
 * ({@link confirmDiffToDraftRun}); no stream changes until that run is
 * separately approved/executed. Leavers become "end-date-stream", never
 * cancellations, so accrued pay stays withdrawable.
 * Amounts are bigint smallest token units, like the rest of the app.
 */

export type RosterStatus = "active" | "ended";

export interface RosterEmployee {
  id: string; // operator-chosen, unique; NOT a national id
  displayName?: string;
  payoutAddress: string;
  assetId: string;
  salaryPerPeriod: bigint; // smallest units, > 0
  periodSeconds: number; // e.g. 2_592_000 ≈ 30 days
  department?: string;
  startDate: string; // YYYY-MM-DD, first working day (inclusive)
  endDate?: string; // YYYY-MM-DD, last working day (inclusive)
  status: RosterStatus;
}

export interface RosterRowError {
  line: number; // 1-based CSV line (header = 1) or JSON row index
  field: string;
  message: string;
}

export interface RosterWarning {
  line?: number;
  field?: string;
  message: string;
  employeeIds?: string[];
}

export interface RosterParseResult {
  employees: RosterEmployee[]; // valid rows only; error rows excluded
  errors: RosterRowError[];
  warnings: RosterWarning[];
  ok: boolean; // no row errors; import may be previewed/confirmed
}

// --- Salary -> per-second rate ---------------------------------------------

export interface SalaryRate {
  ratePerSecond: bigint; // floor(salary / periodSeconds)
  remainder: bigint; // salary - ratePerSecond * periodSeconds
  effectivePerPeriod: bigint; // what a full period actually streams
  /** Rounding is explicit: rate floors, remainder is NOT streamed and stays
   *  with the employer (never silently rounded up). Surface it in the UI. */
  remainderKeptBy: "employer";
}

export function salaryToRate(salaryPerPeriod: bigint, periodSeconds: number): SalaryRate {
  if (salaryPerPeriod <= 0n) throw new Error("salaryPerPeriod must be positive.");
  if (!Number.isSafeInteger(periodSeconds) || periodSeconds <= 0)
    throw new Error("periodSeconds must be a positive whole number.");
  const ratePerSecond = salaryPerPeriod / BigInt(periodSeconds); // bigint division floors
  const effectivePerPeriod = ratePerSecond * BigInt(periodSeconds);
  return { ratePerSecond, remainder: salaryPerPeriod - effectivePerPeriod,
    effectivePerPeriod, remainderKeptBy: "employer" };
}

// --- Row validation shared by CSV + JSON ------------------------------------

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ADDRESS_RE = /^[GC][A-Z2-7]{55}$/; // Stellar G…/C… shape only, no checksum
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
type RawRow = Record<string, unknown>;
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());

function isRealDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Validates one raw row; returns the employee, or null after pushing errors. */
function validateRow(raw: RawRow, line: number, errors: RosterRowError[]): RosterEmployee | null {
  const before = errors.length;
  const err = (field: string, message: string) => errors.push({ line, field, message });
  const id = str(raw.id);
  if (!ID_RE.test(id)) err("id", `Invalid employee id "${id}" (letters, digits, . _ -, max 64).`);
  const payoutAddress = str(raw.payoutAddress);
  if (!ADDRESS_RE.test(payoutAddress))
    err("payoutAddress", "Payout address must be a 56-character Stellar G…/C… address.");
  const assetId = str(raw.assetId);
  if (!assetId || assetId.length > 64) err("assetId", "assetId is required (max 64 characters).");
  let salaryPerPeriod = 0n;
  const salaryText = str(raw.salaryPerPeriod);
  if (!/^-?\d+$/.test(salaryText))
    err("salaryPerPeriod", "salaryPerPeriod must be a whole number of smallest units.");
  else if ((salaryPerPeriod = BigInt(salaryText)) <= 0n)
    err("salaryPerPeriod", "salaryPerPeriod must be positive.");
  const periodSeconds = Number(str(raw.periodSeconds));
  if (!Number.isSafeInteger(periodSeconds) || periodSeconds <= 0)
    err("periodSeconds", "periodSeconds must be a positive whole number.");
  const startDate = str(raw.startDate);
  if (!isRealDate(startDate)) err("startDate", "startDate must be a real date as YYYY-MM-DD.");
  const endDate = str(raw.endDate) || undefined;
  if (endDate !== undefined && !isRealDate(endDate))
    err("endDate", "endDate must be a real date as YYYY-MM-DD.");
  if (endDate && isRealDate(startDate) && endDate < startDate)
    err("endDate", "endDate is before startDate.");
  const status = str(raw.status).toLowerCase() || "active";
  if (status !== "active" && status !== "ended")
    err("status", `status must be "active" or "ended", got "${status}".`);
  if (status === "ended" && !endDate) err("endDate", "An ended employee needs an endDate.");
  if (salaryPerPeriod > 0n && Number.isSafeInteger(periodSeconds) && periodSeconds > 0 &&
      salaryPerPeriod / BigInt(periodSeconds) === 0n)
    err("salaryPerPeriod",
      `Salary ${salaryPerPeriod} over ${periodSeconds}s floors to a zero per-second rate — the employee would receive nothing. Increase the salary (at least ${periodSeconds} smallest units) or shorten the period.`);
  if (errors.length > before) return null;
  const employee: RosterEmployee = { id, displayName: str(raw.displayName) || undefined,
    payoutAddress, assetId, salaryPerPeriod, periodSeconds,
    department: str(raw.department) || undefined, startDate, endDate,
    status: status as RosterStatus };
  for (const k of Object.keys(employee) as (keyof RosterEmployee)[])
    if (employee[k] === undefined) delete employee[k]; // omit, don't set undefined
  return employee;
}

/** Duplicate-id errors; duplicate-address warnings (warn only, never merge). */
function finishParse(rows: { raw: RawRow; line: number }[], errors: RosterRowError[]): RosterParseResult {
  const employees: RosterEmployee[] = [];
  const seenIds = new Map<string, number>();
  for (const { raw, line } of rows) {
    const emp = validateRow(raw, line, errors);
    if (!emp) continue;
    if (seenIds.has(emp.id)) {
      errors.push({ line, field: "id",
        message: `Duplicate employee id "${emp.id}" (first on line ${seenIds.get(emp.id)}).` });
      continue;
    }
    seenIds.set(emp.id, line);
    employees.push(emp);
  }
  const byAddress = new Map<string, string[]>();
  for (const e of employees)
    byAddress.set(e.payoutAddress, [...(byAddress.get(e.payoutAddress) ?? []), e.id]);
  const warnings: RosterWarning[] = [...byAddress].filter(([, ids]) => ids.length > 1)
    .map(([address, ids]) => ({ field: "payoutAddress", employeeIds: ids,
      message: `Employees ${ids.join(", ")} share payout address ${address}; kept separate, not merged.` }));
  for (const e of employees) {
    const { ratePerSecond, remainder } = salaryToRate(e.salaryPerPeriod, e.periodSeconds);
    if (remainder > 0n)
      warnings.push({ field: "salaryPerPeriod", employeeIds: [e.id],
        message: `${e.id}: rate floors to ${ratePerSecond}/s; ${remainder} smallest units per period stay with the employer and are not streamed.` });
  }
  errors.sort((a, b) => a.line - b.line);
  return { employees, errors, warnings, ok: errors.length === 0 };
}

// --- CSV import (RFC 4180-ish: BOM, CRLF, quoted commas/newlines) -----------

const CSV_COLUMNS = ["id", "displayName", "payoutAddress", "assetId", "salaryPerPeriod",
  "periodSeconds", "department", "startDate", "endDate", "status"] as const;
const REQUIRED_COLUMNS = ["id", "payoutAddress", "assetId", "salaryPerPeriod", "periodSeconds", "startDate"];

/** Splits CSV into records with 1-based starting line numbers. */
function parseCsvRecords(text: string): { cells: string[]; line: number }[] {
  const src = text.replace(/^\uFEFF/, ""); // strip BOM
  const records: { cells: string[]; line: number }[] = [];
  let cells: string[] = [], cell = "", inQuotes = false, line = 1, recordLine = 1;
  const endRecord = () => {
    cells.push(cell); cell = "";
    if (cells.some((c) => c.trim() !== "")) records.push({ cells, line: recordLine });
    cells = [];
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else { if (ch === "\n") line++; cell += ch; }
    } else if (ch === '"' && cell === "") inQuotes = true;
    else if (ch === ",") { cells.push(cell); cell = ""; }
    else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endRecord(); line++; recordLine = line;
    } else cell += ch;
  }
  if (inQuotes) throw new Error(`CSV line ${recordLine}: unterminated quoted field.`);
  if (cell !== "" || cells.length) endRecord();
  return records;
}

const parseFailure = (field: string, message: string): RosterParseResult =>
  ({ employees: [], warnings: [], ok: false, errors: [{ line: 1, field, message }] });

/**
 * Roster CSV with a header row naming columns (any order, case-insensitive):
 * id,displayName,payoutAddress,assetId,salaryPerPeriod,periodSeconds,
 * department,startDate,endDate,status. Row problems land in `errors`, never
 * throw. Parsing alone changes nothing on-chain.
 */
export function parseRosterCsv(text: string): RosterParseResult {
  let records: { cells: string[]; line: number }[];
  try { records = parseCsvRecords(text); }
  catch (e) { return parseFailure("csv", e instanceof Error ? e.message : String(e)); }
  if (!records.length) return parseFailure("csv", "CSV is empty; a header row is required.");
  const header = records[0].cells.map((c) => c.trim());
  const indexOf = new Map<string, number>();
  header.forEach((name, i) => {
    const canonical = CSV_COLUMNS.find((c) => c.toLowerCase() === name.toLowerCase());
    if (canonical) indexOf.set(canonical, i);
  });
  const missing = REQUIRED_COLUMNS.filter((c) => !indexOf.has(c));
  if (missing.length)
    return parseFailure("csv", `Missing required column(s): ${missing.join(", ")}.`);
  const errors: RosterRowError[] = [];
  const rows = records.slice(1).map(({ cells, line }) => {
    if (cells.length > header.length)
      errors.push({ line, field: "csv", message: `Expected ${header.length} columns, got ${cells.length}.` });
    const raw: RawRow = {};
    for (const col of CSV_COLUMNS) {
      const i = indexOf.get(col);
      if (i !== undefined) raw[col] = (cells[i] ?? "").trim();
    }
    return { raw, line };
  });
  return finishParse(rows, errors);
}

/** Roster JSON: array of employee objects, or `{ employees: [...] }`.
 *  Salary may be a string or safe-integer number. */
export function parseRosterJson(text: string): RosterParseResult {
  let data: unknown;
  try { data = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { return parseFailure("json", "Invalid JSON."); }
  const list = Array.isArray(data) ? data : (data as { employees?: unknown })?.employees;
  if (!Array.isArray(list))
    return parseFailure("json", "Expected a JSON array or { employees: [...] }.");
  const errors: RosterRowError[] = [];
  const rows = list.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      errors.push({ line: i + 1, field: "json", message: "Each employee must be an object." });
    return { raw: (item ?? {}) as RawRow, line: i + 1 };
  });
  return finishParse(rows, errors);
}

// --- Diff preview + confirmed draft payroll run ------------------------------

export interface RosterFieldChange { field: string; from: string | undefined; to: string | undefined; }

export interface RosterChange {
  id: string;
  previous: RosterEmployee;
  employee: RosterEmployee;
  changes: RosterFieldChange[];
  sensitive: boolean; // payoutAddress changed: needs its own explicit confirmation
}

export interface RosterDiff {
  added: RosterEmployee[];
  changed: RosterChange[];
  removed: RosterEmployee[];
  unchanged: string[]; // employee ids
  requiresSensitiveConfirmation: boolean;
  errors: RosterRowError[]; // import row errors; non-empty blocks confirmation
}

const DIFF_FIELDS = ["displayName", "payoutAddress", "assetId", "salaryPerPeriod",
  "periodSeconds", "department", "startDate", "endDate", "status"] as const;
const fieldText = (e: RosterEmployee, f: (typeof DIFF_FIELDS)[number]) =>
  e[f] === undefined ? undefined : String(e[f]);

/** Pure preview of imported vs current roster. Changes nothing by itself. */
export function diffRoster(current: RosterEmployee[], imported: RosterEmployee[]): RosterDiff {
  const cur = new Map(current.map((e) => [e.id, e]));
  const imp = new Map(imported.map((e) => [e.id, e]));
  const diff: RosterDiff = { added: [], changed: [], removed: [], unchanged: [],
    requiresSensitiveConfirmation: false, errors: [] };
  for (const e of imported) {
    const prev = cur.get(e.id);
    if (!prev) { diff.added.push(e); continue; }
    const changes = DIFF_FIELDS.filter((f) => fieldText(prev, f) !== fieldText(e, f))
      .map((f) => ({ field: f, from: fieldText(prev, f), to: fieldText(e, f) }));
    if (!changes.length) diff.unchanged.push(e.id);
    else {
      const sensitive = changes.some((c) => c.field === "payoutAddress");
      diff.changed.push({ id: e.id, previous: prev, employee: e, changes, sensitive });
      if (sensitive) diff.requiresSensitiveConfirmation = true;
    }
  }
  for (const e of current) if (!imp.has(e.id)) diff.removed.push(e);
  return diff;
}

/** Import preview: diff + parse outcome; `canConfirm` false on any row error. */
export function previewRosterImport(current: RosterEmployee[], parsed: RosterParseResult) {
  const diff = { ...diffRoster(current, parsed.employees), errors: parsed.errors };
  return { diff, errors: parsed.errors, warnings: parsed.warnings, canConfirm: parsed.ok };
}

export type DraftActionType = "create-stream" | "adjust-stream" | "end-date-stream";

export interface DraftPayrollAction {
  type: DraftActionType;
  employeeId: string;
  payoutAddress: string;
  assetId: string;
  salaryPerPeriod?: bigint;
  periodSeconds?: number;
  ratePerSecond?: bigint;
  remainder?: bigint;
  effectiveDate: string | null; // startDate create/adjust; endDate end-date (null = at approval)
  sensitive: boolean;
  linkedChange: { kind: "added" | "changed" | "removed"; employeeId: string;
    changes?: RosterFieldChange[] }; // roster change this action came from
}

export interface DraftPayrollRun {
  id: string; // deterministic from diff content: same diff, same id
  status: "draft";
  actions: DraftPayrollAction[];
}

function streamFields(e: RosterEmployee) {
  const { ratePerSecond, remainder } = salaryToRate(e.salaryPerPeriod, e.periodSeconds);
  return { payoutAddress: e.payoutAddress, assetId: e.assetId,
    salaryPerPeriod: e.salaryPerPeriod, periodSeconds: e.periodSeconds, ratePerSecond, remainder };
}

function draftId(diff: RosterDiff): string {
  const canonical = JSON.stringify({ a: diff.added.map((e) => e.id),
    c: diff.changed.map((c) => [c.id, c.changes]), r: diff.removed.map((e) => e.id) });
  let hash = 0x811c9dc5; // FNV-1a, enough for a stable draft label
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `draft-${hash.toString(16).padStart(8, "0")}`;
}

/**
 * Turns a previewed diff into a DRAFT payroll run. Throws unless explicitly
 * confirmed, plus `sensitiveConfirmed` when any payout address changed; row
 * errors block. The draft changes no streams — approval/execution is a
 * separate step. Removed/newly-ended employees get "end-date-stream" (never
 * cancel); already-ended additions need no stream and produce no action.
 */
export function confirmDiffToDraftRun(diff: RosterDiff,
  opts: { confirmed: boolean; sensitiveConfirmed?: boolean }): DraftPayrollRun {
  if (diff.errors.length)
    throw new Error(`Import has ${diff.errors.length} row error(s); fix them before confirming.`);
  if (!opts.confirmed)
    throw new Error("Diff must be explicitly confirmed before a draft run is created.");
  if (diff.requiresSensitiveConfirmation && !opts.sensitiveConfirmed)
    throw new Error("A payout address changed; sensitive changes need explicit confirmation.");
  for (const e of [...diff.added, ...diff.changed.map((c) => c.employee)])
    if (e.status === "active" && salaryToRate(e.salaryPerPeriod, e.periodSeconds).ratePerSecond === 0n)
      throw new Error(`${e.id}: salary ${e.salaryPerPeriod} over ${e.periodSeconds}s floors to a zero rate — the employee would receive nothing. Fix the salary before confirming.`);
  const actions: DraftPayrollAction[] = [];
  for (const e of diff.added) {
    if (e.status === "ended") continue;
    actions.push({ type: "create-stream", employeeId: e.id, ...streamFields(e),
      effectiveDate: e.startDate, sensitive: false,
      linkedChange: { kind: "added", employeeId: e.id } });
  }
  for (const c of diff.changed) {
    const ended = c.employee.status === "ended";
    actions.push({ type: ended ? "end-date-stream" : "adjust-stream", employeeId: c.id,
      ...streamFields(c.employee), sensitive: c.sensitive,
      effectiveDate: ended ? (c.employee.endDate ?? null) : c.employee.startDate,
      linkedChange: { kind: "changed", employeeId: c.id, changes: c.changes } });
  }
  for (const e of diff.removed)
    actions.push({ type: "end-date-stream", employeeId: e.id, payoutAddress: e.payoutAddress,
      assetId: e.assetId, effectiveDate: e.endDate ?? null, sensitive: false,
      linkedChange: { kind: "removed", employeeId: e.id } });
  return { id: draftId(diff), status: "draft", actions };
}

// --- Mid-period joiner/leaver pro-rating -------------------------------------

/**
 * Amount streamed for the overlap of the active interval [startDate, endDate
 * inclusive] with half-open period [periodStart, periodEnd), at the floored
 * per-second rate — a joiner/leaver preview matching what a stream would
 * actually pay, remainder kept by the employer. Dates YYYY-MM-DD (UTC).
 */
export function proratedAmount(employee: RosterEmployee, periodStart: string, periodEnd: string): bigint {
  if (!isRealDate(periodStart) || !isRealDate(periodEnd) || periodEnd <= periodStart)
    throw new Error("periodStart/periodEnd must be YYYY-MM-DD with periodEnd after periodStart.");
  const day = 86_400_000;
  const from = Math.max(Date.parse(`${employee.startDate}T00:00:00Z`),
    Date.parse(`${periodStart}T00:00:00Z`));
  const activeUntil = employee.endDate ? Date.parse(`${employee.endDate}T00:00:00Z`) + day : Infinity;
  const to = Math.min(activeUntil, Date.parse(`${periodEnd}T00:00:00Z`));
  if (to <= from) return 0n;
  const overlapSeconds = BigInt(Math.round((to - from) / 1000));
  return salaryToRate(employee.salaryPerPeriod, employee.periodSeconds).ratePerSecond * overlapSeconds;
}

// --- Local-only storage, export, delete, filter ------------------------------

/** Key prefix; the saved roster is scoped per wallet (see rosterStorageKey). */
export const ROSTER_STORAGE_KEY = "streampay.payroll-roster.v1"; // local only, never synced

/**
 * Storage key for one wallet's roster, or null without a wallet. Roster
 * data (names, payout addresses) must never be shared across wallets on
 * the same browser, so there is deliberately no global fallback key.
 */
export function rosterStorageKey(walletAddress: string | null | undefined): string | null {
  const wallet = walletAddress?.trim();
  return wallet ? `${ROSTER_STORAGE_KEY}.${encodeURIComponent(wallet)}` : null;
}
export const ROSTER_FORMAT_VERSION = 1;

export interface RosterStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Versioned serialization (salary as string); also the export format. */
export function serializeRoster(employees: RosterEmployee[]): string {
  return JSON.stringify({ version: ROSTER_FORMAT_VERSION,
    employees: employees.map((e) => ({ ...e, salaryPerPeriod: e.salaryPerPeriod.toString() })) });
}

/** Portable export to save/share deliberately. Contains payout addresses — sensitive. */
export function exportRosterJson(employees: RosterEmployee[]): string {
  return JSON.stringify(JSON.parse(serializeRoster(employees)), null, 2);
}

const FORMULA_LEAD_RE = /^[\s\t\r\n]*[=+\-@]/;

function csvCell(value: string): string {
  const safe = FORMULA_LEAD_RE.test(value) ? `'${value}` : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function exportRosterCsv(employees: RosterEmployee[]): string {
  const header =
    "id,displayName,payoutAddress,assetId,salaryPerPeriod,periodSeconds,department,startDate,endDate,status";
  const rows = employees.map((e) =>
    [
      csvCell(e.id),
      csvCell(e.displayName ?? ""),
      csvCell(e.payoutAddress),
      csvCell(e.assetId),
      csvCell(e.salaryPerPeriod.toString()),
      csvCell(String(e.periodSeconds)),
      csvCell(e.department ?? ""),
      csvCell(e.startDate),
      csvCell(e.endDate ?? ""),
      csvCell(e.status),
    ].join(","),
  );
  return [header, ...rows].join("\n");
}

export function deserializeRoster(text: string): RosterEmployee[] {
  let data: { version?: unknown; employees?: unknown };
  try { data = JSON.parse(text); } catch { throw new Error("Stored roster is not valid JSON."); }
  if (data?.version !== ROSTER_FORMAT_VERSION)
    throw new Error(`Unsupported roster format version: ${String(data?.version)}.`);
  const parsed = parseRosterJson(JSON.stringify(data.employees ?? []));
  if (!parsed.ok) throw new Error("Stored roster is invalid: " +
    parsed.errors.map((e) => `row ${e.line} ${e.field}: ${e.message}`).join("; "));
  return parsed.employees;
}

export function saveRoster(storage: RosterStorageLike, employees: RosterEmployee[],
  walletAddress: string | null | undefined): void {
  const key = rosterStorageKey(walletAddress);
  if (!key) throw new Error("Connect a wallet before saving a roster; rosters are stored per wallet.");
  storage.setItem(key, serializeRoster(employees));
}

export function loadRoster(storage: RosterStorageLike,
  walletAddress: string | null | undefined): RosterEmployee[] {
  const key = rosterStorageKey(walletAddress);
  if (!key) return [];
  const text = storage.getItem(key);
  return text === null ? [] : deserializeRoster(text);
}

/** Erases this wallet's local roster — the only copy, unless exported. */
export function deleteRoster(storage: RosterStorageLike,
  walletAddress: string | null | undefined): void {
  const key = rosterStorageKey(walletAddress);
  if (key) storage.removeItem(key);
}

export function filterRoster(employees: RosterEmployee[],
  filter: { query?: string; department?: string; status?: RosterStatus } = {}): RosterEmployee[] {
  const q = filter.query?.trim().toLowerCase();
  return employees.filter((e) =>
    (!filter.status || e.status === filter.status) &&
    (!filter.department || e.department?.toLowerCase() === filter.department.toLowerCase()) &&
    (!q || [e.id, e.displayName, e.department, e.payoutAddress]
      .some((v) => v?.toLowerCase().includes(q))));
}
