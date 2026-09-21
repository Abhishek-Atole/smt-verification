import { describe, expect, test } from "vitest";
import { bomMatchesLine } from "../bomLineFilter";

// These decide which BOMs step 3 of New Changeover can offer. Getting it wrong either hides
// every BOM on an un-migrated line (nothing can start) or offers another line's BOM.
const LINE_03 = 8;
const LINE_01 = 3;

describe("bomMatchesLine — step 3 BOM list scoping", () => {
  test("keeps a BOM assigned to the chosen line", () => {
    expect(bomMatchesLine({ lineId: LINE_03 }, LINE_03)).toBe(true);
  });

  test("hides a BOM assigned to a different line", () => {
    expect(bomMatchesLine({ lineId: LINE_01 }, LINE_03)).toBe(false);
  });

  test("keeps untagged BOMs, so an un-migrated line stays runnable", () => {
    expect(bomMatchesLine({ lineId: null }, LINE_03)).toBe(true);
    expect(bomMatchesLine({ lineId: undefined }, LINE_03)).toBe(true);
    // The generated Bom type does not carry lineId at all, so the field is often absent.
    expect(bomMatchesLine({}, LINE_03)).toBe(true);
  });

  test("keeps nothing when no line is chosen yet beyond the untagged ones", () => {
    // The picker is gated on a line being picked, but the predicate stays defined at null.
    expect(bomMatchesLine({ lineId: LINE_03 }, null)).toBe(false);
    expect(bomMatchesLine({ lineId: null }, null)).toBe(true);
  });
});
