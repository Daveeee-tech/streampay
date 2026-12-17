import { describe, expect, it } from "vitest";
import {
  confirmDiffToDraftRun, deleteRoster, deserializeRoster, diffRoster, exportRosterJson,
  filterRoster, loadRoster, parseRosterCsv, parseRosterJson, previewRosterImport,
  proratedAmount, salaryToRate, saveRoster, serializeRoster, ROSTER_STORAGE_KEY,
  type RosterEmployee,
} from "./payroll-roster.ts";

const addr = (ch: string) => `G${ch.repeat(55)}`;
const MONTH = 2_592_000; // 30 days
const HEADER = "id,displayName,payoutAddress,assetId,salaryPerPeriod,periodSeconds,department,startDate,endDate,status";
const emp = (over: Partial<RosterEmployee> = {}): RosterEmployee => ({
  id: "emp-1", displayName: "Ada Lovelace", payoutAddress: addr("A"), assetId: "XLM",
  salaryPerPeriod: 2_592_000_000n, periodSeconds: MONTH, department: "Engineering",
  startDate: "2026-01-01", status: "active", ...over,
});

describe("salaryToRate rounding", () => {
  it("floors the rate and keeps the remainder with the employer", () => {
    // 1000 units over 3 seconds: 333/s streams 999, 1 unit is not streamed.
    expect(salaryToRate(1000n, 3)).toEqual({ ratePerSecond: 333n, remainder: 1n,
      effectivePerPeriod: 999n, remainderKeptBy: "employer" });
    expect(salaryToRate(2_592_000_000n, MONTH).remainder).toBe(0n);
    expect(() => salaryToRate(0n, MONTH)).toThrow(/positive/);
    expect(() => salaryToRate(100n, 0)).toThrow(/positive/);
  });
});

describe("CSV/JSON import", () => {
  it("handles BOM, CRLF and quoted commas/escaped quotes", () => {
    const csv = "\uFEFF" + HEADER + "\r\n" +
      `emp-1,"Lovelace, Ada ""The Countess""",${addr("A")},XLM,2592000000,${MONTH},Engineering,2026-01-01,,active\r\n` +
      `emp-2,,${addr("B")},USDC,1000000,604800,,2026-02-01,2026-03-01,ended\r\n`;
    const result = parseRosterCsv(csv);
    expect(result.ok).toBe(true);
    expect(result.employees).toHaveLength(2);
    expect(result.employees[0].displayName).toBe('Lovelace, Ada "The Countess"');
    expect(result.employees[0].salaryPerPeriod).toBe(2_592_000_000n);
    expect(result.employees[1]).toMatchObject({ status: "ended", endDate: "2026-03-01" });
    expect(result.employees[1].displayName).toBeUndefined();
  });

  it("reports row errors with line/field and excludes bad rows", () => {
    const csv = [HEADER,
      `emp-1,Ok,${addr("A")},XLM,1000,100,,2026-01-01,,active`,
      `emp-2,Neg,${addr("B")},XLM,-5,100,,2026-01-01,,active`,
      `emp-3,Zero,${addr("C")},XLM,0,100,,2026-01-01,,active`,
      `emp-4,BadAddr,not-an-address,XLM,1000,100,,2026-01-01,,active`,
      `emp-5,BadDate,${addr("D")},XLM,1000,100,,2026-02-30,,active`,
      `emp-1,Dupe,${addr("E")},XLM,1000,100,,2026-01-01,,active`,
      `emp-6,EndedNoDate,${addr("F")},XLM,1000,100,,2026-01-01,,ended`,
    ].join("\n");
    const result = parseRosterCsv(csv);
    expect(result.ok).toBe(false);
    expect(result.employees.map((e) => e.id)).toEqual(["emp-1"]);
    expect(result.errors.map((e) => [e.line, e.field])).toEqual([
      [3, "salaryPerPeriod"], [4, "salaryPerPeriod"], [5, "payoutAddress"],
      [6, "startDate"], [7, "id"], [8, "endDate"],
    ]);
  });

  it("warns (not merges) when two employees share a payout address", () => {
    const result = parseRosterCsv([HEADER,
      `emp-1,One,${addr("A")},XLM,1000,100,,2026-01-01,,active`,
      `emp-2,Two,${addr("A")},XLM,2000,100,,2026-01-01,,active`,
    ].join("\n"));
    expect(result.ok).toBe(true);
    expect(result.employees).toHaveLength(2);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0].employeeIds).toEqual(["emp-1", "emp-2"]);
    expect(result.warnings[0].message).toMatch(/not merged/);
  });

  it("JSON: array and {employees} forms, string or number salary", () => {
    const row = { id: "emp-1", payoutAddress: addr("A"), assetId: "XLM",
      salaryPerPeriod: "1000", periodSeconds: 100, startDate: "2026-01-01" };
    expect(parseRosterJson(JSON.stringify([row])).employees[0].salaryPerPeriod).toBe(1000n);
    expect(parseRosterJson(JSON.stringify({ employees: [{ ...row, salaryPerPeriod: 1000 }] })).ok).toBe(true);
    expect(parseRosterJson("not json").ok).toBe(false);
    expect(parseRosterJson("{}").errors[0].field).toBe("json");
  });
});

describe("diff preview", () => {
  const current = [emp(),
    emp({ id: "emp-2", payoutAddress: addr("B"), salaryPerPeriod: 1000n }),
    emp({ id: "emp-3", payoutAddress: addr("C") })];
  const imported = [emp(), // unchanged
    emp({ id: "emp-2", payoutAddress: addr("D"), salaryPerPeriod: 2000n }), // sensitive
    emp({ id: "emp-4", payoutAddress: addr("E") })]; // added; emp-3 removed

  it("classifies added/changed/removed/unchanged exactly", () => {
    const diff = diffRoster(current, imported);
    expect(diff.added.map((e) => e.id)).toEqual(["emp-4"]);
    expect(diff.removed.map((e) => e.id)).toEqual(["emp-3"]);
    expect(diff.unchanged).toEqual(["emp-1"]);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0]).toMatchObject({ id: "emp-2", sensitive: true });
    expect(diff.changed[0].changes).toEqual([
      { field: "payoutAddress", from: addr("B"), to: addr("D") },
      { field: "salaryPerPeriod", from: "1000", to: "2000" },
    ]);
    expect(diff.requiresSensitiveConfirmation).toBe(true);
  });

  it("re-importing the same roster is a no-op", () => {
    const diff = diffRoster(current, current.map((e) => ({ ...e })));
    expect(diff.added).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.unchanged).toEqual(["emp-1", "emp-2", "emp-3"]);
    expect(confirmDiffToDraftRun(diff, { confirmed: true }))
      .toMatchObject({ status: "draft", actions: [] });
  });

  it("row errors block confirmation", () => {
    const parsed = parseRosterCsv(`${HEADER}\nemp-9,Bad,nope,XLM,1000,100,,2026-01-01,,active`);
    const preview = previewRosterImport(current, parsed);
    expect(preview.canConfirm).toBe(false);
    expect(() => confirmDiffToDraftRun(preview.diff, { confirmed: true })).toThrow(/row error/);
  });
});

describe("confirmDiffToDraftRun", () => {
  const current = [emp(), emp({ id: "emp-3", payoutAddress: addr("C") })];
  const imported = [emp({ payoutAddress: addr("D") }), // sensitive address change
    emp({ id: "emp-4", payoutAddress: addr("E"), startDate: "2026-02-01" })]; // emp-3 removed

  it("requires explicit confirmation, and separate sensitive confirmation", () => {
    const diff = diffRoster(current, imported);
    expect(() => confirmDiffToDraftRun(diff, { confirmed: false })).toThrow(/explicitly confirmed/);
    expect(() => confirmDiffToDraftRun(diff, { confirmed: true })).toThrow(/sensitive/);
  });

  it("generates a linked draft run; removed = end-date, never cancel", () => {
    const diff = diffRoster(current, imported);
    const run = confirmDiffToDraftRun(diff, { confirmed: true, sensitiveConfirmed: true });
    expect(run.status).toBe("draft");
    expect(run.id).toMatch(/^draft-[0-9a-f]{8}$/);
    expect(confirmDiffToDraftRun(diff, { confirmed: true, sensitiveConfirmed: true }).id).toBe(run.id);
    expect(run.actions.map((a) => [a.type, a.employeeId])).toEqual([
      ["create-stream", "emp-4"], ["adjust-stream", "emp-1"], ["end-date-stream", "emp-3"],
    ]);
    expect(run.actions[0]).toMatchObject({ effectiveDate: "2026-02-01",
      payoutAddress: addr("E"), ratePerSecond: 1000n, remainder: 0n });
    expect(run.actions[0].linkedChange).toEqual({ kind: "added", employeeId: "emp-4" });
    expect(run.actions[1].sensitive).toBe(true);
    expect(run.actions[1].linkedChange.changes?.[0].field).toBe("payoutAddress");
    expect(run.actions[2].effectiveDate).toBeNull(); // end-date at run approval
    expect(run.actions.some((a) => (a.type as string).includes("cancel"))).toBe(false);
  });

  it("newly-ended employees end-date their stream at endDate", () => {
    const diff = diffRoster([emp()], [emp({ status: "ended", endDate: "2026-03-15" })]);
    const run = confirmDiffToDraftRun(diff, { confirmed: true });
    expect(run.actions).toHaveLength(1);
    expect(run.actions[0]).toMatchObject({ type: "end-date-stream", effectiveDate: "2026-03-15" });
  });
});

describe("proratedAmount", () => {
  const worker = emp({ salaryPerPeriod: 1000n * BigInt(MONTH) }); // rate 1000/s exactly
  it("full period, mid-period joiner and leaver", () => {
    expect(proratedAmount(worker, "2026-01-01", "2026-01-31")).toBe(1000n * BigInt(MONTH));
    const joiner = { ...worker, startDate: "2026-01-16" }; // 15 of 30 days
    expect(proratedAmount(joiner, "2026-01-01", "2026-01-31")).toBe(1000n * BigInt(MONTH / 2));
    const leaver = { ...worker, status: "ended" as const, endDate: "2026-01-15" }; // incl. 15th
    expect(proratedAmount(leaver, "2026-01-01", "2026-01-31")).toBe(1000n * BigInt(MONTH / 2));
    expect(proratedAmount(joiner, "2025-12-01", "2026-01-01")).toBe(0n);
    expect(() => proratedAmount(worker, "2026-01-31", "2026-01-01")).toThrow();
  });
});

describe("local-only storage, export/delete, filter", () => {
  it("round-trips versioned serialization and storage helpers", () => {
    const roster = [emp(), emp({ id: "emp-2", payoutAddress: addr("B") })];
    expect(deserializeRoster(serializeRoster(roster))).toEqual(roster);
    expect(JSON.parse(exportRosterJson(roster)).version).toBe(1);
    expect(() => deserializeRoster('{"version":99,"employees":[]}')).toThrow(/version/);
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    const walletA = addr("A"); const walletB = addr("B");
    expect(loadRoster(storage, walletA)).toEqual([]);
    saveRoster(storage, roster, walletA);
    // Scoped per wallet: never the old global key, invisible to others.
    expect(store.has(ROSTER_STORAGE_KEY)).toBe(false);
    expect(loadRoster(storage, walletA)).toEqual(roster);
    expect(loadRoster(storage, walletB)).toEqual([]);
    expect(loadRoster(storage, null)).toEqual([]);
    expect(() => saveRoster(storage, roster, null)).toThrow(/per wallet/);
    deleteRoster(storage, walletB); // cannot delete another wallet's roster
    expect(loadRoster(storage, walletA)).toEqual(roster);
    deleteRoster(storage, walletA);
    expect(loadRoster(storage, walletA)).toEqual([]);
  });

  it("filters by query, department and status", () => {
    const roster = [emp(),
      emp({ id: "emp-2", displayName: "Grace", department: "Ops", payoutAddress: addr("B") }),
      emp({ id: "emp-3", status: "ended", endDate: "2026-01-31", payoutAddress: addr("C") })];
    expect(filterRoster(roster, { query: "grace" }).map((e) => e.id)).toEqual(["emp-2"]);
    expect(filterRoster(roster, { department: "engineering", status: "active" })
      .map((e) => e.id)).toEqual(["emp-1"]);
    expect(filterRoster(roster, { status: "ended" }).map((e) => e.id)).toEqual(["emp-3"]);
    expect(filterRoster(roster)).toHaveLength(3);
  });
});

describe("zero-rate salary block", () => {
  it("rejects a salary that floors to rate 0 at import", () => {
    const csv = [HEADER, `emp-9,,${addr("A")},XLM,100,${MONTH},,2026-01-01,,active`].join("\n");
    const parsed = parseRosterCsv(csv);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors[0].message).toMatch(/zero per-second rate/);
  });
});
