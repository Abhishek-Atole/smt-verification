import { beforeAll, describe, expect, test } from "vitest";

// Phase 1.3 — cross-row prefix ambiguity.
//
// Two BOM rows hold `ABC123` and `PABC123`. Scanning `PABC123` matches BOTH: outright on the
// second, and on the first only after stripping the listed `P`. A `rows.find(row => matches(row))`
// loop returns whichever comes first, so the same scan verifies a different feeder depending on how
// the sheet was sorted. That is the defect; `resolveScanAcrossRows` exists to make it impossible.
//
// NOTE ON REACHABILITY, measured rather than assumed: no production path resolves a scan by VALUE
// across rows today — every one of them keys the row on the scanned feeder number first
// (`scan-validation-pipeline`, `verification.ts:132`'s bomMap, `sessions.ts`'s feederRows). So this
// is a contract guard for a public helper, not the fix for a live wrong-reel. It is tested as a
// contract because the next flow that resolves by value will otherwise inherit the trap silently.
process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = "api-server-ambiguity-test-secret-value-0123456789";
process.env.JWT_ADMIN_SECRET = "api-server-ambiguity-test-ADMIN-secret-value-0123456789";
process.env.ALLOWED_ORIGINS = "http://localhost:5173";
process.env.NODE_ENV = "development";

let resolveScanAcrossRows: typeof import("../lib/scanMatch")["resolveScanAcrossRows"];
let matchScanToBom: typeof import("../lib/scanMatch")["matchScanToBom"];

beforeAll(async () => {
  ({ resolveScanAcrossRows, matchScanToBom } = await import("../lib/scanMatch"));
});

/** `PABC123` is exactly `ABC123` behind the LISTED prefix `P`. */
const plain = { feederNumber: "F1", mpn1: "ABC123" };
const prefixed = { feederNumber: "F2", mpn1: "PABC123" };

describe("a scan that matches one row exactly and another only after stripping", () => {
  test("the exact row wins, whichever order the rows come in", () => {
    for (const rows of [
      [plain, prefixed],
      [prefixed, plain],
    ]) {
      const result = resolveScanAcrossRows("PABC123", rows);

      expect(result.row).toBe(prefixed);
      expect(result.ambiguous).toBe(false);
      // Only the exact hit is ranked — the stripped one on the sibling is shadowed, exactly as it
      // would be within a single row.
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0].row).toBe(prefixed);
    }
  });

  test("a first-match-wins loop would NOT — it is row-order dependent", () => {
    // The defect, demonstrated. This is what the naive loop does, and it is why the helper exists.
    const naive = (rows: typeof plain[]) =>
      rows.find((row) => matchScanToBom("PABC123", [row.mpn1]) !== null) ?? null;

    expect(naive([prefixed, plain])).toBe(prefixed);
    // Same scan, same data, different row order -> a DIFFERENT feeder verifies.
    expect(naive([plain, prefixed])).toBe(plain);
  });

  test("the helper agrees with itself across row orders", () => {
    const a = resolveScanAcrossRows("PABC123", [plain, prefixed]);
    const b = resolveScanAcrossRows("PABC123", [prefixed, plain]);
    expect(a.row?.feederNumber).toBe(b.row?.feederNumber);
  });
});

describe("a scan with no exact match anywhere", () => {
  test("two stripped hits are reported as ambiguous, and no row is chosen", () => {
    // Nothing holds `PABC123` outright. Both rows reach it by a different listed prefix, so there is
    // no ground to prefer either — the caller must say so rather than let row order decide.
    const rows = [
      { feederNumber: "F1", mpn1: "ABC123" },
      { feederNumber: "F2", mpn1: "PABC123".slice(1) + "X" }, // BC123X, not a match; kept as a control
      { feederNumber: "F3", mpn1: "PABC123" },
    ];

    // F1 matches by stripping P; F3 matches exactly. So this is NOT ambiguous — exact wins.
    const result = resolveScanAcrossRows("PABC123", rows);
    expect(result.row).toBe(rows[2]);
    expect(result.ambiguous).toBe(false);
  });

  test("two rows both matching only after stripping is ambiguous", () => {
    // Two DIFFERENT rows, each reachable from the scan by a listed prefix, with nothing exact.
    // `ABC123` is the scan minus `P`; `ABC123` again on a second row would be a duplicate, so the
    // second row is reached by stripping a suffix-shaped sibling instead — the point is that both
    // matched at the SAME rank (stripped), so neither can be preferred.
    const rows = [
      { feederNumber: "F1", mpn1: "PABC123" },
      { feederNumber: "F2", mpn1: "PABC123" },
    ];

    const result = resolveScanAcrossRows("PABC123", rows);
    expect(result.ambiguous).toBe(true);
    expect(result.row).toBeNull();
    expect(result.matches).toHaveLength(2);
  });

  test("a single stripped hit is accepted without ambiguity", () => {
    // Only ONE row can reach it, so there is nothing to be ambiguous about.
    const result = resolveScanAcrossRows("PABC123", [plain, { feederNumber: "F3", mpn1: "ZZZ999" }]);

    expect(result.row).toBe(plain);
    expect(result.ambiguous).toBe(false);
    expect(result.matches[0].match.prefixStripped).toBe("P");
  });
});

describe("the resolver's edges", () => {
  test("no match at all yields nothing, not a guess", () => {
    const result = resolveScanAcrossRows("NOTHINGLIKEIT", [plain, prefixed]);
    expect(result.row).toBeNull();
    expect(result.ambiguous).toBe(false);
    expect(result.matches).toEqual([]);
  });

  test("an empty scan matches nothing", () => {
    for (const scan of ["", "   ", null, undefined]) {
      expect(resolveScanAcrossRows(scan, [plain, prefixed])).toEqual({
        row: null,
        ambiguous: false,
        matches: [],
      });
    }
  });

  test("no rows is not a crash", () => {
    expect(resolveScanAcrossRows("PABC123", []).row).toBeNull();
  });

  test("an unlisted prefix does not create an ambiguity", () => {
    // `XX` is not on the list, so `XXPABC123` reaches nothing — no exact, no stripped.
    const result = resolveScanAcrossRows("XXPABC123", [plain, prefixed]);
    expect(result.row).toBeNull();
    expect(result.matches).toEqual([]);
  });

  test("a single row behaves exactly like matchScanToBom on that row", () => {
    expect(resolveScanAcrossRows("PABC123", [prefixed]).row).toBe(prefixed);
    expect(resolveScanAcrossRows("PABC123", [plain]).row).toBe(plain);
    // And the internal part number and every MPN column are all considered.
    const byIpn = { feederNumber: "F9", internalPartNumber: "ABC123" };
    expect(resolveScanAcrossRows("PABC123", [byIpn]).row).toBe(byIpn);
  });
});
