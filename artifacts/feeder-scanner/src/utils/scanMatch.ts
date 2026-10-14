// KEPT IN SYNC WITH artifacts/api-server/src/lib/scanMatch.ts — deliberately a copy, not an import.
//
// The two artifacts cannot share a module. `lib/shared` is not a workspace package, and worse,
// scripts/package-release.sh removes it from every release tarball (the `rm -rf lib/shared` line)
// while gating the rest of the tree behind a hardcoded keep-list. Adding a shared package would
// mean editing release tooling that this repo's own history says fails silently when missed.
//
// So this copy is intentional. The server is authoritative and stores the match result, which means
// drift here costs a confusing on-screen message, never corrupt data. The SAME test table lives in
// both __tests__/scanMatch.test.ts files: change the rules, change both copies, run both suites.

/**
 * Scan-to-BOM matching.
 *
 * WHY THIS EXISTS. A spool's printed label often carries the vendor's own prefix in front of the
 * part number it actually is: the BOM says `CQ05S8F5600T5E`, the label reads `30PCQ05S8F5600T5E`.
 * Every comparison in this codebase was a bare exact string compare — `trim().toUpperCase() ===` —
 * so those scans failed, and they failed in five separate backend places and three frontend ones,
 * each of which had to be corrected independently.
 *
 * WHAT IS AND IS NOT TOLERATED. Matching is exact, always. The only tolerance is that ONE prefix
 * from `SCAN_PREFIXES` and ONE suffix from `SCAN_SUFFIXES` may be removed before the comparison.
 * Both lists are written by hand, so "a prefix can be up to 4 characters" relaxes the LENGTH of an
 * entry and never the SET of accepted ones: `XX30PCQ05S8F5600T5E` stays a non-match, because nobody
 * wrote `XX30` down. That is the whole point. A false positive here means the wrong reel passes
 * verification and nothing downstream catches it — a manufacturing defect, not a UX annoyance.
 *
 * Exact-first also means an MPN that genuinely begins with a listed prefix still matches itself.
 *
 * WHAT THIS DELIBERATELY DOES NOT UNIFY. The call sites disagree about *precedence* — which field
 * wins when a scan matches more than one — and about how the internal part number is tokenized
 * (`/\s+/` in one place, `/[\s/]+/` in another, the latter pinned to the client by a comment).
 * Those disagreements are pre-existing and they change which `matchedField` a scan reports, so they
 * are left exactly as they were. This module unifies the *comparison* only.
 */

/** Leading vendor markers. Entries may be up to 4 chars. Add real ones as labels demand. */
export const SCAN_PREFIXES: readonly string[] = ["30P", "P"];

/** Trailing vendor/lot markers. Entries may be up to 2 chars. */
export const SCAN_SUFFIXES: readonly string[] = [];

// Longest-first, so a longer vendor code is consumed before a shorter one that is its tail.
const PREFIXES = [...SCAN_PREFIXES].sort((a, b) => b.length - a.length);
const SUFFIXES = [...SCAN_SUFFIXES].sort((a, b) => b.length - a.length);

// Whitespace, C0/C1 controls, DEL, and the zero-width characters barcode decoders emit.
// Printable non-ASCII is deliberately kept — micro and ohm signs appear in real scanned text.
const HIDDEN = /[\s\u0000-\u001F\u007F-\u009F\u200B-\u200F\uFEFF]/g;

/** Trim, uppercase, and drop every hidden character a scanner can smuggle into a value. */
export function normalizeScan(value: string | null | undefined): string {
  return String(value ?? "").replace(HIDDEN, "").toUpperCase();
}

export interface ScanMatch {
  /** The BOM value that matched, normalized. */
  matchedValue: string;
  /** The listed prefix removed from the scan, or null when none was needed. */
  prefixStripped: string | null;
  /** The listed suffix removed from the scan, or null when none was needed. */
  suffixStripped: string | null;
  /** Ready-made label for the scan log and UI, e.g. `30P + CQ05S8F5600T5E`. */
  label: string;
}

function makeMatch(value: string, prefix: string | null, suffix: string | null): ScanMatch {
  return {
    matchedValue: value,
    prefixStripped: prefix,
    suffixStripped: suffix,
    label: [prefix, value, suffix].filter(Boolean).join(" + "),
  };
}

/**
 * Match one scanned value against ONE BOM value.
 *
 * Exact first; then at most one listed prefix and at most one listed suffix removed, re-compared
 * for exact equality. Never `includes`, never fuzzy, never an arbitrary-character allowance.
 *
 * This is the primitive. Call sites comparing a scan against a single column use it directly, so
 * they keep their own precedence and can still report which field matched.
 */
export function matchesBomValue(
  scanned: string | null | undefined,
  bomValue: string | null | undefined
): ScanMatch | null {
  const scan = normalizeScan(scanned);
  const value = normalizeScan(bomValue);
  if (!scan || !value) return null;

  // Exact — before any stripping, so a BOM value that genuinely starts with a listed prefix
  // still matches itself rather than being read as "prefix + something".
  if (scan === value) return makeMatch(value, null, null);

  for (const prefix of PREFIXES) {
    if (!scan.startsWith(prefix) || scan.length <= prefix.length) continue;
    const afterPrefix = scan.slice(prefix.length);

    if (afterPrefix === value) return makeMatch(value, prefix, null);

    for (const suffix of SUFFIXES) {
      if (!afterPrefix.endsWith(suffix) || afterPrefix.length <= suffix.length) continue;
      if (afterPrefix.slice(0, -suffix.length) === value) return makeMatch(value, prefix, suffix);
    }
  }

  for (const suffix of SUFFIXES) {
    if (!scan.endsWith(suffix) || scan.length <= suffix.length) continue;
    if (scan.slice(0, -suffix.length) === value) return makeMatch(value, null, suffix);
  }

  return null;
}

/**
 * Match one scanned value against several candidate values for ONE BOM row; first hit wins.
 *
 * An exact match anywhere in the row beats a stripped one, so a sibling value cannot shadow an
 * MPN that legitimately starts with a listed prefix.
 *
 * Returns null when nothing matches. Callers holding several rows should call this per row and
 * surface ambiguity themselves rather than let a first-match win silently.
 */
export function matchScanToBom(
  scanned: string | null | undefined,
  bomValues: (string | null | undefined)[]
): ScanMatch | null {
  const scan = normalizeScan(scanned);
  if (!scan) return null;

  const values = bomValues.map(normalizeScan).filter((value) => value !== "");
  if (values.length === 0) return null;

  if (values.includes(scan)) return makeMatch(scan, null, null);

  for (const value of values) {
    const hit = matchesBomValue(scan, value);
    if (hit) return hit;
  }

  return null;
}

/**
 * Match one scanned value against several BOM rows, refusing to pick when it cannot choose.
 *
 * THE TRAP. Two rows hold `ABC123` and `PABC123`. Scanning `PABC123` matches BOTH — outright on the
 * second, and on the first only after stripping the listed `P`. A `rows.find(row => matches(row))`
 * loop then returns whichever row happens to come first, so the answer depends on BOM row order.
 * The same scan verifies a different feeder depending on how the sheet was sorted.
 *
 * EXACT BEATS STRIPPED, ACROSS ROWS — the rule `matchScanToBom` already applies inside a single
 * row, where a listed prefix must not make an exact MPN unreachable. A stripped hit on a sibling
 * therefore is NOT ambiguity when some row holds the value outright; it is shadowed, exactly as it
 * would be within one row.
 *
 * Only when nothing matches exactly do stripped hits compete, and if more than one row matches then
 * `row` is null and `ambiguous` is true, so a caller cannot silently take the first.
 *
 * `matches` is ranked best-first: the exact hits when there are any, otherwise every stripped hit.
 */
export function resolveScanAcrossRows<T extends Record<string, unknown>>(
  scanned: string | null | undefined,
  rows: T[]
): {
  /** The single answer. NULL when nothing matched OR when the match is ambiguous — never a guess. */
  row: T | null;
  /** True when more than one row matched at the same rank. Surface it; do not pick. */
  ambiguous: boolean;
  /** Every equally-ranked match, best-first. */
  matches: Array<{ row: T; match: ScanMatch }>;
} {
  const scan = normalizeScan(scanned);
  if (!scan) return { row: null, ambiguous: false, matches: [] };

  const hits: Array<{ row: T; match: ScanMatch }> = [];
  for (const row of rows) {
    const match = matchScanToBom(scan, bomScanValues(row));
    if (match) hits.push({ row, match });
  }

  const exact = hits.filter((hit) => hit.match.prefixStripped === null && hit.match.suffixStripped === null);
  const matches = exact.length > 0 ? exact : hits;

  return {
    row: matches.length === 1 ? matches[0].row : null,
    ambiguous: matches.length > 1,
    matches,
  };
}

/**
 * Every BOM value an internal part number offers a scan.
 *
 * UNIFIED ACROSS EVERY CALL SITE, which is the point. These used to disagree — `/\s+/` in the scan
 * pipeline, the verification service and the report, against `/[\s/]+/` on the legacy scan endpoint
 * and the client. `INTBUZ/R&D/R1.1 /T-206506` therefore produced a different candidate list on each
 * path, the two live scan endpoints accepted different scans for the same BOM, and the screen
 * offered tokens the server refused.
 *
 * WHAT IS A CANDIDATE:
 *   * the whole value, whitespace-stripped  -> "INTBUZ/R&D/R1.1/T-206506"
 *   * each whitespace-separated token       -> "INTBUZ/R&D/R1.1", "/T-206506"
 *   * each token with leading/trailing "/" trimmed -> "INTBUZ/R&D/R1.1", "T-206506"
 *
 * Edge trimming is what makes a slash-separated composite usable WITHOUT splitting it: the
 * separator stays glued to whichever token touches it, so the operator's `T-206506` needs the
 * slash taken off the end of the candidate, not the candidate torn in half.
 *
 * WHAT IS NOT A CANDIDATE: a token is never split further. So `R1.1`, `R&D` and `INTBUZ` are not
 * candidates, and neither is one of them behind a prefix — `30PR1.1` strips the listed `30P` and
 * lands on `R1.1`, which is nothing. Those are revision numbers and fragments, and a scan of one
 * must not verify a reel: a false positive here means the wrong spool passes and nothing downstream
 * catches it.
 *
 * `normalizeScan` strips whitespace, so each token must be normalized on its own — normalizing the
 * value once would collapse it into a single string equal to neither token.
 */
export function internalPartNumberCandidates(raw: string | null | undefined): string[] {
  const value = String(raw ?? "");
  const candidates: string[] = [];

  const whole = normalizeScan(value);
  if (whole) candidates.push(whole);

  for (const token of value.split(/\s+/)) {
    const normalized = normalizeScan(token);
    if (!normalized) continue;
    candidates.push(normalized);

    const edgeTrimmed = normalized.replace(/^\/+|\/+$/g, "");
    if (edgeTrimmed) candidates.push(edgeTrimmed);
  }

  return Array.from(new Set(candidates));
}

/** The internal part number's candidates, then every MPN column — one BOM row's matchable values. */
export function bomScanValues(item: Record<string, unknown> | null | undefined): string[] {
  if (!item) return [];

  const values = internalPartNumberCandidates(item.internalPartNumber as string | null | undefined);

  for (let n = 1; n <= 8; n += 1) {
    const mpn = normalizeScan(item[`mpn${n}`] as string | null | undefined);
    if (mpn) values.push(mpn);
  }

  return Array.from(new Set(values));
}
