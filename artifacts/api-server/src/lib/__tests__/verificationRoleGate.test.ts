import { describe, expect, test } from "vitest";
import { verificationRoleWouldWarn } from "../verificationRoleGate";

describe("verification soft role gate", () => {
  test.each(["operator", "qa", "supervisor", "admin"])(
    "%s scans without a warning",
    (role) => {
      expect(verificationRoleWouldWarn(role)).toBe(false);
    }
  );

  test("storekeeper is outside the floor set and warns", () => {
    // The route still allows it in this release; the warning is the signal that
    // a future hard 403 would affect this role.
    expect(verificationRoleWouldWarn("storekeeper")).toBe(true);
  });
});
