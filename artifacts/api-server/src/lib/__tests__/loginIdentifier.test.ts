import { describe, expect, test } from "vitest";
import { pickUniqueLoginCandidate } from "../loginIdentifier";

const row = (id: string, username: string) => ({ id, username });

describe("pickUniqueLoginCandidate", () => {
  test("an exact spelling wins over a case variant", () => {
    const rows = [row("a", "suraj_gurav"), row("b", "Suraj_Gurav")];
    expect(pickUniqueLoginCandidate(rows, "Suraj_Gurav").candidate?.id).toBe("b");
    expect(pickUniqueLoginCandidate(rows, "suraj_gurav").candidate?.id).toBe("a");
  });

  test("a single case-insensitive match is accepted", () => {
    expect(pickUniqueLoginCandidate([row("a", "Mixed_Case")], "MIXED_CASE").candidate?.id).toBe("a");
  });

  test("two variants with no exact match are ambiguous", () => {
    const result = pickUniqueLoginCandidate([row("a", "suraj_gurav"), row("b", "Suraj_Gurav")], "SURAJ_GURAV");
    expect(result.candidate).toBeNull();
    expect(result.ambiguous).toBe(true);
  });

  test("two identical exact spellings are ambiguous", () => {
    const result = pickUniqueLoginCandidate([row("a", "emp001"), row("b", "emp001")], "emp001");
    expect(result.candidate).toBeNull();
    expect(result.ambiguous).toBe(true);
  });

  test("no match is unknown, not ambiguous", () => {
    expect(pickUniqueLoginCandidate([], "nobody")).toEqual({ candidate: null, ambiguous: false });
  });
});
