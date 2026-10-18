import { beforeAll, describe, expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Phase 0 of the remediation pass. Two claims, both about the CUSTOMER'S OWN FILE rather than a
// tidy synthetic one, because the tidy one is what made the original bug invisible:
//
//   1. the CSV reader must survive a quoted field that contains a newline — the customer's header
//      row carries two of them ("Make/\nSupplier 1"), and splitting on newline first tore that one
//      header row into seven, silently dropping every MPN and Make column, and
//   2. the re-import preview must notice a change to ANY single column, not just the ones that
//      happened to already work.
//
// routes/bom.ts imports @workspace/db, which builds a pg Pool at module load; no query runs, but
// the module graph needs the env. Same prelude as __tests__/bom-sr-no.test.ts.
process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = "api-server-bom-reimport-preview-test-secret";
process.env.JWT_ADMIN_SECRET = "api-server-bom-reimport-preview-ADMIN-secret";
process.env.ALLOWED_ORIGINS = "http://localhost:5173";
process.env.NODE_ENV = "development";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const SAMPLE = path.join(
  REPO_ROOT,
  "docs/samples/Intermittent Buzzer E-BOM-Rev-001_1 (1)1 (1)"
);

// Imported dynamically, NOT statically: a static import is hoisted above the env assignments.
let parseCsvRows: typeof import("../routes/bom")["parseCsvRows"];
let parseBomWorkbook: typeof import("../routes/bom")["parseBomWorkbook"];
let sheetRowsToItems: typeof import("../routes/bom")["sheetRowsToItems"];
let assignSrNo: typeof import("../routes/bom")["assignSrNo"];
let BOM_ITEM_DIFF_FIELDS: typeof import("../lib/bomReimport")["BOM_ITEM_DIFF_FIELDS"];
let diffBomItems: typeof import("../lib/bomReimport")["diffBomItems"];
let toDiffRow: typeof import("../lib/bomReimport")["toDiffRow"];

beforeAll(async () => {
  ({ parseCsvRows, parseBomWorkbook, sheetRowsToItems, assignSrNo } = await import("../routes/bom"));
  ({ BOM_ITEM_DIFF_FIELDS, diffBomItems, toDiffRow } = await import("../lib/bomReimport"));
});

async function csvItems() {
  const text = await readFile(`${SAMPLE}.csv`, "utf8");
  const parsed = sheetRowsToItems(parseCsvRows(text));
  expect(parsed.error).toBeUndefined();
  return parsed.items;
}

async function xlsxItems() {
  const buffer = await readFile(`${SAMPLE}.xlsx`);
  const parsed = sheetRowsToItems(await parseBomWorkbook(buffer));
  expect(parsed.error).toBeUndefined();
  return parsed.items;
}

describe("the customer's real CSV is readable at all", () => {
  test("a quoted field containing a newline does not split the row", () => {
    // The exact shape from the customer's own header. Two of its headers span a line break.
    const rows = parseCsvRows('a,"Make/\nSupplier 1",c\n1,2,3\n');
    expect(rows).toEqual([
      ["a", "Make/\nSupplier 1", "c"],
      ["1", "2", "3"],
    ]);
  });

  test("the header row survives as ONE row of every column", () => {
    return readFile(`${SAMPLE}.csv`, "utf8").then((text) => {
      const header = parseCsvRows(text)[5];
      // Every column of the sheet, including the three that were being torn off.
      expect(header.length).toBeGreaterThanOrEqual(16);
      expect(header.map((h) => h.replace(/\s+/g, " ").trim())).toEqual(
        expect.arrayContaining([
          "SR NO",
          "Feeder Number",
          "Required Qty",
          "Make/ Supplier 1",
          "Make/ Supplier 2",
          "Make/ Supplier 3",
        ])
      );
    });
  });

  test("the file yields its 8 real rows, not 20 fragments", async () => {
    const items = await csvItems();
    expect(items).toHaveLength(8);
    expect(items.map((i) => i.feederNumber)).toEqual([
      "YSM-001",
      "YSM-002",
      "YSM-003",
      "YSM-004",
      "YSM-005",
      "YSM-006",
      "YSM-007",
      "YSM-008",
    ]);
  });

  test("no header fragment is imported as a data row", async () => {
    const items = await csvItems();
    // These were the phantoms the newline split used to produce, one per torn header line.
    for (const phantom of ["Required Qty", ",Reference,Values,Package/"]) {
      expect(items.map((i) => i.srNo)).not.toContain(phantom);
    }
    for (const item of items) {
      expect(item.feederNumber).not.toContain(",");
    }
  });

  test("the Make columns actually populate", async () => {
    const items = await csvItems();
    expect(items[0].make1).toBe("KEMET");
    expect(items[0].make2).toBe("YAGEO");
  });

  test("the sheet's trailing sign-off block is dropped, and named", async () => {
    // Below the last real row ("YSM-008") the sheet carries a bare-PCB row and a sign-off block.
    // None is a BOM line — there is no feeder to scan — but all are non-blank, so keeping them made
    // the re-import refuse the whole file with "missing feeder number".
    const text = await readFile(`${SAMPLE}.csv`, "utf8");
    const parsed = sheetRowsToItems(parseCsvRows(text));

    expect(parsed.error).toBeUndefined();
    expect(parsed.items).toHaveLength(8);
    expect(parsed.ignoredTrailing).toEqual([
      "19",
      "Sr.No.",
      "PREPARED BY- MS. VAI",
    ]);
  });

  test("a dropped row is never given a Sr No", async () => {
    const text = await readFile(`${SAMPLE}.csv`, "utf8");
    const parsed = sheetRowsToItems(parseCsvRows(text));
    const assigned = assignSrNo(parsed.items.map((item) => item.srNo), false);

    // 8 rows in, 8 numbers out — the footer block does not consume sequence numbers.
    expect(assigned.srNumbers).toHaveLength(8);
    expect(assigned.generated).toEqual(new Array(8).fill(false));
  });

  test("a feeder-less row in the MIDDLE still refuses the file", () => {
    // The rule is trailing-only on purpose: a gap in the middle is a real defect in the sheet, and
    // dropping it would silently renumber everything below it.
    const rows = [
      ["SR NO", "Feeder Number", "MPN 1"],
      ["1", "F1", "AAAA"],
      ["2", "", "BBBB"],
      ["3", "F3", "CCCC"],
    ];
    const parsed = sheetRowsToItems(rows);

    expect(parsed.ignoredTrailing).toEqual([]);
    expect(parsed.items).toHaveLength(3);
    // Kept with its blank feeder, so the route refuses the batch and names the row.
    expect(parsed.items[1].feederNumber).toBe("");
    expect(parsed.items[1].srNo).toBe("2");
  });

  test("a sheet that never names a feeder drops nothing", () => {
    // Without a last feeder row there is no "after", so nothing qualifies as trailing. Leaving it
    // whole means the file is refused row by row rather than silently emptied.
    const rows = [
      ["SR NO", "Feeder Number", "MPN 1"],
      ["1", "", "AAAA"],
      ["2", "", "BBBB"],
    ];
    const parsed = sheetRowsToItems(rows);

    expect(parsed.ignoredTrailing).toEqual([]);
    expect(parsed.items).toHaveLength(2);
  });

  test("KNOWN FINDING, awaiting a decision — the CSV's part numbers land in the wrong slot", async () => {
    // The workbook names its three supplier part columns "SPOOL Part No. / MPN 1..3" and maps
    // correctly. The CSV repeats a bare "Part No." three times instead, and `mpn1..8` only accepts
    // the NUMBERED forms ("Part No 1"), so none of the three reaches an MPN slot. The first one is
    // claimed by `internalPartNumber`, whose alias list does include a bare "Part No"; the second
    // and third are dropped entirely.
    //
    // Consequence: a CSV-imported BOM verifies a spool by its internal P/N but NOT by its MPN, so a
    // label carrying the MPN 2 value will not match. Fixing it changes which column is stored where
    // — a decision, not a silent fix — so it is pinned here with the evidence.
    const items = await csvItems();
    expect(items[0].mpn1).toBe("");
    expect(items[0].mpn2).toBe("");
    // The KEMET part number, which is semantically MPN 1, has been filed as the internal P/N.
    expect(items[0].internalPartNumber).toBe("C0603C472K5RACAUTO");

    // The workbook's twin gets all three right, which is the contrast that makes this visible.
    const xlsx = await xlsxItems();
    expect(xlsx[0].mpn1).toBe("C0603C472K5RACAUTO");
    expect(xlsx[0].mpn2).toBe("CC0603KRX7R9BB472");
  });
});

describe("the .xlsx twin of the same sheet", () => {
  test("reads the same eight rows as the CSV's data block", async () => {
    const [csv, xlsx] = await Promise.all([csvItems(), xlsxItems()]);
    expect(csv.map((i) => i.feederNumber)).toEqual(xlsx.map((i) => i.feederNumber));
  });

  test("reads the same Sr Nos as the CSV's data block", async () => {
    const [csv, xlsx] = await Promise.all([csvItems(), xlsxItems()]);
    expect(csv.map((i) => i.srNo)).toEqual(xlsx.map((i) => i.srNo));
  });

  test("carries no footer block of its own", async () => {
    const buffer = await readFile(`${SAMPLE}.xlsx`);
    const parsed = sheetRowsToItems(await parseBomWorkbook(buffer));
    expect(parsed.items).toHaveLength(8);
    expect(parsed.ignoredTrailing).toEqual([]);
  });
});

// The table is written out literally, then checked against the real list, so a new field added to
// the diff without a preview label or a mapped column is caught here rather than by a user.
const EXPECTED_DIFF_FIELDS = [
  "srNo",
  "feederNumber",
  "internalPartNumber",
  "quantity",
  "referenceLocation",
  "description",
  "values",
  "packageDescription",
  "make1",
  "mpn1",
  "make2",
  "mpn2",
  "make3",
  "mpn3",
  "make4",
  "mpn4",
  "make5",
  "mpn5",
  "make6",
  "mpn6",
  "make7",
  "mpn7",
  "make8",
  "mpn8",
  "remarks",
];

describe("the preview notices a change to any single column", () => {
  test("the diff's field list is exactly the columns this test covers", () => {
    expect([...BOM_ITEM_DIFF_FIELDS]).toEqual(EXPECTED_DIFF_FIELDS);
  });

  test("every listed column is compared, and each change is named", async () => {
    const items = await xlsxItems();
    const stored = items.map((i) => toDiffRow(i as unknown as Record<string, unknown>));

    for (const field of EXPECTED_DIFF_FIELDS) {
      // `quantity` is blank on this sheet (Required Qty is blank for row 0) and normalises to "" —
      // editing it to "-EDITED" is still a change, so the loop covers it like any other.
      const next = items.map((item, index) =>
        index === 0
          ? toDiffRow({ ...item, [field]: `${(item as never)[field] ?? ""}-EDITED` })
          : toDiffRow(item as unknown as Record<string, unknown>)
      );

      const diff = diffBomItems(stored, next);

      expect(diff.added, `${field}: should not read as an added row`).toHaveLength(0);
      expect(diff.removed, `${field}: should not read as a removed row`).toHaveLength(0);
      expect(diff.changed, `${field}: should report exactly one changed row`).toHaveLength(1);
      expect(
        diff.changed[0].fields.map((c) => c.field),
        `${field}: should be the named change`
      ).toEqual([field]);
      expect(diff.unchanged, `${field}: the other seven rows are untouched`).toBe(7);
    }
  });

  test("an unedited file reports nothing at all", async () => {
    const items = await xlsxItems();
    const rows = items.map((i) => toDiffRow(i as unknown as Record<string, unknown>));
    const diff = diffBomItems(rows, rows.map((r) => ({ ...r })));

    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.changed).toHaveLength(0);
    expect(diff.unchanged).toBe(8);
  });
});
