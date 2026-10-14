import { describe, expect, test } from "vitest";
import { diffBomItems, toDiffRow } from "../bomReimport";

const rows = (...items: Array<Record<string, unknown>>) => items.map(toDiffRow);

function item(feederNumber: string, extra: Record<string, unknown> = {}) {
  return { feederNumber, srNo: "", internalPartNumber: "", quantity: "1", ...extra };
}

describe("diffBomItems — the re-import preview", () => {
  test("re-importing the same file changes nothing", () => {
    const before = rows(item("F1", { srNo: "1", mpn1: "AAA" }), item("F2", { srNo: "2", mpn1: "BBB" }));
    const after = rows(item("F1", { srNo: "1", mpn1: "AAA" }), item("F2", { srNo: "2", mpn1: "BBB" }));

    const diff = diffBomItems(before, after);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.unchanged).toBe(2);
  });

  test("reports added, removed and changed in one pass", () => {
    const before = rows(
      item("F1", { srNo: "1", mpn1: "AAA" }),
      item("F2", { srNo: "2", mpn1: "BBB" }),
      item("F3", { srNo: "3", mpn1: "CCC" }),
    );
    const after = rows(
      item("F1", { srNo: "1", mpn1: "AAA" }),          // unchanged
      item("F2", { srNo: "2", mpn1: "BBB-REVISED" }),  // changed
      item("F4", { srNo: "4", mpn1: "DDD" }),          // added
    );

    const diff = diffBomItems(before, after);
    expect(diff.unchanged).toBe(1);
    expect(diff.added.map((r) => r.feederNumber)).toEqual(["F4"]);
    expect(diff.removed.map((r) => r.feederNumber)).toEqual(["F3"]);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0].feederNumber).toBe("F2");
    expect(diff.changed[0].fields).toEqual([{ field: "mpn1", from: "BBB", to: "BBB-REVISED" }]);
  });

  test("every changed field is listed, not just the first", () => {
    const before = rows(item("F1", { srNo: "1", mpn1: "AAA", make1: "Murata", quantity: "2" }));
    const after = rows(item("F1", { srNo: "1", mpn1: "AAA", make1: "Yageo", quantity: "5" }));

    const diff = diffBomItems(before, after);
    expect(diff.changed[0].fields).toEqual([
      { field: "quantity", from: "2", to: "5" },
      { field: "make1", from: "Murata", to: "Yageo" },
    ]);
  });

  test("a row whose feeder number moved is matched on Sr No instead of being added and removed", () => {
    // This is the case a feeder-only key gets wrong: nothing about the component changed, only the
    // slot it sits in. The preview should show one changed row, not a delete plus an insert.
    const before = rows(item("F1", { srNo: "7", mpn1: "AAA" }));
    const after = rows(item("F9", { srNo: "7", mpn1: "AAA" }));

    const diff = diffBomItems(before, after);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0].fields).toEqual([{ field: "feederNumber", from: "F1", to: "F9" }]);
  });

  test("feeder numbers MATCH the way the rest of the app matches them, but a spelling change is still shown", () => {
    // FL-32 and fl32 are the same physical slot everywhere else in this codebase, so this must be
    // ONE matched row with a field difference — never a delete plus an insert, which is what a
    // literal key comparison would produce.
    const diff = diffBomItems(rows(item("FL-32", { srNo: "1" })), rows(item("fl32", { srNo: "1" })));
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0].key).toBe("FL32");
    // The difference IS reported: what gets stored really does change from "FL-32" to "fl32", and
    // a preview that stayed silent about that would be lying about what the confirm button does.
    expect(diff.changed[0].fields).toEqual([{ field: "feederNumber", from: "FL-32", to: "fl32" }]);
  });

  test("duplicate keys are surfaced, not resolved silently", () => {
    const diff = diffBomItems(
      rows(item("F1", { srNo: "1" }), item("F1", { srNo: "2" })),
      rows(item("F2", { srNo: "3" }), item("F2", { srNo: "3" })),
    );
    expect(diff.duplicates.old).toEqual(["F1"]);
    expect(diff.duplicates.new).toEqual(["F2"]);
  });

  test("an empty incoming file removes everything and adds nothing", () => {
    const diff = diffBomItems(rows(item("F1"), item("F2")), []);
    expect(diff.removed).toHaveLength(2);
    expect(diff.added).toEqual([]);
    expect(diff.unchanged).toBe(0);
  });

  test("a first import into an empty BOM is all additions", () => {
    const diff = diffBomItems([], rows(item("F1"), item("F2")));
    expect(diff.added).toHaveLength(2);
    expect(diff.removed).toEqual([]);
    expect(diff.unchanged).toBe(0);
  });
});

describe("toDiffRow", () => {
  test("reconciles the importer's requiredQty with the database's numeric quantity", () => {
    // The DB holds numeric(12,2); the sheet says "2". Neither is a change.
    const fromDb = toDiffRow({ feederNumber: "F1", quantity: "2.00", requiredQty: "2" });
    const fromSheet = toDiffRow({ feederNumber: "F1", requiredQty: "2" });
    expect(diffBomItems([fromDb], [fromSheet]).changed).toEqual([]);
  });

  test("keeps a genuinely fractional quantity distinct", () => {
    const diff = diffBomItems(
      [toDiffRow({ feederNumber: "F1", quantity: "2.50" })],
      [toDiffRow({ feederNumber: "F1", requiredQty: "2" })],
    );
    expect(diff.changed[0].fields).toEqual([{ field: "quantity", from: "2.50", to: "2" }]);
  });

  test("treats nullish and missing fields as empty strings, never as \"null\"", () => {
    const row = toDiffRow({ feederNumber: "F1", mpn1: null, make1: undefined });
    expect(row.mpn1).toBe("");
    expect(row.make1).toBe("");
  });

  test("a null row flattens to nothing rather than throwing", () => {
    expect(toDiffRow(null)).toEqual({});
  });
});
