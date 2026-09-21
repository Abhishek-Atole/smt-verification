import { sql, type SQL } from "drizzle-orm";
import type { AnyColumn } from "drizzle-orm";

/**
 * Feeder-number normalisation.
 *
 * WHY THIS EXISTS. The same physical feeder gets written several ways: `FL-32`, `FL32`, `fl 32`,
 * `FL_32`. Every comparison in this codebase was case-insensitive but NOT punctuation-insensitive
 * — `trim().toLowerCase()` or `trim().toUpperCase()` — so those were all treated as different
 * feeders.
 *
 * That turned a cosmetic BOM edit into a data-integrity incident: a BOM item changed from
 * `ysmf-135` to `ysmf135` stranded every scan recorded under the old spelling. The scans were
 * still present and still `ok`, but they no longer matched any BOM item, so ~20 completed
 * changeovers reported that feeder as MISSING and read as incomplete. Restoring the old spelling
 * "fixed" them again — the same failure mode as editing the BOM, reached by a different route.
 *
 * Uppercase, then drop everything that is not A-Z0-9.
 *
 * Leading zeros are deliberately KEPT: `F01` and `F1` can be genuinely different slots, and
 * collapsing them would invent matches that were never scanned. Only formatting is discarded —
 * case, hyphens, underscores, spaces.
 */
export function normalizeFeederNumber(value: string | null | undefined): string {
  return String(value ?? "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

/** True when two feeder numbers refer to the same slot regardless of formatting. */
export function sameFeederNumber(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeFeederNumber(a);
  const right = normalizeFeederNumber(b);
  // Two blanks are NOT a match — both would normalise to "" and falsely agree.
  return left !== "" && left === right;
}

/**
 * The SQL equivalent, for comparing a stored column. `normalizeFeederNumber` is JS; a column has
 * to be normalised inside the query or the comparison happens against the raw stored spelling —
 * which is the whole bug.
 */
export function sqlFeederExpr(column: AnyColumn): SQL {
  return sql`regexp_replace(upper(${column}), '[^A-Z0-9]', '', 'g')`;
}
