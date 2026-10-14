import { describe, expect, test } from "vitest";
import {
  SCAN_PREFIXES,
  bomScanValues,
  internalPartNumberCandidates,
  matchScanToBom,
  matchesBomValue,
  normalizeScan,
  resolveScanAcrossRows,
} from "../scanMatch";

const MPN = "CQ05S8F5600T5E";

function match(scanned: string, bomValue: string = MPN) {
  return matchScanToBom(scanned, [bomValue]);
}

// The eight rows the spec mandates, verbatim. The three negatives are the ones that carry the
// weight — they are what proves no loose matching crept in. If a change makes any of them match,
// the change is wrong, whatever else it fixes.
describe("Feature 3 — the mandated match table", () => {
  const cases: [string, string, "exact" | "30P" | "P" | null][] = [
    ["CQ05S8F5600T5E", MPN, "exact"],
    ["30PCQ05S8F5600T5E", MPN, "30P"],
    ["PCQ05S8F5600T5E", MPN, "P"],
    ["pcq05s8f5600t5e", MPN, "P"],
    ["30PCQ05S8F5600T5E\r\n", MPN, "30P"],
    ["30PCQ05S8F5600T5X", MPN, null],
    ["XX30PCQ05S8F5600T5E", MPN, null],
    ["CQ05S8F5600T5E123", MPN, null],
  ];

  test.each(cases)("%s vs %s → %s", (scanned, bomValue, expected) => {
    const result = match(scanned, bomValue);
    if (expected === null) {
      expect(result).toBeNull();
      return;
    }
    expect(result).not.toBeNull();
    expect(result!.matchedValue).toBe(MPN);
    expect(result!.prefixStripped).toBe(expected === "exact" ? null : expected);
    expect(result!.suffixStripped).toBeNull();
  });

  test("a prefix match reports the removed prefix for the scan log", () => {
    expect(match("30PCQ05S8F5600T5E")!.label).toBe("30P + CQ05S8F5600T5E");
    expect(match("PCQ05S8F5600T5E")!.label).toBe("P + CQ05S8F5600T5E");
    // An exact match is labelled by the value alone — nothing was stripped.
    expect(match(MPN)!.label).toBe(MPN);
  });
});

describe("exact-first ordering", () => {
  test("a BOM value that genuinely starts with a listed prefix matches itself, not the stripped form", () => {
    // The real case: the label reads `PPC0603...` for BOM P/N `PC0603...`. Because exact runs
    // first, `PC0603K` matches `PC0603K` — it is never read as "prefix P + C0603K".
    const result = matchScanToBom("PC0603K", ["PC0603K", "C0603K"]);
    expect(result!.matchedValue).toBe("PC0603K");
    expect(result!.prefixStripped).toBeNull();
  });

  test("a listed prefix is only ever stripped when the remainder matches exactly", () => {
    // `P` strips to `CQ05S8F5600T5E`, which is not in this row's values.
    expect(matchScanToBom("PCQ05S8F5600T5E", ["SOMETHING-ELSE"])).toBeNull();
  });

  test("stripping applies to the SCAN only, never to the stored BOM value", () => {
    // A BOM column that literally stores the label form is matched exactly by the same label.
    expect(match("30PCQ03WAF4701T5E", "30PCQ03WAF4701T5E")!.prefixStripped).toBeNull();
    // But a bare scan is NOT rescued by the BOM value carrying a prefix: the spec strips
    // prefixes from the scanned value, and broadening it here would re-open false positives.
    expect(match("CQ03WAF4701T5E", "30PCQ03WAF4701T5E")).toBeNull();
  });
});

describe("normalizeScan", () => {
  test("drops whitespace, control characters and zero-width scanner junk", () => {
    expect(normalizeScan("  cq05 s8f5600t5e \r\n\t")).toBe("CQ05S8F5600T5E");
    // Escaped on purpose: a literal zero-width or control character in source is unreadable
    expect(normalizeScan("CQ05\u200BS8F5600T5E")).toBe("CQ05S8F5600T5E");   // zero-width space
    expect(normalizeScan("CQ05\uFEFFS8F5600T5E")).toBe("CQ05S8F5600T5E");   // BOM marker
    expect(normalizeScan("CQ05\u0007S8F5600T5E")).toBe("CQ05S8F5600T5E");   // BEL
  });

  test("keeps printable non-ASCII instead of deleting it, and normalizes it consistently", () => {
    // toUpperCase maps µ (MICRO SIGN, U+00B5) to Μ (GREEK CAPITAL MU, U+039C).
    // Surprising, but deterministic — and harmless, because BOTH sides of every comparison
    // run through normalizeScan, so a scanned value and a stored one still meet on the same
    // string. What matters is that the character survives rather than being dropped.
    expect(normalizeScan("4.7\u00b5F")).toBe("4.7\u039cF");
    expect(normalizeScan("4.7\u00b5f")).toBe(normalizeScan("4.7\u00b5F"));
    expect(normalizeScan("4.7\u00b5F")).toHaveLength(5);
  });

  test("blank and nullish values normalize to empty", () => {
    for (const value of ["", "   ", null, undefined, "\r\n"]) {
      expect(normalizeScan(value)).toBe("");
    }
  });
});

describe("ambiguity is reported, not resolved", () => {
  test("a scan matching two BOM rows matches both when each is asked", () => {
    // The helper answers per row. Callers holding several rows collect the hits and surface the
    // ambiguity rather than letting a first-match win.
    const rows = [MPN, "PCQ05S8F5600T5E"];
    const hits = rows.filter((row) => matchScanToBom("PCQ05S8F5600T5E", [row]) !== null);
    expect(hits).toEqual([MPN, "PCQ05S8F5600T5E"]);
  });

  test("no values at all is a non-match, not a crash", () => {
    expect(matchScanToBom("ANYTHING", [])).toBeNull();
    expect(matchScanToBom("ANYTHING", [null, undefined, ""])).toBeNull();
    expect(matchScanToBom("", [MPN])).toBeNull();
  });
});

describe("resolveScanAcrossRows — exact beats stripped, across rows", () => {
  const plain = { feederNumber: "F1", mpn1: "ABC123" };
  const prefixed = { feederNumber: "F2", mpn1: "PABC123" };

  test("the exact row wins whichever order the rows come in", () => {
    for (const rows of [
      [plain, prefixed],
      [prefixed, plain],
    ]) {
      const result = resolveScanAcrossRows("PABC123", rows);
      expect(result.row).toBe(prefixed);
      expect(result.ambiguous).toBe(false);
      expect(result.matches).toHaveLength(1);
    }
  });

  test("a first-match-wins loop is row-order dependent — the trap this prevents", () => {
    const naive = (rows: typeof plain[]) =>
      rows.find((row) => matchScanToBom("PABC123", [row.mpn1]) !== null) ?? null;
    expect(naive([prefixed, plain])).toBe(prefixed);
    expect(naive([plain, prefixed])).toBe(plain);
  });

  test("two equally-ranked hits are ambiguous, and no row is returned", () => {
    const result = resolveScanAcrossRows("PABC123", [
      { feederNumber: "F1", mpn1: "PABC123" },
      { feederNumber: "F2", mpn1: "PABC123" },
    ]);
    expect(result.ambiguous).toBe(true);
    expect(result.row).toBeNull();
  });

  test("a single stripped hit is accepted", () => {
    const result = resolveScanAcrossRows("PABC123", [plain, { feederNumber: "F3", mpn1: "ZZZ999" }]);
    expect(result.row).toBe(plain);
    expect(result.ambiguous).toBe(false);
  });

  test("nothing matched is not a guess", () => {
    expect(resolveScanAcrossRows("NOTHINGLIKEIT", [plain, prefixed]).row).toBeNull();
    expect(resolveScanAcrossRows("", [plain]).matches).toEqual([]);
  });
});

describe("bomScanValues — the multi-token internal part number trap", () => {
  const item = {
    internalPartNumber: "INTBUZ/R&D/R1.1 /T-206506",
    mpn1: MPN,
    mpn2: "",
    mpn3: "CC0603KRX7R9BB104",
  };

  test("offers the whole value, each token, and every MPN — all normalized", () => {
    expect(bomScanValues(item)).toEqual([
      "INTBUZ/R&D/R1.1/T-206506",
      "INTBUZ/R&D/R1.1",
      "/T-206506",
      // Phase 1.2 added the edge-trimmed token, so the operator's `T-206506` matches.
      "T-206506",
      MPN,
      "CC0603KRX7R9BB104",
    ]);
  });

  test("scanning either the whole internal number or a single token still matches", () => {
    // This is the case that breaks if the value is normalized once instead of per token: the
    // whitespace-free whole string equals neither token on its own.
    expect(matchScanToBom("INTBUZ/R&D/R1.1 /T-206506", bomScanValues(item))!.matchedValue).toBe(
      "INTBUZ/R&D/R1.1/T-206506"
    );
    expect(matchScanToBom("intbuz/r&d/r1.1", bomScanValues(item))!.matchedValue).toBe(
      "INTBUZ/R&D/R1.1"
    );
  });

  test("a null row yields no values", () => {
    expect(bomScanValues(null)).toEqual([]);
    expect(bomScanValues(undefined)).toEqual([]);
    expect(bomScanValues({})).toEqual([]);
  });

  test("the candidate list now includes the slash-trimmed token", () => {
    // Phase 1.2: the separator used to stay glued to the token, so the operator's `T-206506` —
    // offered on screen by buildCandidates — matched nothing on the server.
    expect(internalPartNumberCandidates(item.internalPartNumber)).toEqual([
      "INTBUZ/R&D/R1.1/T-206506",
      "INTBUZ/R&D/R1.1",
      "/T-206506",
      "T-206506",
    ]);
    expect(matchScanToBom("T-206506", bomScanValues(item))!.matchedValue).toBe("T-206506");
  });

  // The SAME table the server's internal-part-number-tokenization.test.ts asserts. The two copies of
  // scanMatch.ts must agree, so the two test files are pinned to one contract — including the
  // fragments, which must keep failing however tempting a `contains` would be.
  test.each([
    ["INTBUZ/R&D/R1.1 /T-206506", true],
    ["30PINTBUZ/R&D/R1.1 /T-206506", true],
    ["PINTBUZ/R&D/R1.1 /T-206506", true],
    ["T-206506", true],
    ["30PT-206506", true],
    ["PT-206506", true],
    ["INTBUZ", false],
    ["PINTBUZ", false],
    ["R1.1", false],
    ["30PR1.1", false],
    ["R&D", false],
  ])("client verdict for %s is %s", (scan, expected) => {
    expect(matchScanToBom(scan as string, bomScanValues(item)) !== null).toBe(expected);
  });
});

describe("the configured lists are the only tolerance", () => {
  test("the default prefix list is exactly the two spec values", () => {
    expect([...SCAN_PREFIXES]).toEqual(["30P", "P"]);
  });

  test("an unlisted leading run is never stripped, however plausible it looks", () => {
    // `30`, `3` and `RDPL` are not on the list, so none of them is removed.
    expect(matchScanToBom("30CQ05S8F5600T5E", [MPN])).toBeNull();
    expect(matchScanToBom("3CQ05S8F5600T5E", [MPN])).toBeNull();
    expect(matchScanToBom("RDPLCQ05S8F5600T5E", [MPN])).toBeNull();
  });

  test("stripping never yields an empty remainder", () => {
    // `30P` equals the candidate outright, so it is an exact match, not a stripped empty string.
    expect(matchScanToBom("30P", ["30P"])!.prefixStripped).toBeNull();
    expect(matchScanToBom("P", [""])).toBeNull();
  });
});

describe("matchesBomValue — the per-column primitive", () => {
  test("answers for a single column's value", () => {
    expect(matchesBomValue("30PCQ05S8F5600T5E", MPN)!.prefixStripped).toBe("30P");
    expect(matchesBomValue(MPN, MPN)!.prefixStripped).toBeNull();
    expect(matchesBomValue("30PCQ05S8F5600T5E", "SOMETHING-ELSE")).toBeNull();
    expect(matchesBomValue("", MPN)).toBeNull();
    expect(matchesBomValue("ANYTHING", null)).toBeNull();
  });

  test("an exact match anywhere in a row beats a stripped match earlier in the same row", () => {
    // "C0603K" strips out of "PC0603K", and it is listed FIRST. The exact hit sitting after it
    // still wins — otherwise a genuine MPN beginning with a listed prefix would be shadowed by a
    // sibling value and reported as the wrong field.
    const hit = matchScanToBom("PC0603K", ["C0603K", "PC0603K"]);
    expect(hit!.matchedValue).toBe("PC0603K");
    expect(hit!.prefixStripped).toBeNull();
  });

  test("the two entry points agree on the same pair", () => {
    for (const scanned of ["CQ05S8F5600T5E", "30PCQ05S8F5600T5E", "PCQ05S8F5600T5E", "XX30PCQ05S8F5600T5E"]) {
      const viaRow = matchScanToBom(scanned, [MPN]);
      const viaColumn = matchesBomValue(scanned, MPN);
      expect(viaRow?.label ?? null).toBe(viaColumn?.label ?? null);
    }
  });
});
