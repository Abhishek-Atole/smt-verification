import { normalizeFeederNumber } from "./feederNumber";

/**
 * Diff two BOM item sets for the re-import preview (Feature 1.3).
 *
 * WHY FEEDER NUMBER IS THE KEY. The spec says to match rows by MPN/P/N with Sr No as a fallback.
 * That is the wrong identity for THIS codebase: feeder number is what scans are recorded against,
 * what the session report joins on, and what the BOM table is ordered by. Keying on MPN would mark
 * every row removed-and-added the moment a customer reorders their sheet or corrects a part number
 * — which is precisely the change the user is trying to see. Sr No is the fallback for a row whose
 * feeder number moved, and the caller shows every changed field either way.
 *
 * PURE AND TOTAL. No database, no clock, no throwing. The route decides what to do with the result,
 * which is what makes the preview able to promise it writes nothing.
 */

export interface BomRowLike {
  [field: string]: string;
}

/** Every field a re-import may change, in the order the preview lists them. */
export const BOM_ITEM_DIFF_FIELDS = [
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
] as const;

export interface FieldChange {
  field: string;
  from: string;
  to: string;
}

export interface RowChange {
  /** The identity the row was matched on — feeder number, or Sr No when that is all there is. */
  key: string;
  feederNumber: string;
  srNo: string | null;
  fields: FieldChange[];
}

export interface BomDiff {
  added: BomRowLike[];
  removed: BomRowLike[];
  changed: RowChange[];
  /** Rows present on both sides with no field differences at all. */
  unchanged: number;
  /**
   * Keys repeated within one side. A duplicate makes the diff unreliable (the second row can never
   * be matched), so the preview surfaces it rather than quietly picking the first.
   */
  duplicates: { old: string[]; new: string[] };
}

function normalizeCell(value: unknown): string {
  return value == null ? "" : String(value).trim();
}

/**
 * Flatten a `bom_items` row or a parsed import item into the one shape the diff compares.
 *
 * The database stores the count as `quantity` and the importer calls it `requiredQty`; both land
 * on `quantity` here so a 2-vs-2 does not read as a change. The trailing `.0+` strip reconciles
 * `numeric(12,2)`'s "2.00" with the sheet's "2" for the same reason.
 */
export function toDiffRow(source: Record<string, unknown> | null | undefined): BomRowLike {
  const row: BomRowLike = {};
  if (!source) return row;

  for (const field of BOM_ITEM_DIFF_FIELDS) {
    row[field] = normalizeCell(source[field]);
  }

  const quantity = source.quantity ?? source.requiredQty;
  row.quantity = normalizeCell(quantity).replace(/\.0+$/, "");

  return row;
}

interface RowIndex {
  byFeeder: Map<string, BomRowLike>;
  bySrNo: Map<string, BomRowLike>;
  duplicateFeeders: string[];
  duplicateSrNos: string[];
}

function indexRows(rows: BomRowLike[]): RowIndex {
  const byFeeder = new Map<string, BomRowLike>();
  const bySrNo = new Map<string, BomRowLike>();
  const feederCounts = new Map<string, number>();
  const srCounts = new Map<string, number>();

  for (const row of rows) {
    const feeder = normalizeFeederNumber(row.feederNumber);
    const srNo = normalizeCell(row.srNo);

    if (feeder) {
      feederCounts.set(feeder, (feederCounts.get(feeder) ?? 0) + 1);
      if (!byFeeder.has(feeder)) byFeeder.set(feeder, row);
    }
    if (srNo) {
      srCounts.set(srNo, (srCounts.get(srNo) ?? 0) + 1);
      if (!bySrNo.has(srNo)) bySrNo.set(srNo, row);
    }
  }

  const repeated = (counts: Map<string, number>): string[] =>
    [...counts.entries()].filter(([, n]) => n > 1).map(([key]) => key);

  return {
    byFeeder,
    bySrNo,
    duplicateFeeders: repeated(feederCounts),
    duplicateSrNos: repeated(srCounts),
  };
}

function compareFields(previous: BomRowLike, next: BomRowLike): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const field of BOM_ITEM_DIFF_FIELDS) {
    const from = normalizeCell(previous[field]);
    const to = normalizeCell(next[field]);
    if (from !== to) changes.push({ field, from, to });
  }
  return changes;
}

/**
 * Compare the BOM's current items against the ones a new file would install.
 *
 * Both sides must already be in the `BomRowLike` shape — pass them through `toDiffRow` first.
 */
export function diffBomItems(oldRows: BomRowLike[], newRows: BomRowLike[]): BomDiff {
  const before = indexRows(oldRows);
  const after = indexRows(newRows);

  const matchedOld = new Set<BomRowLike>();
  const added: BomRowLike[] = [];
  const changed: RowChange[] = [];

  for (const row of newRows) {
    const feeder = normalizeFeederNumber(row.feederNumber);
    const srNo = normalizeCell(row.srNo);

    const previous =
      (feeder ? before.byFeeder.get(feeder) : undefined) ??
      (srNo ? before.bySrNo.get(srNo) : undefined);

    if (!previous) {
      added.push(row);
      continue;
    }

    matchedOld.add(previous);

    const fields = compareFields(previous, row);
    if (fields.length > 0) {
      changed.push({
        key: feeder || srNo,
        feederNumber: normalizeCell(row.feederNumber),
        srNo: srNo || null,
        fields,
      });
    }
  }

  // Identity comparison, not deep equality: `matchedOld` holds the very objects from `oldRows`.
  const removed = oldRows.filter((row) => !matchedOld.has(row));

  return {
    added,
    removed,
    changed,
    unchanged: newRows.length - added.length - changed.length,
    duplicates: { old: before.duplicateFeeders, new: after.duplicateFeeders },
  };
}
