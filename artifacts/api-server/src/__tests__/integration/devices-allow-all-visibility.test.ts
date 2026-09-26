import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// F4 — an allow-everything device entry must be visible in the admin UI.
//
// `0.0.0.0/0` is a legitimate admin choice but it silently switches the device
// allow-list off for the whole network, and in the UI it rendered exactly like a
// normal subnet. AccessControl now shows an amber "⚠ ALLOW ALL" badge for any
// entry whose text ends in `/0`, gated on the server NOT having already flagged
// it invalid (`allowedIpValid !== false`) — an invalid entry gets the red
// "Invalid IP entry" badge instead, and the two must not overlap.
//
// This test pins the server half of that contract against a real database: the
// /0 row must come back VALID, or the client's badge branch is unreachable and
// the badge would never fire on a live install. The client half (the badge
// actually rendering) is pinned separately by
// feeder-scanner/src/admin/pages/__tests__/AccessControl.test.tsx.
//
// The distinction matters because the two failure modes look identical from the
// UI: if the server called /0 invalid, the row would still be coloured, just
// with the wrong badge — and nobody would notice the allow-all signal was gone.
//
// Gated on DATABASE_URL_TEST like the other integration files.
const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET ?? "integration-admin-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "integration-audit-hmac-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";
// Otherwise the admin device guard rejects the test runner's own address.
process.env.ADMIN_IP_ALLOWLIST = "";

const ALLOW_ALL_NAME = `F4 allow-all ${Date.now()}`;
const SUBNET_NAME = `F4 subnet ${Date.now()}`;

let app: import("express").Express;
let db: typeof import("@workspace/db")["db"];
let inArray: typeof import("drizzle-orm")["inArray"];
let devicesTable: typeof import("@workspace/db/schema")["devicesTable"];

describe.runIf(runIntegration)("an allow-everything device entry is visible via the admin API", () => {
  const createdIds: string[] = [];
  let adminCookie = "";

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ inArray } = await import("drizzle-orm"));
    ({ devicesTable } = await import("@workspace/db/schema"));
    const { signAdminToken } = await import("../../middleware/adminAuth");

    app.set("trust proxy", 1);
    adminCookie = `smt_admin_token=${signAdminToken({
      adminId: randomUUID(),
      username: `f4-admin-${Date.now()}`,
      mustChange: false,
    })}`;

    const inserted = await db
      .insert(devicesTable)
      .values([
        { deviceType: "end_device", deviceName: ALLOW_ALL_NAME, allowedIp: "0.0.0.0/0", status: "active" },
        { deviceType: "end_device", deviceName: SUBNET_NAME, allowedIp: "192.168.10.0/24", status: "active" },
      ])
      .returning({ id: devicesTable.id });
    createdIds.push(...inserted.map((r) => r.id));
  });

  afterAll(async () => {
    if (!db || createdIds.length === 0) return;
    await db.delete(devicesTable).where(inArray(devicesTable.id, createdIds));
  });

  const listDevices = () =>
    request(app)
      .get("/api/admin/devices")
      .set("Cookie", adminCookie)
      .set("X-Requested-With", "XMLHttpRequest");

  test("the /0 row is returned VALID, so the client's ALLOW ALL badge is reachable", async () => {
    const res = await listDevices();
    expect(res.status).toBe(200);

    const allowAll = res.body.devices.find((d: { deviceName: string }) => d.deviceName === ALLOW_ALL_NAME);
    expect(allowAll).toBeDefined();
    expect(allowAll.allowedIp).toBe("0.0.0.0/0");
    // false would mean the UI renders "Invalid IP entry" instead, and the
    // allow-all signal is lost even though the range is in force.
    expect(allowAll.allowedIpValid).toBe(true);
  });

  test("an ordinary subnet is also valid — so the badge is about /0, not about CIDR", async () => {
    const res = await listDevices();
    const subnet = res.body.devices.find((d: { deviceName: string }) => d.deviceName === SUBNET_NAME);
    expect(subnet).toBeDefined();
    expect(subnet.allowedIpValid).toBe(true);
  });
});
