import request from "supertest";
import { randomUUID } from "crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";

// GET /admin/security-settings must self-heal a missing single row: fresh installs
// get the table from `drizzle push` but the seed INSERT (lib/db/drizzle/0018) is run
// by no setup/update script, and the admin UI hides Save until a row exists — so the
// "No settings row found" state was a dead end on the server.

process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = "api-server-security-settings-test-secret";
process.env.JWT_ADMIN_SECRET = "api-server-security-settings-test-ADMIN-secret";
process.env.ALLOWED_ORIGINS = "http://localhost:5173";
process.env.NODE_ENV = "development";
process.env.ADMIN_IP_ALLOWLIST = "";

const mocks = vi.hoisted(() => ({
  auditLog: vi.fn().mockResolvedValue(undefined),
  verifyAuditChain: vi.fn().mockResolvedValue({ total: 0, brokenAt: null }),
  select: vi.fn(),
  insert: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: { select: mocks.select, insert: mocks.insert, update: vi.fn(), delete: vi.fn() },
  pool: { totalCount: 0, idleCount: 0, waitingCount: 0 },
}));

vi.mock("../lib/auditLogger", () => ({
  auditLog: mocks.auditLog,
  auditDomainEvent: vi.fn().mockResolvedValue(null),
  verifyAuditChain: mocks.verifyAuditChain,
}));

const app = (await import("../app")).default;
const { signAdminToken } = await import("../middleware/adminAuth");

function adminCookie(): string {
  const token = signAdminToken({ adminId: randomUUID(), username: "admin1", mustChange: false });
  return `smt_admin_token=${token}`;
}

const SEEDED_ROW = {
  id: true,
  maintenanceMode: false,
  failedAttemptThreshold: 5,
  sessionTimeoutEndDeviceSec: 1800,
  sessionTimeoutStoreDeviceSec: 1800,
  sessionTimeoutAdminDeviceSec: 900,
  updatedBy: null,
  updatedAt: new Date(),
};

function stubSelects(rows: unknown[][]) {
  for (const row of rows) {
    mocks.select.mockImplementationOnce(() => ({
      from: () => ({ where: () => Promise.resolve(row) }),
    }));
  }
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GET /admin/security-settings row self-heal", () => {
  test("returns the existing row without inserting", async () => {
    stubSelects([[SEEDED_ROW]]);

    const res = await request(app)
      .get("/api/admin/security-settings")
      .set("Cookie", adminCookie())
      .set("X-Requested-With", "XMLHttpRequest");

    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ failedAttemptThreshold: 5 });
    expect(mocks.insert).not.toHaveBeenCalled();
    expect(mocks.select).toHaveBeenCalledTimes(1);
  });

  test("seeds the single row when the table is empty and returns it", async () => {
    stubSelects([[], [SEEDED_ROW]]);
    mocks.insert.mockReturnValueOnce({
      values: (v: unknown) => ({ onConflictDoNothing: () => { expect(v).toEqual({ id: true }); return Promise.resolve([]); } }),
    });

    const res = await request(app)
      .get("/api/admin/security-settings")
      .set("Cookie", adminCookie())
      .set("X-Requested-With", "XMLHttpRequest");

    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ id: true, failedAttemptThreshold: 5 });
    expect(mocks.insert).toHaveBeenCalledTimes(1);
    expect(mocks.select).toHaveBeenCalledTimes(2);
  });
});
