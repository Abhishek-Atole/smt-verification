// Direct unit test for verifyAuditChain's full-walk semantics. The db module is
// mocked chainable; rows are crafted with real HMACs via the exported
// computeChainHash so fixes and anomalies are exact, not approximate.
import { beforeEach, describe, expect, test, vi } from "vitest";

process.env.AUDIT_HMAC_SECRET = "audit-chain-verify-test-hmac-secret";

const fixtures = vi.hoisted(() => ({ rows: [] as any[] }));

vi.mock("@workspace/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: () => {
        const q: any = { where: () => q, orderBy: () => q, limit: () => q };
        q.then = (res: (v: any) => void, rej: (e: any) => void) =>
          Promise.resolve(fixtures.rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt) }))).then(res, rej);
        return q;
      },
    })),
  },
  pool: { totalCount: 0, idleCount: 0, waitingCount: 0 },
}));

const { verifyAuditChain, computeChainHash } = await import("../lib/auditLogger");

// Exact canonical layout auditLogger.ts canonicalize() uses — key order is
// load-bearing, so this also regresses any reorder.
function canonical(r: {
  entityType: string; entityId: string; action: string;
  oldValue: string | null; newValue: string | null; changedBy: string | null;
  description: string | null; createdAt: Date;
}): string {
  return JSON.stringify({
    entityType: r.entityType, entityId: r.entityId, action: r.action,
    oldValue: r.oldValue, newValue: r.newValue, changedBy: r.changedBy,
    description: r.description, createdAt: r.createdAt.toISOString(),
  });
}

interface RowSpec {
  id: number;
  action: string;
  createdAt: Date;
  // stored hash override (anomaly rows); omit = chain normally from prev
  chainHash?: string | null;
}

function makeRow(id: number, action: string, createdAt: Date, extra?: Partial<{ newValue: string; changedBy: string }>) {
  return {
    id,
    entityType: "security_event",
    entityId: `e${id}`,
    action,
    oldValue: null,
    newValue: extra?.newValue ?? JSON.stringify({ detail: `${action} detail`, ip: "127.0.0.1", timestamp: createdAt.toISOString() }),
    changedBy: extra?.changedBy ?? "11111111-1111-1111-1111-111111111111",
    description: `${action} detail`,
    chainHash: null,
    createdAt,
  };
}

// chains rows in order; each row hashes from the previous row's stored hash
function chainRows(rows: any[]): any[] {
  let prev = "";
  for (const row of rows) {
    if (row.chainHash == null) row.chainHash = computeChainHash(prev, canonical(row));
    prev = row.chainHash;
  }
  return rows;
}

beforeEach(() => { fixtures.rows = []; });

describe("verifyAuditChain (full walk)", () => {
  test("reports chained counts and no anomalies when every row verifies", async () => {
    fixtures.rows = chainRows([
      makeRow(1, "LOGIN_SUCCESS", new Date("2026-08-30T11:00:00.000Z")),
      makeRow(3, "LOGOUT", new Date("2026-08-30T11:05:00.000Z")),
    ]);
    const result = await verifyAuditChain();
    expect(result).toMatchObject({ total: 2, chained: 2, okCount: 2, brokenAt: null, mismatches: [] });
  });

  test("an edited row is flagged but the walk continues; first break lands in brokenAt", async () => {
    fixtures.rows = chainRows([
      makeRow(10, "LOGIN_SUCCESS", new Date("2026-08-30T11:00:00.000Z")),
      makeRow(11, "BOM_UPDATED", new Date("2026-08-30T11:01:00.000Z")),
      makeRow(12, "SCAN_VERIFIED", new Date("2026-08-30T11:02:00.000Z")),
    ]);
    // tamper: rewrite the row's content the way an edit would, keeping the old hash
    fixtures.rows[1] = { ...fixtures.rows[1], newValue: "{\"detail\":\"edited after the fact\"}" };
    const result = await verifyAuditChain();
    expect(result.total).toBe(3);
    expect(result.chained).toBe(3);
    expect(result.okCount).toBe(2);
    expect(result.brokenAt).toMatchObject({ id: 11, createdAt: "2026-08-30T11:01:00.000Z" });
    expect(result.mismatches).toHaveLength(1);
    expect(result.mismatches[0]).toMatchObject({ id: 11, action: "BOM_UPDATED" });
  });

  test("legacy NULL-hash rows are skipped and a stale-head row is attributed independently", async () => {
    const linear = chainRows([
      makeRow(20, "LOGIN_SUCCESS", new Date("2026-10-01T10:00:00.000Z")),
      makeRow(21, "LOGOUT", new Date("2026-10-01T10:01:00.000Z")),
    ]);
    const head20 = linear[0].chainHash as string;
    const staleCreatedAt = new Date("2026-10-01T10:03:00.000Z");
    // The stale-head row hashes against #20's stored hash (like real row 2109),
    // NOT its linear predecessor #21 — a writer with an out-of-date chain head.
    const staleCanonical = JSON.stringify({
      entityType: "security_event", entityId: "e23", action: "LOGIN_SUCCESS",
      oldValue: null, newValue: "{}", changedBy: "y",
      description: "admin_portal", createdAt: staleCreatedAt.toISOString(),
    });
    const staleRow = {
      id: 23,
      entityType: "security_event", entityId: "e23",
      action: "LOGIN_SUCCESS",
      oldValue: null, newValue: "{}", changedBy: "y",
      description: "admin_portal",
      chainHash: computeChainHash(head20, staleCanonical),
      createdAt: staleCreatedAt,
    };
    const tailCreatedAt = new Date("2026-10-01T10:04:00.000Z");
    const tailRow = {
      id: 28,
      entityType: "security_event", entityId: "e28",
      action: "SCAN_VERIFIED",
      oldValue: null, newValue: "{}", changedBy: "11111111-1111-1111-1111-111111111111",
      description: "post-anomaly row",
      chainHash: computeChainHash(staleRow.chainHash as string, JSON.stringify({
        entityType: "security_event", entityId: "e28", action: "SCAN_VERIFIED",
        oldValue: null, newValue: "{}", changedBy: "11111111-1111-1111-1111-111111111111",
        description: "post-anomaly row", createdAt: tailCreatedAt.toISOString(),
      })),
      createdAt: tailCreatedAt,
    };
    fixtures.rows = [
      ...linear,
      { // legacy NULL row (pre-chain writer) — skipped, never flagged
        ...makeRow(22, "handover_added", new Date("2026-10-01T10:02:00.000Z")),
        chainHash: null,
      },
      staleRow,
      tailRow,
    ];

    const result = await verifyAuditChain();
    expect(result.total).toBe(5);
    expect(result.chained).toBe(4); // rows 20, 21, 23, 28 — row 22 skipped
    expect(result.mismatches).toHaveLength(1); // only the stale-head row
    expect(result.mismatches[0]).toMatchObject({ id: 23, action: "LOGIN_SUCCESS" });
    expect(result.brokenAt).toMatchObject({ id: 23, createdAt: staleCreatedAt.toISOString() });
    expect(result.okCount).toBe(3);
  });
});
