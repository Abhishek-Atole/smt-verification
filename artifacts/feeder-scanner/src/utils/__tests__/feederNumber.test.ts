import { describe, expect, test } from "vitest";
import { normalizeFeederNumber, sameFeederNumber } from "../feederNumber";

// Mirrors artifacts/api-server/src/lib/feederNumber.ts — keep in lockstep.
//
// The bug these guard against: a BOM item edited from "ysmf-135" to "ysmf135" stopped matching
// every scan recorded under the old spelling. The scans were still present and still ok, but they
// matched no BOM item, so ~20 completed changeovers reported that feeder as MISSING and read as
// incomplete. Restoring the old spelling fixed them again.
describe("normalizeFeederNumber", () => {
  test("ignores case, hyphens, underscores and spaces — the spellings that broke it", () => {
    const same = ["FL32", "FL-32", "fl-32", "fl 32", "FL_32", " fl-32 "];
    for (const v of same) {
      expect(normalizeFeederNumber(v)).toBe("FL32");
    }
  });

  test("the reported case: ysmf-135 and ysmf135 are the same feeder", () => {
    expect(normalizeFeederNumber("ysmf-135")).toBe(normalizeFeederNumber("YSMF135"));
  });

  test("KEEPS leading zeros — F01 and F1 can be different slots", () => {
    expect(normalizeFeederNumber("F01")).not.toBe(normalizeFeederNumber("F1"));
  });

  test("different feeders stay different", () => {
    expect(sameFeederNumber("FL32", "FL33")).toBe(false);
    expect(sameFeederNumber("YSM-20R", "YSM-21R")).toBe(false);
  });

  test("blank never matches blank", () => {
    // Both sides normalise to "" — treating that as a match would silently pair up empty values.
    expect(sameFeederNumber("", "")).toBe(false);
    expect(sameFeederNumber(null, undefined)).toBe(false);
    expect(sameFeederNumber("---", "  ")).toBe(false);
  });

  test("null and undefined are safe", () => {
    expect(normalizeFeederNumber(null)).toBe("");
    expect(normalizeFeederNumber(undefined)).toBe("");
  });
});
