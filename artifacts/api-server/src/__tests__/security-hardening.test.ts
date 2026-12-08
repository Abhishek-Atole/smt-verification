import request from "supertest";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";

// These tests exercise the SHIPPED auth routes through the real request
// pipeline (CSRF header guard, rate limiters, attachActor) with a mocked DB.
// They assert the security properties the code actually provides, not a
// hypothetical contract.
process.env.DATABASE_URL =
  process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
// getJwtSecret() requires ≥32 chars.
process.env.JWT_SECRET = "api-server-security-test-secret-0123456789";
process.env.ALLOWED_ORIGINS = "http://localhost:5173,http://localhost:3000";
process.env.NODE_ENV = "development";

const XHR = "XMLHttpRequest";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  selectWhere: vi.fn(),
  execute: vi.fn(),
  auditLog: vi.fn().mockResolvedValue(undefined),
  parseCsvBuffer: vi.fn(),
  parseExcelBuffer: vi.fn(),
  buildProgramInsertValues: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: {
    query: { usersTable: { findFirst: mocks.findFirst } },
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn().mockResolvedValue([{ id: randomUUID() }]),
      })),
    })),
    update: vi.fn(),
    // select() → from() → where() resolves to whatever the test configures on
    // mocks.selectWhere (verify-override now reads the active approver set via
    // db.select instead of db.query.usersTable.findFirst).
    select: vi.fn(() => ({
      from: vi.fn(() => ({ where: mocks.selectWhere })),
    })),
    delete: vi.fn(),
    execute: mocks.execute,
    $transaction: vi.fn(),
  },
}));

vi.mock("../lib/auditLogger", () => ({ auditDomainEvent: vi.fn().mockResolvedValue(null), auditLog: mocks.auditLog }));

// These tests exercise the auth routes, not the device guard. The guard runs
// first on every /api request, and some tests use a non-loopback X-Forwarded-For
// (so they don't get the loopback bypass), which would send the guard to the
// device table. Stub the store into bootstrap allow-all mode so the guard lets
// the request through to the route under test. (Without this, the shared db
// mock's `select` has no `.from`, the lookup throws, and the guard now correctly
// fails closed with 503 — masking what these tests actually assert.)
vi.mock("../lib/deviceStore", () => ({
  getDevices: vi.fn().mockResolvedValue([]),
  getActiveDevices: vi.fn().mockResolvedValue([]),
  getSecuritySettings: vi.fn().mockResolvedValue({
    id: true,
    maintenanceMode: false,
    failedAttemptThreshold: 5,
    sessionTimeoutEndDeviceSec: 1800,
    sessionTimeoutStoreDeviceSec: 1800,
    sessionTimeoutAdminDeviceSec: 900,
    updatedBy: null,
    updatedAt: new Date(),
  }),
}));

vi.mock("../lib/importProcessor", () => ({
  parseCsvBuffer: mocks.parseCsvBuffer,
  parseExcelBuffer: mocks.parseExcelBuffer,
  buildProgramInsertValues: mocks.buildProgramInsertValues,
}));

const app = (await import("../app")).default;
const { logger } = await import("../lib/logger");

app.set("trust proxy", 1);

const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => logger as never);
const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => logger as never);
const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => logger as never);

function stringifyCalls(calls: unknown[][]): string {
  return calls
    .map((call) =>
      call
        .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
        .join(" "),
    )
    .join("\n");
}

function makeAuthCookie(
  role: "operator" | "qa" | "supervisor" | "admin" = "operator",
) {
  const userId = randomUUID();
  const token = jwt.sign(
    { userId, username: `${role}-user`, name: `${role}-user`, role, jti: randomUUID() },
    process.env.JWT_SECRET as string,
    { expiresIn: "8h" },
  );
  return { token, cookie: `smt_token=${token}`, userId };
}

beforeEach(() => {
  mocks.findFirst.mockReset();
  mocks.selectWhere.mockReset();
  mocks.selectWhere.mockResolvedValue([]);
  mocks.execute.mockReset();
  mocks.auditLog.mockClear();
  mocks.parseCsvBuffer.mockReset();
  mocks.parseExcelBuffer.mockReset();
  mocks.buildProgramInsertValues.mockReset();
  infoSpy.mockClear();
  warnSpy.mockClear();
  errorSpy.mockClear();
});

describe("login handler hardening", () => {
  test("successful login never leaks the password hash into logs", async () => {
    const passwordHash = await bcrypt.hash("operator123", 4);

    // login() runs two db.execute() calls: column introspection, then the
    // user row lookup (raw SQL with AS display_name / AS username / AS password_hash).
    mocks.execute
      .mockResolvedValueOnce({
        rows: [
          { column_name: "id" },
          { column_name: "username" },
          { column_name: "name" },
          { column_name: "role" },
          { column_name: "password_hash" },
          { column_name: "is_active" },
          { column_name: "must_change_password" },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: randomUUID(),
            username: "operator1",
            display_name: "Operator One",
            role: "operator",
            password_hash: passwordHash,
            is_active: true,
            must_change_password: false,
          },
        ],
      });

    const response = await request(app)
      .post("/api/auth/login")
      .set("Origin", "http://localhost:5173")
      .set("X-Requested-With", XHR)
      .send({ username: "operator1", password: "operator123", role: "operator" });

    expect(response.status).toBe(200);

    const logText = stringifyCalls([
      ...infoSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
    ] as unknown[][]);
    expect(logText).not.toContain(passwordHash);
    expect(logText).not.toContain("password_hash");
    expect(logText).not.toContain("passwordHash");
  });

  test("server-host logins inherit the admin-settable end-device idle window", async () => {
    const passwordHash = await bcrypt.hash("operator123", 4);
    // The column introspection is memoized at module level and the first test in
    // this file already ran it — login only drives the user-row execute now.
    mocks.execute.mockResolvedValueOnce({
      rows: [
        {
          id: randomUUID(),
          username: "operator1",
          display_name: "Operator One",
          role: "operator",
          password_hash: passwordHash,
          is_active: true,
          must_change_password: false,
        },
      ],
    });

    // Bootstrap allow-all → deviceType stays undefined, i.e. the host itself.
    // Login reads security_settings twice (lockout threshold + session-TTL
    // resolution), so swap the mocked row for the duration of the request.
    // 777 distinguishes the settings-driven window from the global fallback (1800).
    const deviceStore = await import("../lib/deviceStore");
    const row777 = {
      id: true,
      maintenanceMode: false,
      failedAttemptThreshold: 5,
      sessionTimeoutEndDeviceSec: 777,
      sessionTimeoutStoreDeviceSec: 1800,
      sessionTimeoutAdminDeviceSec: 900,
      updatedBy: null,
      updatedAt: new Date(),
    };
    vi.mocked(deviceStore.getSecuritySettings).mockResolvedValue(row777);
    try {
      const response = await request(app)
        .post("/api/auth/login")
        .set("Origin", "http://localhost:5173")
        .set("X-Requested-With", XHR)
        .send({ username: "operator1", password: "operator123", role: "operator" });

      expect(response.status).toBe(200);
      expect(response.body.idleTimeoutSec).toBe(777);
    } finally {
      vi.mocked(deviceStore.getSecuritySettings).mockResolvedValue({
        id: true,
        maintenanceMode: false,
        failedAttemptThreshold: 5,
        sessionTimeoutEndDeviceSec: 1800,
        sessionTimeoutStoreDeviceSec: 1800,
        sessionTimeoutAdminDeviceSec: 900,
        updatedBy: null,
        updatedAt: new Date(),
      });
    }
  });

  test("rejects a state-changing login without the X-Requested-With header (CSRF guard)", async () => {
    const response = await request(app)
      .post("/api/auth/login")
      .set("Origin", "http://localhost:5173")
      .send({ username: "operator1", password: "operator123", role: "operator" });

    expect(response.status).toBe(403);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
describe("verify-override approval (step-up password check)", () => {
  test("approves when the password matches ANY active approver, regardless of the role toggled in the panel", async () => {
    const { cookie } = makeAuthCookie("operator");

    // Two active approvers; the approving person is the QA, but the operator
    // left the override panel on "supervisor". The old findFirst-by-role would
    // compare the QA password against the supervisor hash and reject it.
    mocks.selectWhere.mockResolvedValue([
      { id: randomUUID(), name: "Supervisor One", role: "supervisor", passwordHash: await bcrypt.hash("sup-ok", 4) },
      { id: randomUUID(), name: "QA One", role: "qa", passwordHash: await bcrypt.hash("qa-approve", 4) },
    ]);

    const response = await request(app)
      .post("/api/auth/verify-override")
      .set("Cookie", cookie)
      .set("X-Requested-With", XHR)
      .set("X-Forwarded-For", "203.0.113.20")
      .send({ password: "qa-approve", role: "supervisor" });

    expect(response.status).toBe(200);
    expect(response.body.valid).toBe(true);
    expect(response.body.approverName).toBe("QA One");
    expect(response.body.approverRole).toBe("qa");
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "SCAN_VERIFIED", operatorId: expect.any(String) }),
    );
  });

  test("rejects when no active approver holds the supplied password", async () => {
    const { cookie } = makeAuthCookie("operator");
    mocks.selectWhere.mockResolvedValue([]);

    const response = await request(app)
      .post("/api/auth/verify-override")
      .set("Cookie", cookie)
      .set("X-Requested-With", XHR)
      .set("X-Forwarded-For", "203.0.113.21")
      .send({ password: "qa-approve", role: "qa" });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Invalid credentials" });
  });

  test("rejects a wrong password for the approver", async () => {
    const { cookie } = makeAuthCookie("operator");
    mocks.selectWhere.mockResolvedValue([
      { id: randomUUID(), name: "Supervisor One", role: "supervisor", passwordHash: await bcrypt.hash("correct-password", 4) },
    ]);

    const response = await request(app)
      .post("/api/auth/verify-override")
      .set("Cookie", cookie)
      .set("X-Requested-With", XHR)
      .set("X-Forwarded-For", "203.0.113.22")
      .send({ password: "wrong-password", role: "supervisor" });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Invalid credentials" });
  });

  test("rejects an invalid approver role with 400 before hitting the DB", async () => {
    const { cookie } = makeAuthCookie("operator");

    const response = await request(app)
      .post("/api/auth/verify-override")
      .set("Cookie", cookie)
      .set("X-Requested-With", XHR)
      .set("X-Forwarded-For", "203.0.113.23")
      .send({ password: "whatever", role: "operator" });

    expect(response.status).toBe(400);
    expect(mocks.selectWhere).not.toHaveBeenCalled();
  });

  test("429s after repeated override attempts from one IP (dedicated override bucket)", async () => {
    const { cookie } = makeAuthCookie("operator");
    mocks.selectWhere.mockResolvedValue([]);

    let sawLimit = false;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const response = await request(app)
        .post("/api/auth/verify-override")
        .set("Cookie", cookie)
        .set("X-Requested-With", XHR)
        .set("X-Forwarded-For", "203.0.113.99")
        .send({ password: "wrong-password", role: "qa" });
      if (response.status === 429) {
        sawLimit = true;
        break;
      }
    }
    expect(sawLimit).toBe(true);
  });

  test("rejects verify-override without the X-Requested-With header (CSRF guard)", async () => {
    const { cookie } = makeAuthCookie("operator");

    const response = await request(app)
      .post("/api/auth/verify-override")
      .set("Cookie", cookie)
      .set("X-Forwarded-For", "203.0.113.24")
      .send({ password: "qa-approve", role: "qa" });

    expect(response.status).toBe(403);
  });
});
