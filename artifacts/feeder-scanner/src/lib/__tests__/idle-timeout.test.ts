import { describe, expect, test } from "vitest";
import { idleElapsed } from "../idle-timeout";

describe("idleElapsed", () => {
  test("expires exactly at the configured window, not before", () => {
    expect(idleElapsed(0, 29_999, 30)).toBe(false);
    expect(idleElapsed(0, 30_000, 30)).toBe(true);
    expect(idleElapsed(0, 45_000, 30)).toBe(true);
  });

  test("activity resets the window", () => {
    expect(idleElapsed(20_000, 45_000, 30)).toBe(false); // 25 s since last input
  });

  test("an unset timeout never expires", () => {
    expect(idleElapsed(0, Number.MAX_SAFE_INTEGER, null)).toBe(false);
    expect(idleElapsed(0, Number.MAX_SAFE_INTEGER, undefined)).toBe(false);
    expect(idleElapsed(0, Number.MAX_SAFE_INTEGER, 0)).toBe(false);
  });
});
