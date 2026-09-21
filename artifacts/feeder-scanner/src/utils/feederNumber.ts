/**
 * Feeder-number normalisation — CLIENT copy.
 *
 * MIRRORS `artifacts/api-server/src/lib/feederNumber.ts`. Keep the two in lockstep, the same way
 * `bomOrder.ts` mirrors the server's ORDER BY: they are separate packages, so the logic is
 * duplicated deliberately, and a change to one without the other reintroduces the bug below.
 *
 * WHY. The same physical feeder gets written several ways: `FL-32`, `FL32`, `fl 32`, `FL_32`.
 * Comparisons here were `s.feederNumber === item.feederNumber` — case-SENSITIVE and
 * punctuation-sensitive — so a BOM item edited from `ysmf-135` to `ysmf135` matched none of the
 * scans recorded under the old spelling. The changeover then showed that feeder as unverified for
 * ever, while the server (once fixed) considered it done. Same failure the reports had.
 *
 * Uppercase, then drop everything that is not A-Z0-9. Leading zeros are KEPT: `F01` and `F1` can
 * be genuinely different slots, and collapsing them would invent matches nothing scanned.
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
  // Two blanks are NOT a match — both normalise to "" and would falsely agree.
  return left !== "" && left === right;
}
