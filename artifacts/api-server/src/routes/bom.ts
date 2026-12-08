import { Router, type IRouter, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import { bomsTable, bomItemsTable, changeoverSessionsTable, sessionsTable, feederScansTable, scanRecordsTable, spliceRecordsTable, lineMachinesTable, masterListsTable, approversTable } from "@workspace/db/schema";
import { eq, and, or, sql, isNull, isNotNull, inArray, notInArray } from "drizzle-orm";
import { attachActor, requireRole, requireAuth, requireStepUp, type AuthRequest } from "../middleware/auth";
import { bomCache, buildKey, getCached, invalidatePrefix, setCached } from "../lib/cache";
import { auditLog } from "../lib/auditLogger";
import { pushNotification } from "../lib/notify";
import ExcelJS from "exceljs";
import { normalizeFeederNumber } from "../lib/feederNumber";
import { liveBomItemsWhere, TERMINAL_SESSION_STATUSES } from "../lib/bomSnapshot";
import { diffBomItems, toDiffRow } from "../lib/bomReimport";

const router: IRouter = Router();


/**
 * FINDING C (`2a-1` siblings). `GET /bom/:bomId` got a numeric guard and every sibling that does the
 * same `Number(req.params.*)` did not, so a non-numeric id reached a query against an integer column
 * and answered 500 — an unhandled server fault for plainly bad input.
 *
 * `router.param` runs for EVERY route carrying the parameter, so this closes the whole family at
 * once, including routes added later. The per-route guard is precisely what allowed the drift.
 */
function rejectBadId(label: string) {
  return (req: any, res: any, next: any, value: string) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      res.status(400).json({ error: `Invalid ${label}` });
      return;
    }
    next();
  };
}

router.use(attachActor);
router.param("bomId", rejectBadId("bomId"));
router.param("itemId", rejectBadId("itemId"));


// PRD §2.7 / TRD §8 — drop every BOM cache key after any write.
function invalidateBomCache(): void {
  invalidatePrefix(bomCache, "bom:");
}

// Fetch ALL fields from bomItemsTable (complete data synchronization).
// Order by the BOM's sequence number (sr_no) NUMERICALLY, so AUTO_LEGACY's
// "serial feeders" auto-advance in the true BOM order (sr_no "00" first).
// A plain text sort would be wrong ("1" < "10" < "2").
// Blank/non-numeric sr_no (a BOM that was never sequenced) falls back to a
// numeric-aware sort of feeder_number — F2 before F10, not insertion order —
// so AUTO_LEGACY still advances in a meaningful series. Keep this in lockstep
// with the client's compareBomOrder (feeder-scanner/src/utils/bomOrder.ts).
// Shared by GET /bom/:bomId and GET /bom/:bomId/export — a download must list
// rows exactly as the screen does, so the two must not drift apart.
const BOM_ITEM_ORDER = sql`CASE WHEN ${bomItemsTable.srNo} ~ '^[0-9]+$' THEN 0 ELSE 1 END ASC,
    CASE WHEN ${bomItemsTable.srNo} ~ '^[0-9]+$' THEN ${bomItemsTable.srNo}::integer END ASC,
    COALESCE(NULLIF(regexp_replace(${bomItemsTable.feederNumber}, '[^0-9]', '', 'g'), '')::bigint, 9223372036854775807) ASC,
    ${bomItemsTable.feederNumber} ASC,
    ${bomItemsTable.id} ASC`;

// Revision lifecycle guard: content edits are only allowed on an 'active' BOM.
// A locked/held revision must be released before its fields or items can change.
// Sends the error response itself and returns false when the caller should stop.
async function assertBomEditable(bomId: number, res: Response): Promise<boolean> {
  const [bom] = await db.select({ status: bomsTable.status }).from(bomsTable).where(eq(bomsTable.id, bomId));
  if (!bom) {
    res.status(404).json({ error: "BOM not found" });
    return false;
  }
  if ((bom.status ?? "active") !== "active") {
    res.status(409).json({ error: "This BOM revision is locked or on hold. Release it before making changes." });
    return false;
  }
  return true;
}

type CsvRow = string[];

/**
 * Read a whole CSV document.
 *
 * WHY THE WHOLE STRING AT ONCE. This used to split on "\n" and then parse each line, which cannot
 * represent a quoted field containing a newline. The customer's own header row carries two of them
 * ("Make/\nSupplier 1"), so one header row became SEVEN, every MPN and Make column was dropped, and
 * the eight data rows came back as twenty fragments. Silent, and invisible to any tidy test fixture:
 * it made editing an MPN in that file a no-op, because the column was never read on either side.
 *
 * Quotes and commas therefore have to be tracked across the entire document, not per line.
 */
export function parseCsvRows(csv: string): CsvRow[] {
  const text = csv.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: CsvRow[] = [];
  let row: string[] = [];
  let current = "";
  let inQuotes = false;

  const endRow = () => {
    row.push(current);
    rows.push(row.map((cell) => cell.trim()));
    row = [];
    current = "";
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (ch === "\n" && !inQuotes) {
      endRow();
      continue;
    }

    if (ch === "," && !inQuotes) {
      row.push(current);
      current = "";
      continue;
    }

    current += ch;
  }

  // No trailing row for a document that simply ends on a newline.
  if (current !== "" || row.length > 0) endRow();

  return rows;
}

function normalizeHeader(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizeInternalPartNumber(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

// Tolerates nullish on purpose: the two request shapes disagree about whether absent columns are
// present-but-empty (the sheet parsers emit every key) or missing entirely (a hand-written array,
// or any future caller). `value.trim()` on undefined threw a TypeError, which surfaced as a 500 on
// a request the API is supposed to reject with a 400.
function hasMeaningfulBomValue(value: string | null | undefined): boolean {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (!normalized) return false;
  return normalized !== "N/A" && normalized !== "NA" && normalized !== "NULL" && normalized !== "NONE" && normalized !== "-";
}

// bom_items.quantity is numeric(12,2) — 10 integer digits. Anything above this
// overflows the column and (before the per-row savepoint) took the whole
// import down with it.
const MAX_BOM_QUANTITY = 9_999_999_999;

const HEADER_ALIASES: Record<string, string[]> = {
  // Feature 2.1: Sr No is mandatory. The alias list was missing entirely, so `headerIndex.srNo`
  // at the CSV branch below was always undefined and every server-parsed row stored a blank
  // sequence number. `normalizeHeader` already folds case, spaces and punctuation, so "Sr. No."
  // and "S.No" both land on "srno" / "sno" as listed.
  srNo: ["Sr No", "Sr. No.", "Sr No.", "S.No", "S. No.", "Serial No", "SL No", "Sr.No"],
  feederNumber: ["Feeder Number", "Feeder", "Feeder No", "Feeder No."],
  internalPartNumber: [
    "Internal Part Number",
    "Company Internal Part Number",
    "UCAL Internal Part Number",
    "UCAL Internal Part No",
    "UCAL Internal Part No.",
    "UCAL Internal PN",
    "UCAL Part Number",
    "Ucal Internal Part Number",
    "Ucal Internal Part No",
    // The customer's CSV names its internal-PN column "RDEPL PART NO." (RDSCAP…/RDSRES… codes).
    // A bare "Part No." is a vendor MPN column — see the positional pass in buildHeaderIndex.
    "RDEPL Part Number",
    "RDEPL Part No",
  ],
  requiredQty: ["Required Qty", "Qty", "Quantity"],
  referenceLocation: ["Reference Location", "Location", "Reference Designator"],
  description: ["Description", "Desc"],
  packageDescription: ["Package/Description", "Package Description", "Package"],
  // Also missing, and also read below — `headerIndex.values` was always undefined, so the Values
  // column of every customer sheet was parsed into nothing. The real workbook has one.
  values: ["Values", "Value"],
  make1: ["Make 1", "Supplier 1", "Make/Supplier 1"],
  mpn1: ["MPN 1", "Spool Part No. / MPN 1", "Part No 1"],
  make2: ["Make 2", "Supplier 2", "Make/Supplier 2"],
  mpn2: ["MPN 2", "Spool Part No. / MPN 2", "Part No 2"],
  make3: ["Make 3", "Supplier 3", "Make/Supplier 3"],
  mpn3: ["MPN 3", "Spool Part No. / MPN 3", "Part No 3"],
  make4: ["Make 4", "Supplier 4", "Make/Supplier 4"],
  mpn4: ["MPN 4", "Spool Part No. / MPN 4", "Part No 4"],
  make5: ["Make 5", "Supplier 5", "Make/Supplier 5"],
  mpn5: ["MPN 5", "Spool Part No. / MPN 5", "Part No 5"],
  make6: ["Make 6", "Supplier 6", "Make/Supplier 6"],
  mpn6: ["MPN 6", "Spool Part No. / MPN 6", "Part No 6"],
  make7: ["Make 7", "Supplier 7", "Make/Supplier 7"],
  mpn7: ["MPN 7", "Spool Part No. / MPN 7", "Part No 7"],
  make8: ["Make 8", "Supplier 8", "Make/Supplier 8"],
  mpn8: ["MPN 8", "Spool Part No. / MPN 8", "Part No 8"],
  remarks: ["Remarks", "Remark", "Comments"],
};

/** Header text of a bare vendor part-number column ("Part No.", "Part Number", "MPN"). */
const BARE_MPN_HEADERS = ["mpn", "partno", "partnumber"];

function buildHeaderIndex(headerRow: CsvRow): Partial<Record<keyof typeof HEADER_ALIASES, number>> {
  const normalized = headerRow.map(normalizeHeader);
  const indexMap: Partial<Record<keyof typeof HEADER_ALIASES, number>> = {};

  for (const key of Object.keys(HEADER_ALIASES) as Array<keyof typeof HEADER_ALIASES>) {
    const aliases = HEADER_ALIASES[key].map(normalizeHeader);
    const foundIndex = normalized.findIndex((header) => aliases.includes(header));
    if (foundIndex !== -1) {
      indexMap[key] = foundIndex;
    }
  }

  // The customer CSV repeats one bare "Part No." column after every "Make/Supplier N", so a
  // name-only alias search cannot tell them apart: all three landed nowhere (or the first was
  // mistaken for the internal P/N) and the vendor MPNs were dropped. Bind mpnN positionally to
  // the bare MPN header that follows makeN.
  for (let n = 1; n <= 8; n += 1) {
    const makeIndex = indexMap[`make${n}` as keyof typeof HEADER_ALIASES];
    const mpnKey = `mpn${n}` as keyof typeof HEADER_ALIASES;
    if (makeIndex === undefined || indexMap[mpnKey] !== undefined) continue;
    if (BARE_MPN_HEADERS.includes(normalized[makeIndex + 1] ?? "")) {
      indexMap[mpnKey] = makeIndex + 1;
    }
  }

  // A bare "Part No." is a vendor MPN above, not the internal P/N. Keep the old tolerant mapping
  // only for sheets with no explicit internal-PN column, and never for a column a make already
  // claimed.
  if (indexMap.internalPartNumber === undefined) {
    const claimed = new Set(
      Object.keys(indexMap)
        .filter((key) => key.startsWith("mpn"))
        .map((key) => indexMap[key as keyof typeof HEADER_ALIASES])
    );
    const foundIndex = normalized.findIndex(
      (header, index) => BARE_MPN_HEADERS.includes(header) && !claimed.has(index)
    );
    if (foundIndex !== -1) {
      indexMap.internalPartNumber = foundIndex;
    }
  }

  return indexMap;
}

function cell(row: CsvRow, index?: number): string {
  if (index === undefined || index < 0 || index >= row.length) return "";
  return (row[index] ?? "").trim();
}

/**
 * Find the header row.
 *
 * The customer's own workbook is not a clean table: its first five rows are a title block
 * ("BILL OF MATERIAL", "Format No.: RF/", "Rev No :- 00", "Rev Date : ...") and the real header
 * only appears after them. Assuming row 0 was the header meant a raw customer file either failed
 * outright or imported the title block as data.
 *
 * Scans the first 20 rows for the first one that names a column we recognise. Returns -1 when
 * nothing is recognised, and the caller must then reject the file rather than guess (Feature 1.6).
 */
export function findHeaderRow(rows: CsvRow[]): number {
  const limit = Math.min(rows.length, 20);
  for (let i = 0; i < limit; i += 1) {
    // Feeder Number is the one column every BOM has, so it is the signature of a real header row.
    // Without that anchor a stray title-block cell reading "Description" could win instead.
    if (buildHeaderIndex(rows[i] ?? []).feederNumber !== undefined) return i;
  }
  return -1;
}

export interface SrNoAssignment {
  /** One sequence number per input row, aligned by index. */
  srNumbers: string[];
  /** True where the number was invented rather than read from the file. */
  generated: boolean[];
  /** Sequence numbers appearing more than once in the file, in first-seen order. */
  duplicates: string[];
}

/**
 * Feature 2.2/2.3 — give every row a Sr No.
 *
 * Blank numbers are filled by position, skipping any number the file already uses, so a
 * half-numbered sheet does not collide with itself. Duplicates in the FILE are reported, not
 * silently repaired: a colliding Sr No is a real signal about the customer's workbook, and
 * renumbering is opt-in via `renumber`, which numbers everything 1..N in file order.
 */
export function assignSrNo(
  raw: Array<string | null | undefined>,
  renumber: boolean
): SrNoAssignment {
  const cleaned = raw.map((value) => String(value ?? "").trim());

  if (renumber) {
    return {
      srNumbers: cleaned.map((_, i) => String(i + 1)),
      generated: cleaned.map(() => true),
      duplicates: [],
    };
  }

  const counts = new Map<string, number>();
  for (const value of cleaned) {
    if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1).map(([value]) => value);

  const used = new Set(cleaned.filter(Boolean));
  let next = 1;
  const srNumbers = cleaned.map((value) => {
    if (value) return value;
    while (used.has(String(next))) next += 1;
    const assigned = String(next);
    used.add(assigned);
    next += 1;
    return assigned;
  });

  return { srNumbers, generated: cleaned.map((value) => !value), duplicates };
}

/**
 * Turn a parsed sheet into BOM items using the detected header row.
 *
 * Shared by the CSV and .xlsx entry points so both accept the same columns and both apply the same
 * header-row detection — the customer's title-blocked workbook behaves identically in either
 * format.
 */
export function sheetRowsToItems(rows: CsvRow[]): {
  items: Record<string, string>[];
  /** Labels of trailing non-BOM rows that were dropped, for the caller to report. */
  ignoredTrailing?: string[];
  error?: string;
} {
  if (rows.length === 0) return { items: [], error: "The file is empty." };

  const headerRow = findHeaderRow(rows);
  if (headerRow === -1) {
    return {
      items: [],
      error:
        'No recognisable header row found. The file needs a row naming at least a "Feeder Number" column.',
    };
  }

  const headerIndex = buildHeaderIndex(rows[headerRow] ?? []);
  const headerSignature = (rows[headerRow] ?? []).map(normalizeHeader);

  /**
   * The customer's sheet repeats its header row (the sample workbook has it on two consecutive
   * rows). Importing that repeat creates a feeder literally named "Feeder Number" and an item
   * whose Sr No is "SR NO" — so a row that matches the header cell-for-cell is skipped.
   */
  const isRepeatedHeader = (row: CsvRow): boolean => {
    let matched = 0;
    for (let i = 0; i < headerSignature.length; i += 1) {
      const expected = headerSignature[i];
      const actual = normalizeHeader(String(row[i] ?? ""));
      if (expected) {
        if (actual !== expected) return false;
        matched += 1;
      } else if (actual) {
        // A column the header left blank but this row fills is not a header repeat.
        return false;
      }
    }
    return matched > 0;
  };

  const items: Record<string, string>[] = [];

  for (let i = headerRow + 1; i < rows.length; i += 1) {
    const row = rows[i] ?? [];
    if (row.every((value) => !String(value ?? "").trim())) continue;
    if (isRepeatedHeader(row)) continue;

    items.push({
      feederNumber: cell(row, headerIndex.feederNumber),
      srNo: cell(row, headerIndex.srNo),
      internalPartNumber: cell(row, headerIndex.internalPartNumber),
      requiredQty: cell(row, headerIndex.requiredQty),
      referenceLocation: cell(row, headerIndex.referenceLocation),
      description: cell(row, headerIndex.description),
      values: cell(row, headerIndex.values),
      packageDescription: cell(row, headerIndex.packageDescription),
      make1: cell(row, headerIndex.make1),
      mpn1: cell(row, headerIndex.mpn1),
      make2: cell(row, headerIndex.make2),
      mpn2: cell(row, headerIndex.mpn2),
      make3: cell(row, headerIndex.make3),
      mpn3: cell(row, headerIndex.mpn3),
      make4: cell(row, headerIndex.make4),
      mpn4: cell(row, headerIndex.mpn4),
      make5: cell(row, headerIndex.make5),
      mpn5: cell(row, headerIndex.mpn5),
      make6: cell(row, headerIndex.make6),
      mpn6: cell(row, headerIndex.mpn6),
      make7: cell(row, headerIndex.make7),
      mpn7: cell(row, headerIndex.mpn7),
      make8: cell(row, headerIndex.make8),
      mpn8: cell(row, headerIndex.mpn8),
      remarks: cell(row, headerIndex.remarks),
    });
  }

  if (items.length === 0) {
    return { items: [], error: "The file has a header row but no data rows." };
  }

  // ---- The sign-off block at the foot of the sheet ----
  //
  // The customer's own sheet carries rows BELOW its last real line: a bare-PCB row and a sign-off
  // block ("Sr.No. | Rev. No. | ...", "PREPARED BY- ..."). None of them is a BOM line — there is no
  // feeder number to scan, store or report against — but all are non-blank, so importing them made
  // the whole file refuse with "missing feeder number".
  //
  // Only TRAILING rows go: rows after the LAST row that names a feeder. A feeder-less row in the
  // middle is a real defect in the sheet, and still refuses the file with it named — dropping it
  // would silently renumber everything below it.
  const lastFeeder = items.reduce((last, item, i) => (item.feederNumber ? i : last), -1);

  // A sheet that never names a feeder is left whole, so it is refused row by row rather than
  // silently emptied into "no data rows".
  if (lastFeeder === -1) return { items, ignoredTrailing: [] };

  return {
    items: items.slice(0, lastFeeder + 1),
    ignoredTrailing: items.slice(lastFeeder + 1).map(rowLabel),
  };
}

/** A short identifying label for a dropped row: its first non-blank cell. */
function rowLabel(row: Record<string, string>): string {
  return Object.values(row).find((value) => value.trim())?.trim() ?? "(blank row)";
}

/**
 * Read the first worksheet of an .xlsx workbook into a string matrix.
 *
 * ExcelJS cannot read the legacy binary .xls format, so that one is refused with a message that
 * says what to do rather than a stack trace. Formula cells report their cached result, which is
 * what the customer's sheet actually displays.
 */
export async function parseBomWorkbook(buffer: Buffer): Promise<CsvRow[]> {
  const workbook = new ExcelJS.Workbook();

  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch {
    throw new Error(
      "That file could not be read as .xlsx. The legacy .xls format is not supported — open it in Excel and save it as .xlsx or .csv.",
    );
  }

  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error("The workbook has no worksheets.");

  const rows: CsvRow[] = [];
  sheet.eachRow({ includeEmpty: true }, (row) => {
    const values: string[] = [];
    row.eachCell({ includeEmpty: true }, (c) => {
      const value = c.value;
      if (value == null) {
        values.push("");
      } else if (typeof value === "object" && "result" in value) {
        const result = (value as { result?: unknown }).result;
        values.push(result == null ? "" : String(result).trim());
      } else if (typeof value === "object" && "text" in value) {
        values.push(String((value as { text?: unknown }).text ?? "").trim());
      } else {
        values.push(String(value).trim());
      }
    });
    rows.push(values);
  });

  return rows;
}

/**
 * Resolve the accepted request shapes into BOM items.
 *
 * Shared by import and re-import so both accept the same inputs and report the same parse errors.
 * Returns `error` rather than sending a response, because the two routes answer differently.
 *
 * A BARE ARRAY is how the import wizard has always posted, and it is kept working — but an array
 * cannot carry a second field, so it can never say `preview: false`. Re-import callers must send
 * `{ items: [...], preview: ... }`; the array form previews only, which fails closed.
 */
async function readItemsFromRequest(
  body: any
): Promise<{ items: Record<string, string>[]; ignoredTrailing?: string[]; error?: string }> {
  const candidate = Array.isArray(body) ? body : body?.items;
  if (Array.isArray(candidate)) {
    return { items: candidate.filter((item: any) => item && item.feederNumber) };
  }

  if (typeof body?.csv === "string") {
    if (!body.csv.trim()) return { items: [], error: "csv is required" };
    return sheetRowsToItems(parseCsvRows(body.csv));
  }

  if (typeof body?.fileBase64 === "string") {
    // ExcelJS needs the bytes, so the browser sends base64 rather than us adding multipart
    // parsing to this route.
    const buffer = Buffer.from(body.fileBase64, "base64");
    if (buffer.length === 0) return { items: [], error: "The uploaded file had no content" };
    try {
      return sheetRowsToItems(await parseBomWorkbook(buffer));
    } catch (err) {
      return { items: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  return { items: [], error: "Expected an items array, csv, or fileBase64 field" };
}

/**
 * Map one parsed row onto `bom_items` columns.
 *
 * Shared by import and re-import so the two cannot drift on where a parsed field lands — the
 * exact class of bug this file has already been bitten by (`ucal_int_pn` vs
 * `internal_part_number`). Returns an `error` instead of throwing, so the caller decides whether
 * one bad row skips itself (import) or fails the whole batch (re-import).
 */
function toBomItemValues(
  item: Record<string, string>,
  bomId: number
): { values: Record<string, unknown>; error?: string } {
  const feederNumber = (item.feederNumber || "").trim();
  if (!feederNumber) return { values: {}, error: "missing feeder number" };

  const internalPartNumber = normalizeInternalPartNumber((item.internalPartNumber || "").trim());
  const hasMpnData = [internalPartNumber, item.mpn1, item.mpn2, item.mpn3, item.mpn4, item.mpn5, item.mpn6, item.mpn7, item.mpn8].some(hasMeaningfulBomValue);
  if (!hasMpnData) return { values: {}, error: `feeder "${feederNumber}" has no MPN/part number` };

  // Validate the quantity BEFORE the insert. An unparseable value used to be silently stored as
  // 1, and an oversized one overflowed numeric(12,2) and killed the whole batch.
  const rawQty = String(item.requiredQty ?? "").trim();
  const qty = rawQty === "" ? 1 : Number.parseInt(rawQty, 10);
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_BOM_QUANTITY) {
    return { values: {}, error: `feeder "${feederNumber}" has an invalid quantity "${rawQty}"` };
  }

  const fallbackPart = internalPartNumber || item.mpn1 || item.mpn2 || item.mpn3 || item.description || feederNumber;

  return {
    values: {
      bomId,
      feederNumber,
      partNumber: fallbackPart,
      itemName: fallbackPart,
      srNo: item.srNo,
      internalPartNumber,
      requiredQty: item.requiredQty,
      referenceLocation: item.referenceLocation,
      description: item.description,
      values: item.values,
      packageDescription: item.packageDescription,
      make1: item.make1,
      mpn1: item.mpn1,
      make2: item.make2,
      mpn2: item.mpn2,
      make3: item.make3,
      mpn3: item.mpn3,
      make4: item.make4,
      mpn4: item.mpn4,
      make5: item.make5,
      mpn5: item.mpn5,
      make6: item.make6,
      mpn6: item.mpn6,
      make7: item.make7,
      mpn7: item.mpn7,
      make8: item.make8,
      mpn8: item.mpn8,
      remarks: item.remarks,
      quantity: qty,
      location: item.referenceLocation,
    },
  };
}

/**
 * Which sessions must stop a re-import of this BOM, and which merely deserve a warning.
 *
 * WHY THIS BLOCKS. A review found the re-import replaced a BOM's line items with no regard for who
 * was still reading them. Sessions read the LIVE `bom_items` unless they are finished, so replacing
 * them rewrites what those sessions report — and a scan already recorded can flip from verified to
 * FAILED because the feeder it matched no longer exists. That is the operator's live screen, not a
 * historical footnote.
 *
 * BOTH SESSION MODELS. `changeover_sessions` is the modern flow and `sessions` the legacy one; both
 * carry a `bom_id`, and a BOM can have history in either. Checking one would leave the other
 * unguarded.
 *
 * TERMINAL IS completed/cancelled/incomplete (`TERMINAL_SESSION_STATUSES`). A modern
 * `changeover_sessions` row can never REACH completed or cancelled: nothing in the codebase sets
 * either, so in practice every modern row blocks. That is the honest state of the flow, and the 409
 * says so rather than pretending a release valve exists.
 *
 * A `warned` session is terminal but still reads live — a cancelled session always does (the report
 * deliberately keeps it on the live BOM), and a completed/incomplete one does if its snapshot is
 * missing. After the backfill that last case should be empty.
 */
async function findSessionsAffectingReimport(bomId: number): Promise<{
  blocking: Array<{ id: string; status: string; model: "changeover" | "legacy" }>;
  warned: Array<{ id: string; status: string; model: "legacy" }>;
}> {
  const [modern, legacyBlocking, legacyWarned] = await Promise.all([
    db
      .select({ id: changeoverSessionsTable.id, status: changeoverSessionsTable.status })
      .from(changeoverSessionsTable)
      .where(
        and(
          eq(changeoverSessionsTable.bomId, bomId),
          notInArray(changeoverSessionsTable.status, [...TERMINAL_SESSION_STATUSES]),
        ),
      ),
    db
      .select({ id: sessionsTable.id, status: sessionsTable.status })
      .from(sessionsTable)
      .where(
        and(
          eq(sessionsTable.bomId, bomId),
          notInArray(sessionsTable.status, [...TERMINAL_SESSION_STATUSES]),
        ),
      ),
    db
      .select({ id: sessionsTable.id, status: sessionsTable.status })
      .from(sessionsTable)
      .where(
        and(
          eq(sessionsTable.bomId, bomId),
          or(
            // Cancelled reads live whatever its snapshot says.
            eq(sessionsTable.status, "cancelled"),
            // Completed/incomplete only read their snapshot when they have one.
            and(eq(sessionsTable.status, "completed"), isNull(sessionsTable.bomSnapshot)),
            and(eq(sessionsTable.status, "incomplete"), isNull(sessionsTable.bomSnapshot)),
          ),
        ),
      ),
  ]);

  return {
    blocking: [
      ...modern.map((row) => ({ id: String(row.id), status: String(row.status), model: "changeover" as const })),
      ...legacyBlocking.map((row) => ({ id: String(row.id), status: String(row.status), model: "legacy" as const })),
    ],
    warned: legacyWarned.map((row) => ({
      id: String(row.id),
      status: String(row.status),
      model: "legacy" as const,
    })),
  };
}

/**
 * Which feeder numbers the BOM's recorded history still references that an incoming file no
 * longer contains (Feature 1.5).
 *
 * Nothing is deleted or rewritten. There is no foreign key from history to `bom_items`, so there
 * is nothing to "re-link" — scans are recorded against a feeder NUMBER and a session, and they
 * survive a replace untouched. This is a report: how many feeders would be left with no BOM row
 * behind them. Sessions also snapshot their BOM at close, so closed changeovers are unaffected
 * either way.
 */
async function findOrphanedFeederNumbers(
  bomId: number,
  incoming: string[]
): Promise<{ total: number; feeders: string[] }> {
  const keep = new Set(incoming.map((value) => normalizeFeederNumber(value)).filter(Boolean));

  const [modernSessions, legacySessions] = await Promise.all([
    db.select({ id: changeoverSessionsTable.id }).from(changeoverSessionsTable).where(eq(changeoverSessionsTable.bomId, bomId)),
    db.select({ id: sessionsTable.id }).from(sessionsTable).where(eq(sessionsTable.bomId, bomId)),
  ]);

  const modernIds = modernSessions.map((session) => session.id);
  const legacyIds = legacySessions.map((session) => session.id);

  // Both session models, because both are live: changeover_sessions is the modern flow and
  // sessions is the legacy one, and history from either can point at this BOM.
  const [scans, records, splices] = await Promise.all([
    modernIds.length
      ? db.selectDistinct({ feederNumber: feederScansTable.feederNumber }).from(feederScansTable).where(inArray(feederScansTable.sessionId, modernIds))
      : Promise.resolve([]),
    legacyIds.length
      ? db.selectDistinct({ feederNumber: scanRecordsTable.feederNumber }).from(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, legacyIds))
      : Promise.resolve([]),
    modernIds.length
      ? db.selectDistinct({ feederNumber: spliceRecordsTable.feederNumber }).from(spliceRecordsTable).where(inArray(spliceRecordsTable.changeoverId, modernIds))
      : Promise.resolve([]),
  ]);

  const orphaned = new Set<string>();
  const historyRows: Array<{ feederNumber: string | null }> = [...scans, ...records, ...splices];
  for (const row of historyRows) {
    const feeder = normalizeFeederNumber(row.feederNumber);
    if (feeder && !keep.has(feeder)) orphaned.add(feeder);
  }

  return { total: orphaned.size, feeders: [...orphaned] };
}

router.get("/bom", requireRole("operator", "qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const showDeleted = req.query.deleted === "true";
    const role = req.actor?.role ?? "anon";

    // TRD §8.2 — role in key. Operators see a projected view in some flows
    // and even though this endpoint returns the same shape today, the cache
    // contract reserves separate buckets per role so we can change the
    // projection later without retro-cache leak.
    const cacheKey = buildKey("bom", role, { kind: "list", showDeleted });
    const cached = getCached<unknown>("bom", cacheKey);
    if (cached !== undefined) {
      res.json(cached);
      return;
    }

    let query = db.select().from(bomsTable);

    if (showDeleted) {
      query = query.where(sql`${bomsTable.deletedAt} IS NOT NULL`) as any;
    } else {
      query = query.where(sql`${bomsTable.deletedAt} IS NULL`) as any;
    }

    const boms = await query.orderBy(bomsTable.createdAt);
    
    // Get item counts
    const counts = await db
      .select({ bomId: bomItemsTable.bomId, count: sql<number>`count(*)::int` })
      .from(bomItemsTable)
      .where(isNull(bomItemsTable.deletedAt))
      .groupBy(bomItemsTable.bomId);

    const countMap = new Map(counts.map((c) => [c.bomId, c.count]));

    // Get all makes for calculating unique manufacturers per BOM
    const makesData = await db
      .select({ bomId: bomItemsTable.bomId, make1: bomItemsTable.make1, make2: bomItemsTable.make2, make3: bomItemsTable.make3, make4: bomItemsTable.make4, make5: bomItemsTable.make5, make6: bomItemsTable.make6, make7: bomItemsTable.make7, make8: bomItemsTable.make8 })
      .from(bomItemsTable)
      .where(isNull(bomItemsTable.deletedAt));

    // Calculate makes count per BOM
    const makesCountMap = new Map<number, Set<string>>();
    for (const item of makesData) {
      if (!makesCountMap.has(item.bomId)) {
        makesCountMap.set(item.bomId, new Set());
      }
      const makesSet = makesCountMap.get(item.bomId) as Set<string>;
      if (item.make1) makesSet.add(item.make1);
      if (item.make2) makesSet.add(item.make2);
      if (item.make3) makesSet.add(item.make3);
      if (item.make4) makesSet.add(item.make4);
      if (item.make5) makesSet.add(item.make5);
      if (item.make6) makesSet.add(item.make6);
      if (item.make7) makesSet.add(item.make7);
      if (item.make8) makesSet.add(item.make8);
    }

    // Operators cannot see locked/held revisions; qa/supervisor/admin see all (with a badge).
    const visibleBoms = role === "operator"
      ? boms.filter((b) => (b.status ?? "active") === "active")
      : boms;

    const result = visibleBoms.map((b) => ({
      id: b.id,
      name: b.name,
      description: b.description,
      version: b.version,
      product: b.product,
      customer: b.customer,
      revisionLabel: b.revisionLabel,
      status: b.status ?? "active",
      itemCount: countMap.get(b.id) ?? 0,
      makesCount: (makesCountMap.get(b.id) as Set<string>)?.size ?? 0,
      suppliersCount: (makesCountMap.get(b.id) as Set<string>)?.size ?? 0,
      createdAt: b.createdAt,
      deletedAt: b.deletedAt,
      deletedBy: b.deletedBy,
      // Carried so the changeover can DERIVE its line and machine from the BOM being run
      // rather than let them be chosen independently and disagree with it. Null on every
      // BOM that predates the tagging, which falls back to choosing them by hand.
      lineId: b.lineId,
      machineId: b.machineId,
    }));

    setCached("bom", cacheKey, result);
    res.json(result);
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list BOMs" });
  }
});


// A BOM carries the line and machine it runs on. Both are optional — every BOM that
// predates this has neither, and an untagged BOM falls back to choosing them by hand at
// changeover — but when they ARE given, the machine must be ON that line's roster. A machine
// mapped to no line is refused too: it belongs to nothing, so it cannot belong to this line.
// POST /sessions enforces the identical rule, so a BOM can never be tagged with a pairing a
// changeover would then refuse.
// Exported for reuse by the BOM duplicate route (bom-comprehensive.ts) so the copy
// can never carry a pairing create/changeover would refuse either.
export async function validateLineMachine(
  lineIdRaw: unknown,
  machineIdRaw: unknown,
): Promise<{ lineId: number | null; machineId: number | null } | { error: string }> {
  const lineId = lineIdRaw === undefined || lineIdRaw === null || lineIdRaw === "" ? null : Number(lineIdRaw);
  const machineId = machineIdRaw === undefined || machineIdRaw === null || machineIdRaw === "" ? null : Number(machineIdRaw);

  if (lineId === null && machineId === null) return { lineId: null, machineId: null };
  if (lineId === null || machineId === null) {
    return { error: "lineId and machineId must be provided together (or both omitted)" };
  }
  if (!Number.isInteger(lineId) || lineId <= 0 || !Number.isInteger(machineId) || machineId <= 0) {
    return { error: "lineId and machineId must be positive integers" };
  }

  const [line] = await db
    .select({ id: approversTable.id, name: approversTable.name })
    .from(approversTable)
    .where(and(eq(approversTable.id, lineId), eq(approversTable.category, "line")));
  if (!line) return { error: "Unknown line" };

  const [machine] = await db
    .select({ id: masterListsTable.id, value: masterListsTable.value })
    .from(masterListsTable)
    .where(and(eq(masterListsTable.id, machineId), eq(masterListsTable.category, "machine")));
  if (!machine) return { error: "Unknown machine" };

  const [mapped] = await db
    .select({ lineId: lineMachinesTable.lineId })
    .from(lineMachinesTable)
    .where(eq(lineMachinesTable.machineId, machineId));
  // `!mapped` matters as much as a mismatch: a machine on NO line's roster used to pass this
  // check, so a BOM could be tagged with a pairing that means nothing. It is refused now.
  if (!mapped || mapped.lineId !== lineId) {
    return { error: `Machine "${machine.value}" is not configured on line ${line.name}.` };
  }
  return { lineId, machineId };
}

router.post("/bom", requireRole("qa", "supervisor", "admin"), requireStepUp, async (req: AuthRequest, res) => {
  try {
    const { name, description, version, product, customer, cavityCount, revisionLabel, revisionNotes, lineId, machineId } = req.body;
    if (!name) {
      res.status(400).json({ error: "name is required" });
      return;
    }
    // Module 5: cavity_count is required (integer >= 1) at BOM creation.
    const cavity = Number(cavityCount);
    if (!Number.isInteger(cavity) || cavity < 1) {
      res.status(400).json({ error: "cavityCount is required and must be an integer >= 1" });
      return;
    }
    const pairing = await validateLineMachine(lineId, machineId);
    if ("error" in pairing) {
      res.status(409).json({ error: pairing.error });
      return;
    }

    const [bom] = await db.insert(bomsTable).values({
      name,
      description,
      version: version || null,
      product: product || null,
      customer: customer || null,
      cavityCount: cavity,
      revisionLabel: revisionLabel || null,
      revisionNotes: revisionNotes || null,
      lineId: pairing.lineId,
      machineId: pairing.machineId,
    }).returning();
    invalidateBomCache();
    await auditLog({ event: "BOM_CREATED", operatorId: req.actor?.id, detail: `BOM "${bom.name}" created`, ip: req.ip });
    await pushNotification({ type: "success", message: `BOM created: ${bom.name}`, detail: `by ${req.actor?.username ?? "system"}`, entityId: String(bom.id), createdBy: req.actor?.username, eventClass: "bom", targetRole: "qa", relatedEntityType: "bom", relatedEntityId: String(bom.id), createdByUserId: req.actor?.id });
    res.status(201).json({
      id: bom.id,
      name: bom.name,
      description: bom.description,
      version: bom.version,
      product: bom.product,
      customer: bom.customer,
      cavityCount: bom.cavityCount,
      revisionLabel: bom.revisionLabel,
      revisionNotes: bom.revisionNotes,
      itemCount: 0,
      createdAt: bom.createdAt,
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to create BOM" });
  }
});

router.get("/bom/:bomId", requireRole("operator", "qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    // 2a-1 — a non-numeric id handed straight to a query against an integer column answered 500,
    // an unhandled failure for what is plainly bad input. `Number.isInteger` rejects NaN, 12.5 and
    // Infinity in one test; the `> 0` rejects 0 and negatives, which previously fell through to a
    // confusing 404. /api/sessions has guarded this since it was written; this route never did.
    if (!Number.isInteger(bomId) || bomId <= 0) {
      res.status(400).json({ error: "Invalid BOM id" });
      return;
    }
    const role = req.actor?.role ?? "anon";

    const cacheKey = buildKey("bom", role, { kind: "item", id: bomId });
    const cached = getCached<unknown>("bom", cacheKey);
    if (cached !== undefined) {
      res.json(cached);
      return;
    }

    const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }
    // Operators cannot open locked/held revisions.
    if (role === "operator" && (bom.status ?? "active") !== "active") {
      res.status(403).json({ error: "This BOM revision is locked or on hold." });
      return;
    }
    // Fetch ALL fields from bomItemsTable — see BOM_ITEM_ORDER for the sort rule.
    const items = await db
      .select()
      .from(bomItemsTable)
      .where(
        and(
          eq(bomItemsTable.bomId, bomId),
          isNull(bomItemsTable.deletedAt),
          sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
        ),
      )
      .orderBy(BOM_ITEM_ORDER);
    const payload = { ...bom, items };
    setCached("bom", cacheKey, payload);
    res.json(payload);
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to get BOM" });
  }
});

// ─── Download BOM — full-fidelity export (csv / xlsx) ─────────────────────
//
// WHY THE HEADERS ARE PINNED. Every header below is the FIRST alias of a
// `HEADER_ALIASES` key — exactly the set `sheetRowsToItems` reads — so a
// downloaded file goes back through POST /bom/:bomId/import (or re-import)
// without losing a column. Fields the sheet parser cannot read today
// (itemName, dnpParts, supplierN/partNoN, action) are deliberately NOT
// exported: a column that cannot round-trip would silently drop on re-import.
//
// LEGACY BACKFILL. Rows written before the field split (ucalIntPn vs
// internal_part_number, the single `mpn`, `package`, `reference`) still hold
// their data in the old columns; reading the new one first with the old as
// fallback downloads those rows complete instead of blank.
type ExportItem = Record<string, any>;

function exportText(value: unknown): string {
  return value == null ? "" : String(value);
}

const EXPORT_COLUMNS: Array<{ header: string; value: (item: ExportItem) => string }> = [
  { header: "Sr No", value: (i) => exportText(i.srNo) },
  { header: "Feeder Number", value: (i) => exportText(i.feederNumber) },
  { header: "Internal Part Number", value: (i) => exportText(i.internalPartNumber || i.ucalIntPn) },
  {
    header: "Required Qty",
    // numeric(12,2) arrives as "25.00" — emit "25", the shape import parses back.
    value: (i) =>
      exportText(i.requiredQty) ||
      (i.quantity != null && Number.isFinite(Number(i.quantity)) ? String(Number(i.quantity)) : ""),
  },
  { header: "Reference Location", value: (i) => exportText(i.referenceLocation || i.reference) },
  { header: "Description", value: (i) => exportText(i.description) },
  { header: "Package/Description", value: (i) => exportText(i.packageDescription || i.package) },
  { header: "Values", value: (i) => exportText(i.values) },
  ...([1, 2, 3, 4, 5, 6, 7, 8].flatMap(
    (n): Array<{ header: string; value: (item: ExportItem) => string }> => [
      { header: `Make ${n}`, value: (i) => exportText(i[`make${n}`]) },
      // mpn1 falls back to the legacy single `mpn` column; mpn2+ have no legacy twin.
      { header: `MPN ${n}`, value: (i) => exportText(i[`mpn${n}`] || (n === 1 ? i.mpn : "")) },
    ],
  )),
  { header: "Remarks", value: (i) => exportText(i.remarks) },
];

/** Minimal RFC-4180 quoting — parseCsvRows is the exact inverse. */
function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

router.get(
  "/bom/:bomId/export",
  requireRole("operator", "qa", "supervisor", "admin"),
  async (req: AuthRequest, res: Response) => {
    try {
      const bomId = Number(req.params.bomId);
      const format =
        typeof req.query.format === "string" && (req.query.format === "csv" || req.query.format === "xlsx")
          ? req.query.format
          : null;
      if (!format) {
        res.status(400).json({ error: "format must be csv or xlsx" });
        return;
      }

      const role = req.actor?.role ?? "anon";
      const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
      if (!bom) {
        res.status(404).json({ error: "BOM not found" });
        return;
      }
      // Same operator guard as GET /bom/:bomId — a locked/held revision is not open to operators.
      if (role === "operator" && (bom.status ?? "active") !== "active") {
        res.status(403).json({ error: "This BOM revision is locked or on hold." });
        return;
      }

      const items = await db
        .select()
        .from(bomItemsTable)
        .where(
          and(
            eq(bomItemsTable.bomId, bomId),
            isNull(bomItemsTable.deletedAt),
            sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
          ),
        )
        .orderBy(BOM_ITEM_ORDER);

      const matrix: string[][] = [
        EXPORT_COLUMNS.map((c) => c.header),
        ...items.map((item) => EXPORT_COLUMNS.map((c) => c.value(item))),
      ];

      const safeName = (bom.name || `BOM-${bomId}`).replace(/[^\w.-]+/g, "_").slice(0, 60);
      const filename = `BOM_${safeName}_rev${bom.revisionNumber ?? 1}_${new Date()
        .toISOString()
        .slice(0, 10)}.${format}`;

      let body: Buffer;
      let contentType: string;
      if (format === "csv") {
        body = Buffer.from(`${matrix.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`, "utf-8");
        contentType = "text/csv; charset=utf-8";
      } else {
        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet("BOM");
        // Every cell as text: a numeric cell is exactly how Excel eats the leading
        // zeros off Sr No and part numbers. Import parses text back fine.
        for (const row of matrix) sheet.addRow(row.map((v) => (v === "" ? null : v)));
        body = Buffer.from(await workbook.xlsx.writeBuffer());
        contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      }

      await auditLog({
        event: "BOM_EXPORTED",
        operatorId: req.actor?.id,
        detail: `BOM #${bomId} (${bom.name}): ${items.length} item(s) as ${format.toUpperCase()}`,
        ip: req.ip,
      });

      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("Cache-Control", "no-store");
      res.send(body);
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to export BOM" });
    }
  },
);

router.patch("/bom/:bomId", requireRole("qa", "supervisor", "admin"), requireStepUp, async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    const { name, description, version, product, customer, cavityCount, lineId, machineId } = req.body;

    if (!(await assertBomEditable(bomId, res))) return;

    const updateData: { name?: string; description?: string; version?: string; product?: string; customer?: string; cavityCount?: number; lineId?: number | null; machineId?: number | null } = {};
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (version !== undefined) updateData.version = version;
    if (product !== undefined) updateData.product = product;
    if (customer !== undefined) updateData.customer = customer;
    // Module 5: cavity_count stays required (integer >= 1) when edited.
    if (cavityCount !== undefined) {
      const cavity = Number(cavityCount);
      if (!Number.isInteger(cavity) || cavity < 1) {
        res.status(400).json({ error: "cavityCount must be an integer >= 1" });
        return;
      }
      updateData.cavityCount = cavity;
    }
    // Tagging (or re-tagging) the BOM with its line and machine. This is how every BOM that
    // predates the feature gets tagged, so it must accept a change of either or both, and
    // accept clearing them back to untagged.
    if (lineId !== undefined || machineId !== undefined) {
      const pairing = await validateLineMachine(lineId, machineId);
      if ("error" in pairing) {
        res.status(409).json({ error: pairing.error });
        return;
      }
      updateData.lineId = pairing.lineId;
      updateData.machineId = pairing.machineId;
    }
    
    const [updatedBom] = await db
      .update(bomsTable)
      .set(updateData)
      .where(eq(bomsTable.id, bomId))
      .returning();
    
    if (!updatedBom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }

    // Fetch ALL fields from bomItemsTable (complete data synchronization)
    const items = await db
      .select()
      .from(bomItemsTable)
      .where(
        and(
          eq(bomItemsTable.bomId, bomId),
          isNull(bomItemsTable.deletedAt),
          sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
        ),
      );
    const itemCount = items.length;

    invalidateBomCache();
    await auditLog({ event: "BOM_UPDATED", operatorId: req.actor?.id, detail: `BOM "${updatedBom.name}" updated`, ip: req.ip });
    await pushNotification({ type: "info", message: `BOM updated: ${updatedBom.name}`, detail: `by ${req.actor?.username ?? "system"}`, entityId: String(updatedBom.id), createdBy: req.actor?.username, eventClass: "bom", targetRole: "qa", relatedEntityType: "bom", relatedEntityId: String(updatedBom.id), createdByUserId: req.actor?.id });
    res.json({
      ...updatedBom,
      items,
      itemCount,
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to update BOM" });
  }
});

router.delete("/bom/:bomId", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    const deletedBy = req.actor?.username || "system";

    const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }

    if (bom.deletedAt) {
      res.status(400).json({ error: "BOM already in trash" });
      return;
    }

    // Soft delete - move to trash
    await db.update(bomsTable)
      .set({ deletedAt: new Date(), deletedBy })
      .where(eq(bomsTable.id, bomId));

    invalidateBomCache();
    await auditLog({ event: "BOM_DELETED", operatorId: req.actor?.id, detail: `BOM "${bom.name}" moved to trash`, ip: req.ip });
    await pushNotification({ type: "warning", message: `BOM deleted: ${bom.name}`, detail: `moved to trash by ${req.actor?.username ?? "system"}`, entityId: String(bomId), createdBy: req.actor?.username, eventClass: "bom", targetRole: "qa", relatedEntityType: "bom", relatedEntityId: String(bomId), createdByUserId: req.actor?.id });
    res.json({ success: true, message: "BOM moved to trash" });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to delete BOM" });
  }
});

router.post("/bom/:bomId/items", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    if (!(await assertBomEditable(bomId, res))) return;
    const {
      feederNumber,
      partNumber,
      internalPartNumber,
      mpn1,
      mpn2,
      mpn3,
      mpn4,
      mpn5,
      mpn6,
      mpn7,
      mpn8,
      make1,
      make2,
      make3,
      make4,
      make5,
      make6,
      make7,
      make8,
      description,
      location,
      quantity,
      itemName,
      srNo,
      rdeplyPartNo,
      referenceDesignator,
      values,
      packageDescription,
      dnpParts,
      supplier1,
      partNo1,
      supplier2,
      partNo2,
      supplier3,
      partNo3,
      remarks,
    } = req.body;
    if (!feederNumber || !partNumber) {
      res.status(400).json({ error: "feederNumber and partNumber are required" });
      return;
    }
    const [bom] = await db.select({ id: bomsTable.id }).from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }

    const parsedQuantity = Number(quantity);
    const parsedDnpParts =
      typeof dnpParts === "string"
        ? ["true", "1", "yes", "y", "x"].includes(dnpParts.trim().toLowerCase())
        : Boolean(dnpParts);

    const resolvedInternalPartNumber =
      internalPartNumber || rdeplyPartNo || partNumber || itemName || null;
    const resolvedMpn1 = mpn1 || partNo1 || null;
    const resolvedMpn2 = mpn2 || partNo2 || null;
    const resolvedMpn3 = mpn3 || partNo3 || null;
    const resolvedMake1 = make1 || supplier1 || null;
    const resolvedMake2 = make2 || supplier2 || null;
    const resolvedMake3 = make3 || supplier3 || null;

    const items = await db
      .insert(bomItemsTable)
      .values({ 
        bomId, 
        feederNumber, 
        partNumber, 
        itemName: itemName || partNumber,
        internalPartNumber: resolvedInternalPartNumber,
        make1: resolvedMake1,
        mpn1: resolvedMpn1,
        make2: resolvedMake2,
        mpn2: resolvedMpn2,
        make3: resolvedMake3,
        mpn3: resolvedMpn3,
        make4: make4 || null,
        mpn4: mpn4 || null,
        make5: make5 || null,
        mpn5: mpn5 || null,
        make6: make6 || null,
        mpn6: mpn6 || null,
        make7: make7 || null,
        mpn7: mpn7 || null,
        make8: make8 || null,
        mpn8: mpn8 || null,
        expectedMpn: resolvedMpn1,
        internalId: resolvedInternalPartNumber,
        srNo,
        rdeplyPartNo,
        referenceDesignator,
        values,
        packageDescription,
        dnpParts: parsedDnpParts,
        supplier1,
        partNo1,
        supplier2,
        partNo2,
        supplier3,
        partNo3,
        remarks,
        description, 
        location, 
        quantity: Number.isFinite(parsedQuantity) && parsedQuantity > 0 ? parsedQuantity : 1,
      })
      .returning();
    invalidateBomCache();
    await auditLog({ event: "BOM_UPDATED", operatorId: req.actor?.id, detail: `BOM #${bomId}: item "${feederNumber}" added`, ip: req.ip });
    res.status(201).json(items[0]);
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to add BOM item" });
  }
});

router.post("/bom/:bomId/import", requireRole("qa", "supervisor", "admin"), requireStepUp, async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    if (!(await assertBomEditable(bomId, res))) return;
    // Three accepted shapes — the wizard's parsed array, a legacy raw CSV string, and an .xlsx
    // workbook as base64 — resolved by the same reader the re-import route uses.
    const parsed = await readItemsFromRequest(req.body);
    if (parsed.error) {
      res.status(400).json({ error: parsed.error, imported: 0, skipped: 0, errors: [parsed.error] });
      return;
    }
    let items = parsed.items;

    if (!items.length) {
      res.status(400).json({ error: "No valid items to import", imported: 0, skipped: 0, errors: ["No items parsed"] });
      return;
    }

    // Feature 2: every row carries a Sr No. Blank ones are generated in file order; duplicates in
    // the file are reported rather than silently repaired unless renumbering was asked for.
    const srNo = assignSrNo(
      items.map((item) => item.srNo),
      req.body?.renumberSrNo === true
    );
    items = items.map((item: Record<string, string>, i: number) => ({ ...item, srNo: srNo.srNumbers[i] }));

    const [bom] = await db.select({ id: bomsTable.id }).from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found", imported: 0, skipped: 0, errors: ["Invalid bomId"] });
      return;
    }

    let imported = 0;
    const errors: string[] = [];
    const skipped: string[] = [];

    // BUG-16/17 fix: Wrap import in transaction for atomicity and add duplicate checking
    await db.transaction(async (tx) => {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const mapped = toBomItemValues(item, bomId);
        if (mapped.error) {
          errors.push(`Row ${i + 1}: ${mapped.error}`);
          continue;
        }
        const feederNumber = mapped.values.feederNumber as string;

        // Check for duplicates: same feederNumber + any matching MPN (BUG-17 fix)
        const existingItem = await tx
          .select()
          .from(bomItemsTable)
          .where(
            sql`${bomItemsTable.bomId} = ${bomId} AND ${bomItemsTable.feederNumber} = ${feederNumber} AND (
              ${bomItemsTable.mpn1} = ${item.mpn1 || null} OR
              ${bomItemsTable.mpn2} = ${item.mpn2 || null} OR
              ${bomItemsTable.mpn3} = ${item.mpn3 || null} OR
              ${bomItemsTable.mpn4} = ${item.mpn4 || null} OR
              ${bomItemsTable.mpn5} = ${item.mpn5 || null} OR
              ${bomItemsTable.mpn6} = ${item.mpn6 || null} OR
              ${bomItemsTable.mpn7} = ${item.mpn7 || null} OR
              ${bomItemsTable.mpn8} = ${item.mpn8 || null}
            )`
          )
          .limit(1);

        if (existingItem.length > 0) {
          skipped.push(`Row ${i + 1}: feeder "${feederNumber}" already exists in this BOM`);
          continue;
        }

        // Savepoint per row. A bare try/catch was not enough: once any statement in a Postgres
        // transaction fails the transaction is aborted, so the NEXT row's duplicate SELECT above
        // threw 25P02 straight out of this callback and the whole import came back 500 with
        // imported: 0. A nested tx.transaction() emits SAVEPOINT / ROLLBACK TO (drizzle
        // node-postgres), so a bad row rolls back only itself and the rest still commit.
        // ponytail: one savepoint round-trip per row — fine at 300, batch the rows into a single
        // multi-VALUES insert if programs get much bigger.
        try {
          await tx.transaction(async (row) => {
            await row.insert(bomItemsTable).values(mapped.values as any);
          });
          imported++;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          errors.push(`Row ${i + 1}: ${message}`);
        }
      }
    });

    if (imported > 0) invalidateBomCache();
    if (imported > 0) {
      await auditLog({ event: "BOM_IMPORTED", operatorId: req.actor?.id, detail: `BOM #${bomId}: imported ${imported} item(s)`, ip: req.ip });
    }
    res.json({
      imported,
      skipped: skipped.length,
      errors,
      skippedReasons: skipped,
      srNoGenerated: srNo.generated.filter(Boolean).length,
      srNoDuplicates: srNo.duplicates,
      // Finding B. `sheetRowsToItems` drops the sheet's trailing sign-off rows, and the RE-IMPORT
      // route reports them; this route did not, so an ordinary import silently discarded rows with
      // no way for the operator to know. Same list, same meaning.
      ignoredTrailing: parsed.ignoredTrailing ?? [],
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to import items", imported: 0, skipped: 0, errors: ["Internal server error"] });
  }
});

router.delete("/bom/:bomId/items/:itemId", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const itemId = Number(req.params.itemId);
    const bomId = Number(req.params.bomId);
    if (!(await assertBomEditable(bomId, res))) return;

    const [item] = await db.select().from(bomItemsTable).where(eq(bomItemsTable.id, itemId));
    if (!item || item.bomId !== bomId) {
      res.status(404).json({ error: "Item not found" });
      return;
    }
    
    await db.delete(bomItemsTable).where(eq(bomItemsTable.id, itemId));
    invalidateBomCache();
    await auditLog({ event: "BOM_UPDATED", operatorId: req.actor?.id, detail: `BOM #${bomId}: item #${itemId} removed`, ip: req.ip });
    res.status(204).send();
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to delete BOM item" });
  }
});

// Soft delete - move BOM to trash
router.patch("/bom/:bomId/delete", requireRole("qa", "supervisor", "admin"), requireStepUp, async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    const deletedBy = req.actor?.username || "system";
    
    const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }
    
    if (bom.deletedAt) {
      res.status(400).json({ error: "BOM already in trash" });
      return;
    }
    
    await db.update(bomsTable)
      .set({ deletedAt: new Date(), deletedBy })
      .where(eq(bomsTable.id, bomId));

    invalidateBomCache();
    await auditLog({ event: "BOM_DELETED", operatorId: req.actor?.id, detail: `BOM "${bom.name}" moved to trash`, ip: req.ip });
    await pushNotification({ type: "warning", message: `BOM deleted: ${bom.name}`, detail: `moved to trash by ${req.actor?.username ?? "system"}`, entityId: String(bomId), createdBy: req.actor?.username, eventClass: "bom", targetRole: "qa", relatedEntityType: "bom", relatedEntityId: String(bomId), createdByUserId: req.actor?.id });
    res.json({ success: true, message: "BOM moved to trash" });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to delete BOM" });
  }
});

// Restore from trash
router.patch("/bom/:bomId/restore", requireRole("qa", "supervisor", "admin"), requireStepUp, async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    
    const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }
    
    if (!bom.deletedAt) {
      res.status(400).json({ error: "BOM is not in trash" });
      return;
    }
    
    await db.update(bomsTable)
      .set({ deletedAt: null, deletedBy: null })
      .where(eq(bomsTable.id, bomId));

    invalidateBomCache();
    await auditLog({ event: "BOM_RESTORED", operatorId: req.actor?.id, detail: `BOM "${bom.name}" restored from trash`, ip: req.ip });
    await pushNotification({ type: "info", message: `BOM restored: ${bom.name}`, detail: `by ${req.actor?.username ?? "system"}`, entityId: String(bomId), createdBy: req.actor?.username, eventClass: "bom", targetRole: "qa", relatedEntityType: "bom", relatedEntityId: String(bomId), createdByUserId: req.actor?.id });
    res.json({ success: true, message: "BOM restored from trash" });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to restore BOM" });
  }
});

// Revision lifecycle: lock / release / hold a revision.
// status: 'active' (release, usable) | 'locked' | 'hold' (both block scanning + edits).
const STATUS_META: Record<string, { event: "BOM_LOCKED" | "BOM_RELEASED" | "BOM_HELD"; verb: string; type: "info" | "warning" }> = {
  active: { event: "BOM_RELEASED", verb: "released", type: "info" },
  locked: { event: "BOM_LOCKED", verb: "locked", type: "warning" },
  hold: { event: "BOM_HELD", verb: "put on hold", type: "warning" },
};

router.patch("/bom/:bomId/status", requireRole("qa", "supervisor", "admin"), requireStepUp, async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    const status = String(req.body?.status ?? "");
    const meta = STATUS_META[status];
    if (!meta) {
      res.status(400).json({ error: "status must be one of: active, locked, hold" });
      return;
    }

    const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }
    if (bom.deletedAt) {
      res.status(400).json({ error: "Cannot change status of a trashed BOM" });
      return;
    }

    const [updated] = await db
      .update(bomsTable)
      .set({ status })
      .where(eq(bomsTable.id, bomId))
      .returning();

    invalidateBomCache();
    await auditLog({ event: meta.event, operatorId: req.actor?.id, detail: `BOM "${bom.name}" ${meta.verb}`, ip: req.ip });
    await pushNotification({ type: meta.type, message: `BOM ${meta.verb}: ${bom.name}`, detail: `by ${req.actor?.username ?? "system"}`, entityId: String(bomId), createdBy: req.actor?.username, eventClass: "bom", targetRole: "qa", relatedEntityType: "bom", relatedEntityId: String(bomId), createdByUserId: req.actor?.id });
    res.json(updated);
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to update BOM status" });
  }
});

// Hard delete - permanently delete BOM
router.delete("/bom/:bomId/permanent", requireRole("qa", "supervisor", "admin"), requireStepUp, async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);

    const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }

    if (!bom.deletedAt) {
      res.status(400).json({ error: "Only deleted BOMs can be permanently deleted" });
      return;
    }

    await db.transaction(async (tx) => {
      const subtreeIds: number[] = [];
      const visited = new Set<number>();

      const collectSubtree = async (currentBomId: number) => {
        if (visited.has(currentBomId)) return;
        visited.add(currentBomId);

        const children = await tx
          .select({ id: bomsTable.id })
          .from(bomsTable)
          .where(eq(bomsTable.parentBomId, currentBomId));

        for (const child of children) {
          await collectSubtree(child.id);
        }

        subtreeIds.push(currentBomId);
      };

      await collectSubtree(bomId);

      for (const id of subtreeIds) {
        await tx.delete(sessionsTable).where(eq(sessionsTable.bomId, id));
        await tx.delete(changeoverSessionsTable).where(eq(changeoverSessionsTable.bomId, id));
      }

      for (const id of subtreeIds) {
        await tx.delete(bomItemsTable).where(eq(bomItemsTable.bomId, id));
      }

      for (const id of subtreeIds) {
        await tx.delete(bomsTable).where(eq(bomsTable.id, id));
      }
    });

    invalidateBomCache();
    await auditLog({ event: "BOM_PERMANENTLY_DELETED", operatorId: req.actor?.id, detail: `BOM "${bom.name}" permanently deleted`, ip: req.ip });
    await pushNotification({ type: "error", message: `BOM permanently deleted: ${bom.name}`, detail: `by ${req.actor?.username ?? "system"}`, entityId: String(bomId), createdBy: req.actor?.username, eventClass: "bom", targetRole: "qa", relatedEntityType: "bom", relatedEntityId: String(bomId), createdByUserId: req.actor?.id });
    res.status(204).send();
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to permanently delete BOM" });
  }
});

// ─── Line/machine assignment (deliberately NOT behind requireStepUp) ──────────────
// Tagging a BOM with the line and machine it runs on is PLANNING data, not BOM content.
// The step-up guard exists to stop someone editing what parts go on a board from an
// unattended terminal; a line assignment is not that. The same class of change — writing a
// line/machine pairing — is already role-only on the line roster
// (PUT /api/lines/:id/machines) and on session creation, so this makes the guard consistent
// rather than inventing a second standard.
//
// Content writes stay behind step-up on PATCH /bom/:id. This route touches only the two
// assignment columns and cannot alter a BOM's parts, quantities or MPNs.
router.patch(
  "/bom/:bomId/assignment",
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const bomId = Number(req.params.bomId);
      if (!Number.isInteger(bomId)) {
        res.status(400).json({ error: "Invalid bomId" });
        return;
      }
      if (!(await assertBomEditable(bomId, res))) return;

      const { lineId, machineId } = (req.body ?? {}) as { lineId?: unknown; machineId?: unknown };
      const pairing = await validateLineMachine(lineId, machineId);
      if ("error" in pairing) {
        res.status(409).json({ error: pairing.error });
        return;
      }

      const [updated] = await db
        .update(bomsTable)
        .set({ lineId: pairing.lineId, machineId: pairing.machineId })
        .where(eq(bomsTable.id, bomId))
        .returning({ id: bomsTable.id, name: bomsTable.name, lineId: bomsTable.lineId, machineId: bomsTable.machineId });

      if (!updated) {
        res.status(404).json({ error: "BOM not found" });
        return;
      }

      invalidateBomCache();
      await auditLog({
        event: "BOM_UPDATED",
        operatorId: req.actor?.id,
        detail: `BOM "${updated.name}" line/machine assigned -> ${pairing.lineId ?? "none"}/${pairing.machineId ?? "none"}`,
        ip: req.ip,
      });

      res.json({ id: updated.id, lineId: updated.lineId, machineId: updated.machineId });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to assign the BOM's line and machine" });
    }
  }
);

/**
 * Re-import: replace this BOM's line items with an updated file, in place (Feature 1).
 *
 * The BOM's identity — id, name, project, created date — is kept. Its items are replaced and
 * revision_number is bumped. The previous items are HARD-DELETED inside the transaction, by
 * explicit decision, so they cannot be recovered afterwards: the BOM_REIMPORTED audit entry below
 * is the only surviving record of what they were.
 *
 * `preview` defaults to TRUE. Everything before the transaction is a SELECT, so a caller that
 * forgets the flag gets the diff and writes nothing, rather than silently replacing a BOM.
 *
 * Step-up is enforced ONLY on the commit (`preview: false`): the preview fires before the user has
 * re-entered their password, so applying requireStepUp to it would 403 the -diff itself (the reauth
 * proof lasts 5 minutes, so it would work only for someone who stepped up recently — a bug the
 * fresh-cookie test helper never tripped). The write path is what needs the password.
 */
function requireStepUpForCommit(req: AuthRequest, res: Response, next: NextFunction): void {
  if ((req.body ?? {}).preview === false) {
    requireStepUp(req, res, next);
    return;
  }
  next();
}

router.post("/bom/:bomId/reimport", requireRole("qa", "supervisor", "admin"), requireStepUpForCommit, async (req: AuthRequest, res) => {
  try {
    const bomId = Number(req.params.bomId);
    if (!Number.isInteger(bomId) || bomId <= 0) {
      res.status(400).json({ error: "Invalid BOM id" });
      return;
    }
    // A locked or held revision must be released before its contents can change.
    if (!(await assertBomEditable(bomId, res))) return;

    const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    if (!bom) {
      res.status(404).json({ error: "BOM not found" });
      return;
    }

    const parsed = await readItemsFromRequest(req.body);
    if (parsed.error) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (!parsed.items.length) {
      res.status(400).json({ error: "The file contained no usable rows." });
      return;
    }

    const srNo = assignSrNo(parsed.items.map((item) => item.srNo), req.body?.renumberSrNo === true);
    // Annotated: spreading a Record into an object literal drops its index signature, which would
    // hide every other column from the rest of this handler.
    const incoming: Record<string, string>[] = parsed.items.map((item, i) => ({
      ...item,
      srNo: srNo.srNumbers[i],
    }));

    // Map and validate EVERY row before touching anything. A re-import is a replace, and a
    // half-applied one would be worse than a refusal — so one bad row fails the whole batch, which
    // is the opposite of what the ordinary import does (and deliberately so).
    const mapped: Record<string, unknown>[] = [];
    const rowErrors: string[] = [];
    for (let i = 0; i < incoming.length; i += 1) {
      const result = toBomItemValues(incoming[i], bomId);
      if (result.error) rowErrors.push(`Row ${i + 1}: ${result.error}`);
      else mapped.push(result.values);
    }
    if (rowErrors.length > 0) {
      res.status(400).json({ error: "The file has invalid rows.", errors: rowErrors });
      return;
    }

    const currentItems = await db.select().from(bomItemsTable).where(liveBomItemsWhere(bomId));
    const diff = diffBomItems(
      currentItems.map((row) => toDiffRow(row as unknown as Record<string, unknown>)),
      mapped.map((row) => toDiffRow(row)),
    );
    const orphans = await findOrphanedFeederNumbers(bomId, incoming.map((item) => item.feederNumber));
    const affecting = await findSessionsAffectingReimport(bomId);

    const currentRevision = bom.revisionNumber ?? 1;
    const nextRevision = currentRevision + 1;

    // REFUSE, not warn. A running session's report would be rewritten underneath it. The check runs
    // before the preview too, so the caller learns about it without having to attempt a write.
    // Fail-closed by construction: if the query throws, the outer catch answers 500 and nothing is
    // written, so a failed safety check can never be mistaken for a clean one.
    if (affecting.blocking.length > 0) {
      const names = affecting.blocking.map((s) => `${s.id} (${s.status})`).join(", ");
      res.status(409).json({
        error:
          `This BOM is in use by ${affecting.blocking.length} unfinished session(s): ${names}. ` +
          `Their reports read the live BOM, so replacing it would change what they show — including ` +
          `scans already recorded. A changeover session cannot be closed or cancelled from the app, ` +
          `so contact the developer to resolve these before re-importing.`,
        blockingSessions: affecting.blocking,
      });
      return;
    }

    if (req.body?.preview !== false) {
      res.json({
        preview: true,
        bomId,
        bomName: bom.name,
        currentRevision,
        nextRevision,
        oldCount: currentItems.length,
        newCount: mapped.length,
        added: diff.added.map((row) => ({ srNo: row.srNo, feederNumber: row.feederNumber })),
        removed: diff.removed.map((row) => ({ srNo: row.srNo, feederNumber: row.feederNumber })),
        changed: diff.changed,
        unchanged: diff.unchanged,
        duplicateFeeders: diff.duplicates,
        srNoGenerated: srNo.generated.filter(Boolean).length,
        srNoDuplicates: srNo.duplicates,
        ignoredTrailing: parsed.ignoredTrailing ?? [],
        orphanedHistory: orphans,
        warnedSessions: affecting.warned,
        irreversible: true,
        irreversibleNote:
          "Confirming replaces this BOM's line items permanently. The current rows are deleted, not moved to Trash.",
      });
      return;
    }

    // Re-check inside the write path rather than trusting the preview's earlier answer: a session
    // can start between the two requests, and the one that matters is the state at the moment the
    // rows are actually replaced.
    if ((await findSessionsAffectingReimport(bomId)).blocking.length > 0) {
      res.status(409).json({
        error:
          "A session started using this BOM while the re-import was being prepared. Retry once it is finished.",
      });
      return;
    }

    await db.transaction(async (tx) => {
      // Live rows only, so anything already parked in this BOM's Trash stays there.
      await tx.delete(bomItemsTable).where(liveBomItemsWhere(bomId));
      await tx.insert(bomItemsTable).values(mapped as any);
      await tx
        .update(bomsTable)
        .set({ updatedAt: new Date(), revisionNumber: nextRevision })
        .where(eq(bomsTable.id, bomId));
    });

    invalidateBomCache();

    await auditLog({
      event: "BOM_REIMPORTED",
      operatorId: req.actor?.id,
      detail:
        `BOM #${bomId}: re-imported — revision ${currentRevision} -> ${nextRevision}, ` +
        `${currentItems.length} item(s) replaced by ${mapped.length} ` +
        `(added ${diff.added.length}, removed ${diff.removed.length}, changed ${diff.changed.length})`,
      ip: req.ip,
    });

    await pushNotification({
      type: "warning",
      message: `BOM replaced: ${bom.name}`,
      detail: `revision ${currentRevision} -> ${nextRevision} by ${req.actor?.username ?? "system"}`,
      entityId: String(bomId),
      createdBy: req.actor?.username,
      eventClass: "bom",
      targetRole: "qa",
      relatedEntityType: "bom",
      relatedEntityId: String(bomId),
      createdByUserId: req.actor?.id,
    });

    res.json({
      preview: false,
      bomId,
      revisionNumber: nextRevision,
      replaced: currentItems.length,
      imported: mapped.length,
      added: diff.added.length,
      removed: diff.removed.length,
      changed: diff.changed.length,
      orphanedHistory: orphans,
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to re-import the BOM" });
  }
});

export default router;
