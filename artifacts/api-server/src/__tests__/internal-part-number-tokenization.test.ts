import { beforeAll, describe, expect, test } from "vitest";

// Phase 1.2 — the internal part number is tokenized in EXACTLY ONE place now, and every path must
// agree. This file is the contract for that.
//
// THE REAL VALUE. `INTBUZ/R&D/R1.1 /T-206506` is what the customer's own sheet holds: a
// slash-separated, space-separated composite. Before unification the codebase tokenized it three
// different ways, so the same scan resolved differently depending on which path ran — and the two
// live scan endpoints accepted different scans for the same BOM.
//
// THE RULE, in one line: candidates are the whole value, each whitespace token, and each token with
// its leading/trailing "/" trimmed. A token is NEVER split further.
//
// That last clause is the whole safety argument. `R1.1`, `R&D` and `INTBUZ` are revision numbers and
// fragments; if they were candidates, a scan of one would verify a reel. And a prefix does not
// rescue them — `30PR1.1` strips the listed `30P`, lands on `R1.1`, and finds nothing.
process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = "api-server-tokenizer-test-secret-value-0123456789";
process.env.JWT_ADMIN_SECRET = "api-server-tokenizer-test-ADMIN-secret-value-0123456789";
process.env.ALLOWED_ORIGINS = "http://localhost:5173";
process.env.NODE_ENV = "development";

let bomScanValues: typeof import("../lib/scanMatch")["bomScanValues"];
let internalPartNumberCandidates: typeof import("../lib/scanMatch")["internalPartNumberCandidates"];
let matchScanToBom: typeof import("../lib/scanMatch")["matchScanToBom"];
let matchesBomValue: typeof import("../lib/scanMatch")["matchesBomValue"];
let normalizeScan: typeof import("../lib/scanMatch")["normalizeScan"];
let verifyMPN: typeof import("../services/verificationService")["verifyMPN"];

beforeAll(async () => {
  ({ bomScanValues, internalPartNumberCandidates, matchScanToBom, matchesBomValue, normalizeScan } =
    await import("../lib/scanMatch"));
  ({ verifyMPN } = await import("../services/verificationService"));
});

const IPN = "INTBUZ/R&D/R1.1 /T-206506";
const item = { internalPartNumber: IPN };

/** The scans and the verdict every path must agree on. */
const TABLE: Array<{ scan: string; expected: "pass" | "fail"; why: string }> = [
  { scan: "INTBUZ/R&D/R1.1 /T-206506", expected: "pass", why: "the value as stored" },
  { scan: "INTBUZ/R&D/R1.1 /T-206506".replace("INTBUZ", "30PINTBUZ"), expected: "pass", why: "30P + whole" },
  { scan: "INTBUZ/R&D/R1.1 /T-206506".replace("INTBUZ", "PINTBUZ"), expected: "pass", why: "P + whole" },
  { scan: "T-206506", expected: "pass", why: "the slash-trimmed token" },
  { scan: "30PT-206506", expected: "pass", why: "30P + trimmed token" },
  { scan: "PT-206506", expected: "pass", why: "P + trimmed token" },
  { scan: "INTBUZ", expected: "fail", why: "a fragment inside a token" },
  { scan: "PINTBUZ", expected: "fail", why: "a prefix on a fragment must not rescue it" },
  { scan: "R1.1", expected: "fail", why: "a revision number" },
  { scan: "30PR1.1", expected: "fail", why: "a prefix on a revision number must not rescue it" },
  { scan: "R&D", expected: "fail", why: "a department code" },
];

/** Every server path, each running its OWN real implementation. */
function paths() {
  return {
    // The live changeover scan submit (services/scan-validation-pipeline).
    "scan-submit": (scan: string) =>
      matchScanToBom(normalizeScan(scan), bomScanValues(item)) !== null,
    // The verification service, which this change converted from bare `===` to the shared matcher.
    verification: (scan: string) =>
      verifyMPN(scan, { internalPartNumber: IPN, feederNumber: "F1" } as never).valid,
    // The report's internal-P/N block, which is exactly this composition.
    report: (scan: string) =>
      internalPartNumberCandidates(item.internalPartNumber).some((candidate) =>
        matchesBomValue(normalizeScan(scan), candidate)
      ),
  };
}

describe("the internal part number has one tokenization, and every path agrees", () => {
  test("the candidate list is the whole value, the tokens, and the edge-trimmed tokens", () => {
    expect(internalPartNumberCandidates(IPN)).toEqual([
      "INTBUZ/R&D/R1.1/T-206506",
      "INTBUZ/R&D/R1.1",
      "/T-206506",
      "T-206506",
    ]);
  });

  test.each(TABLE)("$scan -> $expected ($why)", ({ scan, expected }) => {
    const verdicts = Object.entries(paths()).map(([label, fn]) => ({
      label,
      pass: fn(scan),
    }));

    for (const { label, pass } of verdicts) {
      expect(pass, `${label} on "${scan}" (${expected})`).toBe(expected === "pass");
    }
  });

  test("no path disagrees with any other on any row", () => {
    const disagreements: string[] = [];

    for (const { scan } of TABLE) {
      const verdicts = Object.values(paths()).map((fn) => fn(scan));
      if (new Set(verdicts).size > 1) {
        disagreements.push(`${scan}: ${JSON.stringify(verdicts)}`);
      }
    }

    expect(disagreements).toEqual([]);
  });

  test("nothing passes that should not — the loose-match guards hold", () => {
    // Fragments a --contains or fuzzy matcher WOULD have accepted.
    for (const scan of ["R1.1", "R&D", "INTBUZ", "T-20650", "T-2065061", "206506", "INTBUZ/R&D"]) {
      expect(paths()["scan-submit"](scan), `scan-submit must reject "${scan}"`).toBe(false);
      expect(paths().verification(scan), `verification must reject "${scan}"`).toBe(false);
    }

    // An unlisted vendor prefix is not tolerated, however close it looks.
    for (const scan of ["XX30PT-206506", "QINTBUZ", "30P30PT-206506"]) {
      expect(paths()["scan-submit"](scan), `scan-submit must reject "${scan}"`).toBe(false);
    }
  });

  test("an empty or placeholder internal part number offers nothing to match", () => {
    expect(internalPartNumberCandidates("")).toEqual([]);
    expect(internalPartNumberCandidates(null)).toEqual([]);
    expect(internalPartNumberCandidates(undefined)).toEqual([]);
    expect(internalPartNumberCandidates("   ")).toEqual([]);
  });

  test("a plain single-token internal part number still matches itself", () => {
    // The regression this could plausibly cause: over-trimming a normal value.
    expect(internalPartNumberCandidates("RDSCAP0037")).toEqual(["RDSCAP0037"]);
    expect(
      matchScanToBom(
        normalizeScan("RDSCAP0037"),
        bomScanValues({ internalPartNumber: "RDSCAP0037" })
      )
    ).not.toBeNull();
  });

  test("edge trimming never invents a candidate with an interior slash removed", () => {
    // `INTBUZ/R&D/R1.1` keeps its interior slashes — only the EDGES of a token are trimmed.
    const candidates = internalPartNumberCandidates(IPN);
    expect(candidates).toContain("INTBUZ/R&D/R1.1");
    expect(candidates).not.toContain("INTBUZR&DR1.1");
  });
});
