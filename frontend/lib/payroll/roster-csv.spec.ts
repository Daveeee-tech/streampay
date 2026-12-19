import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  diffRoster,
  escapeCsvCell,
  exportRosterCsv,
  parseRosterCsv,
  type RosterRow,
} from "./roster-csv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SAMPLE_ROSTER: RosterRow[] = [
  {
    employee_id: "EMP-001",
    name: "Alex Chen",
    department: "Engineering",
    stellar_address: "GDGVM37DFUHLLACU3QJO4BIW5OTY3E367DXYLYO45AFB5IVIQJXQ665B",
    monthly_amount_usdc: "5000.00",
    deposit_units: "50000000000",
    duration_seconds: "2592000",
    rate_per_sec: "19290",
    cancelable: true,
  },
  {
    employee_id: "EMP-002",
    name: 'Beatriz "Bea", Santos',
    department: "Product",
    stellar_address: "GB5CBSD2CLXEEFFKEKJ6ZTEYZOSCI7ZKN66PTDHCRIJSZCMJ4NFK32UD",
    monthly_amount_usdc: "6000.00",
    deposit_units: "60000000000",
    duration_seconds: "2592000",
    rate_per_sec: "23148",
    cancelable: false,
  },
];

describe("Payroll CSV roster export & round-trip diff", () => {
  it("round-trips export -> parse -> diff with zero changes", () => {
    const csv = exportRosterCsv(SAMPLE_ROSTER);
    const parsed = parseRosterCsv(csv);
    expect(parsed.errors).toEqual([]);
    expect(parsed.duplicateKeys).toEqual([]);

    const diff = diffRoster(SAMPLE_ROSTER, parsed.rows, parsed.duplicateKeys);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.unchangedCount).toBe(2);
  });

  it("classifies added, removed, and renamed rows with field-level diffs", () => {
    const staged: RosterRow[] = [
      { ...SAMPLE_ROSTER[0], name: "Alex Rivera", monthly_amount_usdc: "5000" },
      {
        employee_id: "EMP-003",
        name: "Carlos Ruiz",
        department: "Design",
        stellar_address: "GBJ6O3HIPTLZIJFAR76AMKSY3IPBEUTSXZKNB6U2J5MHCG6NCIGO4CMI",
        monthly_amount_usdc: "6500.00",
        deposit_units: "65000000000",
        duration_seconds: "2592000",
        rate_per_sec: "25077",
        cancelable: true,
      },
    ];

    const diff = diffRoster(SAMPLE_ROSTER, staged);
    expect(diff.added.map((r) => r.employee_id)).toEqual(["EMP-003"]);
    expect(diff.removed.map((r) => r.employee_id)).toEqual(["EMP-002"]);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0].employee_id).toBe("EMP-001");
    // 5000 vs 5000.00 normalized -> only name changed
    expect(diff.changed[0].changes).toEqual([
      { field: "name", oldValue: "Alex Chen", newValue: "Alex Rivera" },
    ]);
  });

  it("neutralizes formula-injection prefixes (including leading whitespace) and escapes commas/quotes/unicode", () => {
    expect(escapeCsvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(escapeCsvCell(" =SUM(A1:A2)")).toBe("' =SUM(A1:A2)");
    expect(escapeCsvCell("\t=SUM(A1:A2)")).toBe("'\t=SUM(A1:A2)");
    expect(escapeCsvCell("+1234")).toBe("'+1234");
    expect(escapeCsvCell("-cmd")).toBe("'-cmd");
    expect(escapeCsvCell("@evil")).toBe("'@evil");
    expect(escapeCsvCell('José, "Jr."')).toBe('"José, ""Jr."""');
  });

  it("round-trips names with newlines and '=SUM without false changes", () => {
    const specialRows: RosterRow[] = [
      {
        ...SAMPLE_ROSTER[0],
        name: "Alex\nChen",
        department: "=SUM(1,2)",
      },
    ];
    const csv = exportRosterCsv(specialRows);
    const parsed = parseRosterCsv(csv);
    expect(parsed.errors).toEqual([]);
    const diff = diffRoster(specialRows, parsed.rows);
    expect(diff.changed).toEqual([]);
    expect(diff.unchangedCount).toBe(1);
  });

  it("rejects bad cancelable values, empty IDs, and empty amounts with clear errors", () => {
    const badCsv = [
      "employee_id,name,department,stellar_address,monthly_amount_usdc,deposit_units,duration_seconds,rate_per_sec,cancelable",
      ",Alex,Eng,GABC,1000,100,60,1,true",
      "EMP-001,Alex,Eng,GABC,,100,60,1,true",
      "EMP-002,Alex,Eng,GABC,1000,100,60,1,maybe",
    ].join("\n");
    const parsed = parseRosterCsv(badCsv);
    expect(parsed.rows).toEqual([]);
    expect(parsed.errors).toHaveLength(3);
  });

  it("matches the golden CSV fixture exactly", () => {
    const golden = readFileSync(
      path.resolve(__dirname, "../__fixtures__/payroll/roster-golden.csv"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    expect(exportRosterCsv(SAMPLE_ROSTER)).toBe(golden);
  });

  it("flags duplicate employee_id keys and warns on header-only re-import", () => {
    const dupCsv = [
      "employee_id,name,department,stellar_address,monthly_amount_usdc,deposit_units,duration_seconds,rate_per_sec,cancelable",
      "EMP-001,A,Eng,GABC,1000,100,60,1,true",
      "EMP-001,B,Eng,GABC,1000,100,60,1,true",
    ].join("\n");
    const parsedDup = parseRosterCsv(dupCsv);
    expect(parsedDup.duplicateKeys).toEqual(["EMP-001"]);

    const headerOnly = exportRosterCsv([]);
    const parsedEmpty = parseRosterCsv(headerOnly);
    const diffEmpty = diffRoster(SAMPLE_ROSTER, parsedEmpty.rows);
    expect(diffEmpty.removed).toHaveLength(2);
    expect(diffEmpty.warnings[0]).toContain("remove all 2");
  });
});
