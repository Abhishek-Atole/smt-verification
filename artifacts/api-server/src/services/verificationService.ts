import { db } from "@workspace/db";
import { bomItemsTable, changeoverSessionsTable, feederScansTable } from "@workspace/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { normalizeFeederNumber, sqlFeederExpr } from "../lib/feederNumber";
import { internalPartNumberCandidates, matchesBomValue } from "../lib/scanMatch";

export type VerifyMatchedField = "internalPartNumber" | "mpn1" | "mpn2" | "mpn3" | "mpn4" | "mpn5" | "mpn6" | "mpn7" | "mpn8";
export type VerifyErrorCode = "FEEDER_NOT_FOUND" | "COMPONENT_MISMATCH" | "ALREADY_SCANNED";

export interface VerifyResult {
  valid: boolean;
  feederNumber: string;
  matchedField: VerifyMatchedField | null;
  matchedMake: string | null;
  isPrimary: boolean;
  hasAlternates: boolean;
  alternateCount: number;
  errorCode: VerifyErrorCode | null;
}

interface BomItemForVerification {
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

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function isNonEmpty(value: string | null | undefined): value is string {
  return Boolean(value && value.trim());
}

function buildBaseResult(feederNumber: string, item: BomItemForVerification): Omit<VerifyResult, "valid" | "errorCode"> {
  return {
    feederNumber,
    matchedField: null,
    matchedMake: null,
    isPrimary: false,
    hasAlternates: isNonEmpty(item.mpn2) || isNonEmpty(item.mpn3) || isNonEmpty(item.mpn4) || isNonEmpty(item.mpn5) || isNonEmpty(item.mpn6) || isNonEmpty(item.mpn7) || isNonEmpty(item.mpn8),
    alternateCount: [item.mpn2, item.mpn3, item.mpn4, item.mpn5, item.mpn6, item.mpn7, item.mpn8].filter(isNonEmpty).length,
  };
}

export function verifyMPN(scanned: string, bomRow: BomItemForVerification): VerifyResult {
  const base = buildBaseResult(bomRow.feederNumber, bomRow);

  // MPN 1 first, then 2..8 — the precedence this function has always used, kept so `matchedField`
  // does not move for historical scans.
  //
  // Each comparison goes through the shared matcher now. This function used to do a bare
  // `normalize(x) === normalize(scanned)`, which is exact-only: it accepted NONE of the vendor-
  // prefixed labels the rest of the app accepts, so the same label verified on the changeover scan
  // path and failed here. Phase 1.2 unified it.
  for (let n = 1; n <= 8; n += 1) {
    const field = `mpn${n}` as VerifyMatchedField;
    const value = bomRow[field];
    if (!isNonEmpty(value) || !matchesBomValue(scanned, value)) continue;

    const make = bomRow[`make${n}` as keyof BomItemForVerification];
    return {
      ...base,
      valid: true,
      matchedField: field,
      matchedMake: isNonEmpty(make) ? make.trim() : null,
      isPrimary: n === 1,
      errorCode: null,
    };
  }

  // Then the internal part number — the whole value, each whitespace token, and each token with its
  // edge slashes trimmed. Unified with every other path (lib/scanMatch), so a slash-separated
  // internal P/N verifies the same way here as it does on screen.
  const internalCandidates = internalPartNumberCandidates(bomRow.internalPartNumber);
  if (internalCandidates.some((candidate) => matchesBomValue(scanned, candidate))) {
    return {
      ...base,
      valid: true,
      matchedField: "internalPartNumber",
      matchedMake: null,
      isPrimary: false,
      errorCode: null,
    };
  }

  return {
    ...base,
    valid: false,
    errorCode: "COMPONENT_MISMATCH",
  };
}

export async function verifyFeederScan(
  feederNumber: string,
  scannedValue: string,
  sessionId: string,
): Promise<VerifyResult> {
  const normalizedFeederNumber = feederNumber.trim();
  const normalizedScannedValue = normalize(scannedValue);

  const [session] = await db
    .select({ bomId: changeoverSessionsTable.bomId })
    .from(changeoverSessionsTable)
    .where(eq(changeoverSessionsTable.id, sessionId));

  if (!session) {
    return {
      valid: false,
      feederNumber: normalizedFeederNumber,
      matchedField: null,
      matchedMake: null,
      isPrimary: false,
      hasAlternates: false,
      alternateCount: 0,
      errorCode: "FEEDER_NOT_FOUND",
    };
  }

  const [item] = await db
    .select({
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
        eq(bomItemsTable.bomId, session.bomId),
        eq(sqlFeederExpr(bomItemsTable.feederNumber), normalizeFeederNumber(normalizedFeederNumber)),
      ),
    );

  if (!item) {
    return {
      valid: false,
      feederNumber: normalizedFeederNumber,
      matchedField: null,
      matchedMake: null,
      isPrimary: false,
      hasAlternates: false,
      alternateCount: 0,
      errorCode: "FEEDER_NOT_FOUND",
    };
  }

  const base = buildBaseResult(normalizedFeederNumber, item);

  const [existingVerifiedScan] = await db
    .select({ id: feederScansTable.id })
    .from(feederScansTable)
    .where(
      and(
        eq(feederScansTable.sessionId, sessionId),
        eq(sqlFeederExpr(feederScansTable.feederNumber), normalizeFeederNumber(normalizedFeederNumber)),
        eq(feederScansTable.status, "verified"),
      ),
    )
    .limit(1);

  if (existingVerifiedScan) {
    return {
      ...base,
      valid: false,
      isPrimary: false,
      errorCode: "ALREADY_SCANNED",
    };
  }

  return verifyMPN(scannedValue, {
    feederNumber: normalizedFeederNumber,
    internalPartNumber: item.internalPartNumber,
    mpn1: item.mpn1,
    mpn2: item.mpn2,
    mpn3: item.mpn3,
    mpn4: item.mpn4,
    mpn5: item.mpn5,
    mpn6: item.mpn6,
    mpn7: item.mpn7,
    mpn8: item.mpn8,
    make1: item.make1,
    make2: item.make2,
    make3: item.make3,
    make4: item.make4,
    make5: item.make5,
    make6: item.make6,
    make7: item.make7,
    make8: item.make8,
  });
}

export async function getSessionProgress(
  sessionId: string,
): Promise<{ verified: number; total: number; percent: number }> {
  const [session] = await db
    .select({ bomId: changeoverSessionsTable.bomId })
    .from(changeoverSessionsTable)
    .where(eq(changeoverSessionsTable.id, sessionId));

  if (!session) {
    return { verified: 0, total: 0, percent: 0 };
  }

  const [totalRow] = await db
    .select({ count: sql<number>`count(distinct ${bomItemsTable.feederNumber})` })
    .from(bomItemsTable)
    .where(
      and(
        eq(bomItemsTable.bomId, session.bomId),
        isNull(bomItemsTable.deletedAt),
      ),
    );

  const [verifiedRow] = await db
    .select({ count: sql<number>`count(distinct ${feederScansTable.feederNumber})` })
    .from(feederScansTable)
    .where(
      and(
        eq(feederScansTable.sessionId, sessionId),
        eq(feederScansTable.status, "verified"),
      ),
    );

  const total = Number(totalRow?.count ?? 0);
  const verified = Number(verifiedRow?.count ?? 0);
  const percent = total > 0 ? Math.round((verified / total) * 100) : 0;

  return { verified, total, percent };
}
