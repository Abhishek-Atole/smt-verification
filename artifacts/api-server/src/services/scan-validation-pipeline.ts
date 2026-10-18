import { db } from "@workspace/db";
import {
  changeoverSessionsTable,
  bomItemsTable,
  feederScansTable,
} from "@workspace/db/schema";
import { eq, and } from "drizzle-orm";
import { logger } from "../lib/logger";
import { normalizeFeederNumber, sqlFeederExpr } from "../lib/feederNumber";
import {
  bomScanValues,
  matchesBomValue,
  matchScanToBom,
  normalizeScan,
  type ScanMatch,
} from "../lib/scanMatch";

/**
 * Scan validation status enumeration
 * - pass: Primary MPN (mpn1) or internal ID matched
 * - alternate_pass: MPN2 or MPN3 matched
 * - manual_pass: Supervisor override approved
 * - failed: No match found
 * - feeder_not_found: Feeder not in BOM
 * - unvalidated: FREE_SCAN mode (no validation)
 */
export type ScanValidationStatus =
  | "pass"
  | "alternate_pass"
  | "manual_pass"
  | "failed"
  | "feeder_not_found"
  | "unvalidated";

export interface ScanValidationResult {
  status: ScanValidationStatus;
  feederNumber: string;
  scannedValue: string;
  matchedItemId: number | null;
  matchedField: string | null; // 'internalPartNumber' | 'mpn1' | 'mpn2' | 'mpn3'
  matchedMake: string | null;
  alternateUsed: boolean;
  expectedValues: { mpn: string; make: string }[];
  message: string;
  requiresOverride?: boolean; // For MANUAL mode failures
}

interface BomItem {
  id: number;
  feederNumber: string;
  internalPartNumber: string | null;
  mpn1: string | null;
  mpn2: string | null;
  mpn3: string | null;
  mpn4: string | null;
  mpn5: string | null;
  mpn6: string | null;
  mpn7: string | null;
  mpn8: string | null;
  make1: string | null;
  make2: string | null;
  make3: string | null;
  make4: string | null;
  make5: string | null;
  make6: string | null;
  make7: string | null;
  make8: string | null;
}

interface Session {
  id: string;
  bomId: number | null;
  verificationMode: "AUTO" | "MANUAL" | "FREE_SCAN";
  operatorId: string;
}

/**
 * Placeholders that mean "nothing was really scanned". Carried over verbatim from the old
 * `normalizeExact`, which rejected them before comparing. They still have to be rejected here:
 * `normalizeScan` alone would happily match "N/A" against "N/A" and report a matched component.
 */
function isSkippedScan(value: string): boolean {
  return (
    value === "" ||
    value === "N/A" ||
    value === "NA" ||
    value === "NULL" ||
    value === "NONE" ||
    value === "-"
  );
}

/**
 * Records a stripped vendor prefix/suffix on the match message (Feature 3.7). The scan log and the
 * operator's screen both read this string, and `feeder_scans` has no column for it.
 */
function labelNote(hit: ScanMatch): string {
  return hit.prefixStripped || hit.suffixStripped ? ` [label: ${hit.label}]` : "";
}

/**
 * MPN matching order. MPN 1 is the primary — a full `pass`; every later column is an approved
 * alternate. The `matchedField` strings this produces ("mpn1".."mpn8") are load-bearing: the QA
 * screens and the session report read them, so they must not drift.
 */
const MPN_STAGES: ReadonlyArray<{ n: number; status: "pass" | "alternate_pass" }> = [
  { n: 1, status: "pass" },
  { n: 2, status: "alternate_pass" },
  { n: 3, status: "alternate_pass" },
  { n: 4, status: "alternate_pass" },
  { n: 5, status: "alternate_pass" },
  { n: 6, status: "alternate_pass" },
  { n: 7, status: "alternate_pass" },
  { n: 8, status: "alternate_pass" },
];

/**
 * ScanValidationPipeline: 8-stage feeder validation engine.
 *
 * The pipeline validates a scanned component value against BOM specifications using an exact
 * decision tree.
 *
 * Decision Tree:
 * ├─ Stage 1: Fetch & validate session (must be active, not free-scan bypass yet)
 * ├─ Stage 2: Normalize scanned value (trim, uppercase, drop hidden scanner characters)
 * ├─ Stage 3: Find feeder in BOM → feeder_not_found if missing
 * ├─ Stage 4: Match the internal part number — whole value and each token → pass if match
 * ├─ Stages 5-7: Match MPN 1..8 → pass for MPN1, alternate_pass for MPN2..MPN8
 * └─ Stage 8: No match → failed with expected values
 *
 * Every comparison runs through lib/scanMatch, so a label carrying a configured vendor prefix
 * (`30PCQ05S8F5600T5E` for BOM MPN `CQ05S8F5600T5E`) is a full match — and only a LISTED
 * prefix or suffix is ever stripped, never an arbitrary run of characters.
 *
 * Special Cases:
 * - FREE_SCAN mode: Bypass all validation → status='unvalidated'
 * - MANUAL mode failure: Return requiresOverride=true → prompt for supervisor approval
 */
export class ScanValidationPipeline {
  /**
   * Stage 1: Fetch and validate session
   */
  private static async fetchAndValidateSession(
    sessionId: string
  ): Promise<Session | null> {
    const [fetchedSession] = await db
      .select({
        id: changeoverSessionsTable.id,
        bomId: changeoverSessionsTable.bomId,
        verificationMode: changeoverSessionsTable.verificationMode,
        operatorId: changeoverSessionsTable.operatorId,
      })
      .from(changeoverSessionsTable)
      .where(
        and(
          eq(changeoverSessionsTable.id, sessionId),
          eq(changeoverSessionsTable.status, "active")
        )
      );

    if (!fetchedSession) {
      return null;
    }

    return {
      ...fetchedSession,
      verificationMode: fetchedSession.verificationMode as "AUTO" | "MANUAL" | "FREE_SCAN",
    };
  }

  /**
   * Stage 3: Find feeder in BOM
   */
  private static async findBomItem(
    bomId: number,
    feederNumber: string
  ): Promise<BomItem | null> {
    const [item] = await db
      .select({
        id: bomItemsTable.id,
        feederNumber: bomItemsTable.feederNumber,
        internalPartNumber: bomItemsTable.internalPartNumber,
        mpn1: bomItemsTable.mpn1,
        mpn2: bomItemsTable.mpn2,
        mpn3: bomItemsTable.mpn3,
        mpn4: bomItemsTable.mpn4,
        mpn5: bomItemsTable.mpn5,
        mpn6: bomItemsTable.mpn6,
        mpn7: bomItemsTable.mpn7,
        mpn8: bomItemsTable.mpn8,
        make1: bomItemsTable.make1,
        make2: bomItemsTable.make2,
        make3: bomItemsTable.make3,
        make4: bomItemsTable.make4,
        make5: bomItemsTable.make5,
        make6: bomItemsTable.make6,
        make7: bomItemsTable.make7,
        make8: bomItemsTable.make8,
      })
      .from(bomItemsTable)
      .where(
        and(
          eq(bomItemsTable.bomId, bomId),
          eq(sqlFeederExpr(bomItemsTable.feederNumber), normalizeFeederNumber(feederNumber))
        )
      );

    return item || null;
  }

  /**
   * Build expected values list for failed scans
   */
  private static buildExpectedValues(bomItem: BomItem): {
    mpn: string;
    make: string;
  }[] {
    const values: { mpn: string; make: string }[] = [];

    if (bomItem.mpn1 && bomItem.make1) {
      values.push({ mpn: bomItem.mpn1, make: bomItem.make1 });
    }
    if (bomItem.mpn2 && bomItem.make2) {
      values.push({ mpn: bomItem.mpn2, make: bomItem.make2 });
    }
    if (bomItem.mpn3 && bomItem.make3) {
      values.push({ mpn: bomItem.mpn3, make: bomItem.make3 });
    }
    if (bomItem.mpn4 && bomItem.make4) {
      values.push({ mpn: bomItem.mpn4, make: bomItem.make4 });
    }
    if (bomItem.mpn5 && bomItem.make5) {
      values.push({ mpn: bomItem.mpn5, make: bomItem.make5 });
    }
    if (bomItem.mpn6 && bomItem.make6) {
      values.push({ mpn: bomItem.mpn6, make: bomItem.make6 });
    }
    if (bomItem.mpn7 && bomItem.make7) {
      values.push({ mpn: bomItem.mpn7, make: bomItem.make7 });
    }
    if (bomItem.mpn8 && bomItem.make8) {
      values.push({ mpn: bomItem.mpn8, make: bomItem.make8 });
    }

    return values;
  }

  /**
   * Execute the full 7-stage validation pipeline
   *
   * @param sessionId Session identifier (format: SMT_YYYYMMDD_NNNNNN)
   * @param feederNumber Feeder position identifier
   * @param scannedValue Raw scanned component value
   * @param verificationMode Optional override for verification mode
   * @returns Comprehensive validation result with decision tree info
   */
  static async validate(
    sessionId: string,
    feederNumber: string,
    scannedValue: string,
    verificationMode?: "AUTO" | "MANUAL" | "FREE_SCAN"
  ): Promise<ScanValidationResult> {
    try {
      // Stage 1: Fetch and validate session
      const session = await this.fetchAndValidateSession(sessionId);

      if (!session) {
        return {
          status: "failed",
          feederNumber,
          scannedValue,
          matchedItemId: null,
          matchedField: null,
          matchedMake: null,
          alternateUsed: false,
          expectedValues: [],
          message: `Session ${sessionId} not found or not active`,
        };
      }

      // Check for FREE_SCAN mode: bypass all validation
      const mode = verificationMode || session.verificationMode;
      if (mode === "FREE_SCAN") {
        return {
          status: "unvalidated",
          feederNumber,
          scannedValue,
          matchedItemId: null,
          matchedField: null,
          matchedMake: null,
          alternateUsed: false,
          expectedValues: [],
          message: `Component scanned in FREE_SCAN mode (no validation): ${scannedValue}`,
        };
      }

      // Stage 2: Normalize scanned value
      const normalizedScanned = normalizeScan(scannedValue);
      if (!normalizedScanned || isSkippedScan(normalizedScanned)) {
        return {
          status: "failed",
          feederNumber,
          scannedValue,
          matchedItemId: null,
          matchedField: null,
          matchedMake: null,
          alternateUsed: false,
          expectedValues: [],
          message: `Invalid scanned value: "${scannedValue}" (empty or skipped)`,
        };
      }

      // If BOM is null, treat as FREE_SCAN mode
      if (session.bomId === null) {
        return {
          status: "unvalidated",
          feederNumber,
          scannedValue,
          matchedItemId: null,
          matchedField: null,
          matchedMake: null,
          alternateUsed: false,
          expectedValues: [],
          message: `No BOM assigned to session; operating in scan-only mode`,
        };
      }

      // Stage 3: Find feeder in BOM
      const bomItem = await this.findBomItem(session.bomId, feederNumber);

      if (!bomItem) {
        return {
          status: "feeder_not_found",
          feederNumber,
          scannedValue,
          matchedItemId: null,
          matchedField: null,
          matchedMake: null,
          alternateUsed: false,
          expectedValues: [],
          message: `Feeder ${feederNumber} not found in BOM`,
        };
      }

      // Stage 4: the internal part number — the whole value and each of its tokens. The tokens are
      // normalized one at a time (see bomScanValues) so a multi-token value still matches.
      const internalHit = matchScanToBom(
        normalizedScanned,
        bomScanValues({ internalPartNumber: bomItem.internalPartNumber })
      );
      if (internalHit) {
        return {
          status: "pass",
          feederNumber,
          scannedValue,
          matchedItemId: bomItem.id,
          matchedField: "internalPartNumber",
          matchedMake: null,
          alternateUsed: false,
          expectedValues: this.buildExpectedValues(bomItem),
          message: `✓ Component matched internal part number${labelNote(internalHit)}`,
        };
      }

      // Stages 5-7: MPN 1..8. Exact, or after stripping one configured vendor prefix/suffix.
      for (const { n, status } of MPN_STAGES) {
        const mpn = bomItem[`mpn${n}` as keyof BomItem] as string | null;
        const hit = matchesBomValue(normalizedScanned, mpn);
        if (!hit) continue;

        const make = bomItem[`make${n}` as keyof BomItem] as string | null;
        return {
          status,
          feederNumber,
          scannedValue,
          matchedItemId: bomItem.id,
          matchedField: `mpn${n}`,
          matchedMake: make || null,
          alternateUsed: status === "alternate_pass",
          expectedValues: this.buildExpectedValues(bomItem),
          message:
            status === "pass"
              ? `✓ Component matched primary MPN (${mpn})${labelNote(hit)}`
              : `✓ Component matched alternate MPN-${n} (${mpn})${labelNote(hit)}`,
        };
      }

      // Stage 8: No match → failed
      // In MANUAL mode, set requiresOverride = true to prompt supervisor approval
      return {
        status: "failed",
        feederNumber,
        scannedValue,
        matchedItemId: bomItem.id,
        matchedField: null,
        matchedMake: null,
        alternateUsed: false,
        expectedValues: this.buildExpectedValues(bomItem),
        message: `✗ Component mismatch. Expected: ${
          bomItem.mpn1 || "N/A"
        }; Scanned: ${scannedValue}`,
        requiresOverride: mode === "MANUAL",
      };
    } catch (err) {
      logger.error(err, "ScanValidationPipeline error");
      return {
        status: "failed",
        feederNumber,
        scannedValue,
        matchedItemId: null,
        matchedField: null,
        matchedMake: null,
        alternateUsed: false,
        expectedValues: [],
        message: `Validation engine error: ${
          err instanceof Error ? err.message : "unknown error"
        }`,
      };
    }
  }
}

export default ScanValidationPipeline;
