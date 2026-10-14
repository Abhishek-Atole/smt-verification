import { beforeAll, describe, expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// routes/bom.ts imports @workspace/db, which constructs a pg Pool at module load. No query ever
// runs here, but the module graph needs the env present. Same prelude as __tests__/bom-writes.ts.
process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = "api-server-bom-sr-no-test-secret-value";
process.env.JWT_ADMIN_SECRET = "api-server-bom-sr-no-test-ADMIN-secret-value";
process.env.ALLOWED_ORIGINS = "http://localhost:5173";
process.env.NODE_ENV = "development";

// Imported dynamically, NOT statically: a static import is hoisted above the env assignments
// above, and @workspace/db would then initialize without a DATABASE_URL.
let assignSrNo: typeof import("../routes/bom")["assignSrNo"];
let findHeaderRow: typeof import("../routes/bom")["findHeaderRow"];
let parseBomWorkbook: typeof import("../routes/bom")["parseBomWorkbook"];
let sheetRowsToItems: typeof import("../routes/bom")["sheetRowsToItems"];

beforeAll(async () => {
  ({ assignSrNo, findHeaderRow, parseBomWorkbook, sheetRowsToItems } = await import("../routes/bom"));
});

describe("assignSrNo — Feature 2.2/2.3", () => {
  test("a fully numbered file is left exactly as it was", () => {
    const result = assignSrNo(["1", "2", "3"], false);
    expect(result.srNumbers).toEqual(["1", "2", "3"]);
    expect(result.generated).toEqual([false, false, false]);
    expect(result.duplicates).toEqual([]);
  });

  test("a file with no Sr No column is numbered 1..N in file order", () => {
    const result = assignSrNo(["", "", ""], false);
    expect(result.srNumbers).toEqual(["1", "2", "3"]);
    expect(result.generated).toEqual([true, true, true]);
    expect(result.duplicates).toEqual([]);
  });

  test("blank entries are filled by position, skipping the numbers the file already uses", () => {
    // Naive position-based numbering would give this row "2" and collide with nothing — but a file
    // numbered 1,_,3,_,5 must not have its blanks land on numbers it already spent.
    const result = assignSrNo(["1", "", "3", "", "5"], false);
    expect(result.srNumbers).toEqual(["1", "2", "3", "4", "5"]);
    expect(result.generated).toEqual([false, true, false, true, false]);
  });

  test("duplicates in the FILE are reported, never silently repaired", () => {
    const result = assignSrNo(["1", "1", "2"], false);
    expect(result.srNumbers).toEqual(["1", "1", "2"]);
    expect(result.duplicates).toEqual(["1"]);
    expect(result.generated).toEqual([false, false, false]);
  });

  test("renumbering is opt-in and takes over the whole column", () => {
    const result = assignSrNo(["1", "1", "7"], true);
    expect(result.srNumbers).toEqual(["1", "2", "3"]);
    expect(result.generated).toEqual([true, true, true]);
    expect(result.duplicates).toEqual([]);
  });

  test("nullish entries behave as blanks, not as the string \"null\"", () => {
    const result = assignSrNo([null, undefined, "   "], false);
    expect(result.srNumbers).toEqual(["1", "2", "3"]);
    expect(result.generated).toEqual([true, true, true]);
  });

  test("an empty batch yields empty results rather than throwing", () => {
    expect(assignSrNo([], false)).toEqual({ srNumbers: [], generated: [], duplicates: [] });
  });
});

describe("findHeaderRow — the customer's title block", () => {
  test("skips a title block and lands on the real header", () => {
    const rows = [
      ["", "", "", "BILL OF MATERIAL"],
      ["", "", "", "Format No.: RF/"],
      ["", "", "", "Rev No :- 00"],
      ["CUSTOMER NAME& Part Number: Someone", "", "", "BOM NO:- RD/BOM/INTBUZ/R1.1"],
      ["SR NO", "Feeder Number", "Item Name", "Required Qty"],
      ["1", "YSM-001", "CAPACITOR", "2"],
    ];
    expect(findHeaderRow(rows)).toBe(4);
  });

  test("returns -1 when no row names a Feeder Number column", () => {
    expect(findHeaderRow([["Part", "Qty"], ["a", "1"]])).toBe(-1);
    expect(findHeaderRow([])).toBe(-1);
  });

  test("a stray title-block cell cannot win over the real header", () => {
    // Row 0 mentions Description; only row 2 actually names the feeder column.
    const rows = [["Description"], [], ["Description", "Feeder Number"], ["x", "F1"]];
    expect(findHeaderRow(rows)).toBe(2);
  });
});

describe("sheetRowsToItems — rejections and mapping", () => {
  test("rejects a file with no recognisable header row", () => {
    const result = sheetRowsToItems([["hello"], ["world"]]);
    expect(result.items).toEqual([]);
    expect(result.error).toMatch(/No recognisable header row/);
  });

  test("rejects an empty file", () => {
    expect(sheetRowsToItems([]).error).toMatch(/empty/i);
  });

  test("rejects a header with no data rows", () => {
    const result = sheetRowsToItems([["Feeder Number", "MPN 1"], ["", ""]]);
    expect(result.items).toEqual([]);
    expect(result.error).toMatch(/no data rows/i);
  });

  test("maps the recognised columns and skips blank rows", () => {
    const rows = [
      ["SR NO", "Feeder Number", "MPN 1", "Required Qty", "Make 1"],
      ["1", "F1", "CQ05S8F5600T5E", "4", "Royal Ohm"],
      ["", "", "", "", ""],
      ["2", "F2", "CC0603KRX7R9BB104", "2", "Yageo"],
    ];
    const { items, error } = sheetRowsToItems(rows);
    expect(error).toBeUndefined();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      srNo: "1",
      feederNumber: "F1",
      mpn1: "CQ05S8F5600T5E",
      requiredQty: "4",
      make1: "Royal Ohm",
    });
    expect(items[1].feederNumber).toBe("F2");
  });

  test("reads the Sr No alias spellings the spec lists", () => {
    for (const alias of ["Sr No", "Sr. No.", "S.No", "Serial No", "SL No", "sr no"]) {
      const { items } = sheetRowsToItems([[alias, "Feeder Number"], ["9", "F1"]]);
      expect(items[0].srNo, `alias ${alias}`).toBe("9");
    }
  });
});

describe("the real customer workbook", () => {
  // ESM has no __dirname; the module URL is the only reliable anchor.
  const sample = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../../docs/samples/Intermittent Buzzer E-BOM-Rev-001_1 (1)1 (1).xlsx"
  );

  test("parses end to end — title block skipped, duplicate header skipped, Sr No preserved", async () => {
    const buffer = await readFile(sample);
    const rows = await parseBomWorkbook(buffer);

    // The title block really is there; if this ever stops being true the test should fail loudly
    // rather than quietly stop proving anything.
    expect(rows.length).toBeGreaterThan(5);
    const headerRow = findHeaderRow(rows);
    expect(headerRow).toBeGreaterThan(0);

    const { items, error } = sheetRowsToItems(rows);
    expect(error).toBeUndefined();

    // 8 components. The workbook carries the header row TWICE (rows 3 and 4), which is why this
    // is 8 and not 9 — importing the repeat produced a feeder named "Feeder Number".
    expect(items).toHaveLength(8);
    expect(items.map((i) => i.feederNumber)).toEqual([
      "YSM-001", "YSM-002", "YSM-003", "YSM-004",
      "YSM-005", "YSM-006", "YSM-007", "YSM-008",
    ]);
    // The customer's own sequence jumps 2 -> 13. Preserved verbatim: we fill blanks, we never
    // renumber a file that is already numbered.
    expect(items.map((i) => i.srNo)).toEqual(["1", "2", "13", "14", "15", "16", "17", "18"]);
    // No row survived that is a header in disguise.
    expect(items.some((i) => /^feeder$/i.test(String(i.feederNumber).trim()))).toBe(false);
  });
});
