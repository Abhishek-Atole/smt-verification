import request from "supertest";
import { randomUUID } from "crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";

// Env before importing the app (mirrors bom-writes.test.ts). JWT_SECRET
// must be ≥32 chars and differ from JWT_ADMIN_SECRET.
process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = "api-server-bom-duplicate-test-secret-value";
process.env.JWT_ADMIN_SECRET = "api-server-bom-duplicate-ADMIN-secret-value";
process.env.ALLOWED_ORIGINS = "http://localhost:5173,http://localhost:3000";
process.env.NODE_ENV = "development";
process.env.ADMIN_IP_ALLOWLIST = "";

// POST /boms/:id/duplicate must create a completely SEPARATE BOM — its own
// lineage root (parent_bom_id null, is_latest true, fresh revision tracking,
// active status) — with the source's active items copied verbatim. Not a
// revision: the /boms/:id/revisions route flips isLatest inside the lineage,
// this one must not touch the source at all.

const USER_ID = "44444444-4444-4444-4444-444444444444";

const mocks = vi.hoisted(() => {
  return {
    auditLog: vi.fn().mockResolvedValue(undefined),
    verifyAuditChain: vi.fn().mockResolvedValue({ total: 0, brokenAt: null }),
    pushNotification: vi.fn().mockResolvedValue(undefined),
    compare: vi.fn().mockResolvedValue(true),
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  };
});

vi.mock("@workspace/db", () => ({
  db: { select: mocks.select, insert: mocks.insert, update: mocks.update },
  pool: { totalCount: 0, idleCount: 0, waitingCount: 0 },
}));

vi.mock("../lib/auditLogger", () => ({
  auditLog: mocks.auditLog,
  auditDomainEvent: vi.fn().mockResolvedValue(null),
  verifyAuditChain: mocks.verifyAuditChain,
}));

vi.mock("../lib/notify", () => ({
  pushNotification: mocks.pushNotification,
}));

vi.mock("bcryptjs", () => ({
  default: { compare: mocks.compare },
}));

import { bomsTable, bomItemsTable, approversTable, masterListsTable, lineMachinesTable } from "@workspace/db/schema";

const app = (await import("../app")).default;
const { signAccessToken } = await import("../lib/authTokens");

app.set("trust proxy", 1);

// A valid supervisor access-token cookie (mustChangePassword:false so attachActor
// doesn't 423). The duplicate route needs no step-up proof.
function supervisorCookie(): string {
  const token = signAccessToken({
    userId: USER_ID,
    username: "engineer1",
    name: "Engineer One",
    role: "supervisor",
    mustChangePassword: false,
    jti: randomUUID(),
  });
  return `smt_token=${token}`;
}

const csrf = "XMLHttpRequest";

const SOURCE = {
  id: 5,
  name: "D104",
  description: "Desc",
  version: "v1",
  product: "Prod",
  customer: "Cust",
  cavityCount: 2,
  lineId: 3,
  machineId: 7,
  createdAt: new Date("2026-10-01T00:00:00.000Z"),
  updatedAt: null,
  revisionNumber: 3,
  createdBy: null,
  deletedAt: null,
  deletedBy: null,
  revisionLabel: "Rev B",
  parentBomId: 4,
  revisionNotes: "n",
  isLatest: true,
  status: "locked",
};

const COPY = {
  id: 9,
  name: "Custom Name",
  description: "Desc",
  version: "v1",
  product: "Prod",
  customer: "Cust",
  cavityCount: 2,
  lineId: 3,
  machineId: 7,
  createdAt: new Date("2026-10-02T00:00:00.000Z"),
  parentBomId: null,
  isLatest: true,
  revisionLabel: null,
  revisionNumber: 1,
  status: "active",
};

const ITEM = {
  id: 101,
  bomId: 5,
  feederNumber: "F1",
  quantity: "2.00",
  isDeleted: false,
  deletedAt: null,
  deletedBy: null,
};

let bomValues: any = null;
let itemValues: any = null;

// Rows the mocked db.select().from(table) returns, keyed by table object. The
// route's BOM lookup appends .limit(1), everything else just awaits the result —
// a single promise works for both (limit() rerturns the same thenable).
let tableRows: Map<unknown, unknown[]> = new Map();

function installDb() {
  mocks.select.mockImplementation(() => ({
    from: (table: any) => {
      const p = Promise.resolve(tableRows.get(table) ?? []);
      (p as any).limit = () => p;
      return { where: () => p };
    },
  }));
  // First insert (object payload) = the standalone BOM copy with .returning();
  // second insert (array payload) = the copied items, no .returning().
  mocks.insert.mockImplementation(() => ({
    values: (vals: any) => {
      if (Array.isArray(vals)) {
        itemValues = vals;
        return Promise.resolve();
      }
      return {
        returning: () => {
          bomValues = vals;
          return Promise.resolve([COPY]);
        },
      };
    },
  }));
}

beforeEach(() => {
  mocks.auditLog.mockClear();
  mocks.pushNotification.mockClear();
  mocks.compare.mockReset().mockResolvedValue(true);
  mocks.select.mockClear();
  mocks.insert.mockClear();
  mocks.update.mockClear();
  bomValues = null;
  itemValues = null;

  tableRows = new Map([
    [bomsTable, [SOURCE]],
    [bomItemsTable, [ITEM]],
    [approversTable, [{ id: 3, name: "LN1" }]],
    [masterListsTable, [{ id: 7, value: "MCH1" }]],
    [lineMachinesTable, [{ lineId: 3 }]],
  ]);
  installDb();
});

describe("POST /boms/:id/duplicate (standalone copy, not a revision)", () => {
  test("creates a separate BOM: own root, active, fresh revision tracking, items copied", async () => {
    const res = await request(app)
      .post("/api/boms/5/duplicate")
      .set("Cookie", supervisorCookie())
      .set("X-Requested-With", csrf)
      .send({ name: "  Custom Name  ", description: "" });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(expect.objectContaining({ id: 9, name: "Custom Name" }));

    // The copy is its own lineage root and editable — this is the whole point:
    // parent null, own isLatest, no inherited revision label/number, active even
    // though the source was locked; header fields copied from the source.
    expect(bomValues).toMatchObject({
      name: "Custom Name",
      description: "Desc", // empty body description falls back to the source's
      parentBomId: null,
      isLatest: true,
      revisionLabel: null,
      revisionNotes: null,
      revisionNumber: 1,
      status: "active",
      cavityCount: 2,
      lineId: 3,
      machineId: 7,
    });

    // Items copied verbatim into the new BOM id, original ids not reused.
    expect(itemValues).toEqual([expect.objectContaining({ bomId: 9, feederNumber: "F1" })]);
    expect(itemValues[0].id).toBeUndefined();

    // The source BOM row itself is never touched.
    expect(mocks.update).not.toHaveBeenCalled();

    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "BOM_DUPLICATED",
        detail: expect.stringContaining("standalone BOM #9"),
      }),
    );
  });

  test("header overrides replace copied values; tags kept when line/machine not sent", async () => {
    const res = await request(app)
      .post("/api/boms/5/duplicate")
      .set("Cookie", supervisorCookie())
      .set("X-Requested-With", csrf)
      .send({ version: "v9", product: "PP", customer: "CC", cavityCount: 4, description: "d2" });

    expect(res.status).toBe(201);
    expect(bomValues).toMatchObject({
      version: "v9",
      product: "PP",
      customer: "CC",
      cavityCount: 4,
      description: "d2",
      lineId: 3, // no line/machine in the body → source tags carry over
      machineId: 7,
      parentBomId: null,
      status: "active",
    });
  });

  test("cavityCount < 1 → 400, nothing written", async () => {
    const res = await request(app)
      .post("/api/boms/5/duplicate")
      .set("Cookie", supervisorCookie())
      .set("X-Requested-With", csrf)
      .send({ cavityCount: 0 });

    expect(res.status).toBe(400);
    expect(bomValues).toBeNull();
    expect(itemValues).toBeNull();
  });

  test("sent line/machine pairing is validated against the line's roster", async () => {
    const res = await request(app)
      .post("/api/boms/5/duplicate")
      .set("Cookie", supervisorCookie())
      .set("X-Requested-With", csrf)
      .send({ lineId: "3", machineId: "7" });

    expect(res.status).toBe(201);
    expect(bomValues).toMatchObject({ lineId: 3, machineId: 7, parentBomId: null });

    // A machine registered on another line is refused (same rule as POST /bom).
    tableRows.set(lineMachinesTable, [{ lineId: 99 }]);
    const res2 = await request(app)
      .post("/api/boms/5/duplicate")
      .set("Cookie", supervisorCookie())
      .set("X-Requested-With", csrf)
      .send({ lineId: "3", machineId: "7" });

    expect(res2.status).toBe(409);
    expect(res2.body.error).toMatch(/not configured/);
    expect(bomValues).toMatchObject({ lineId: 3, machineId: 7 }); // first call's values
  });

  test("unknown BOM → 404, nothing written", async () => {
    tableRows.set(bomsTable, []);
    const res = await request(app)
      .post("/api/boms/404/duplicate")
      .set("Cookie", supervisorCookie())
      .set("X-Requested-With", csrf)
      .send({});

    expect(res.status).toBe(404);
    expect(bomValues).toBeNull();
    expect(itemValues).toBeNull();
  });

  test("invalid id → 400", async () => {
    const res = await request(app)
      .post("/api/boms/abc/duplicate")
      .set("Cookie", supervisorCookie())
      .set("X-Requested-With", csrf)
      .send({});

    expect(res.status).toBe(400);
  });
});
