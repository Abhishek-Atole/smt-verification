import request from "supertest";
import { randomUUID } from "crypto";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// POST /api/auth/verify-override decides who may approve a manual override.
//
// It used to accept the password of ANY active supervisor OR QA and simply report
// which one approved, so the `role` the caller sent was a label rather than a
// constraint: a QA credential silently satisfied a "supervisor" approval, and the
// role toggle in the override dialog meant nothing. It now scopes the candidate
// set to the requested role.
//
// The two 401 cases below are the fix; the two 200 cases exist so the 401s cannot
// pass vacuously — if the passwords were simply wrong, or the endpoint were
// broken outright, the positive cases would fail too.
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

const SUP_PW = "integration-supervisor-pw";
const QA_PW = "integration-qa-pw";

let app: import("express").Express;
let db: typeof import("@workspace/db")["db"];
let eq: typeof import("drizzle-orm")["eq"];
let inArray: typeof import("drizzle-orm")["inArray"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

describe.runIf(runIntegration)("verify-override role constraint", () => {
  const stamp = Date.now();
  const createdIds: string[] = [];
  let callerCookie = "";

  async function newUser(role: string, name: string, password: string): Promise<string> {
    const id = randomUUID();
    await db.insert(usersTable).values({
      id,
      name,
      role: role as never,
      employee_id: `ov-${role}-${stamp}`,
      password_hash: await bcrypt.hash(password, 10),
      is_active: true,
    });
    createdIds.push(id);
    return id;
  }

  const override = (password: string, role: string) =>
    request(app)
      .post("/api/auth/verify-override")
      .set("Cookie", callerCookie)
      .set("X-Requested-With", "XMLHttpRequest")
      .send({ password, role });

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));
    ({ usersTable } = await import("@workspace/db/schema"));

    app.set("trust proxy", 1);

    await newUser("supervisor", `OV Supervisor ${stamp}`, SUP_PW);
    await newUser("qa", `OV QA ${stamp}`, QA_PW);

    // Any authenticated user may CALL the endpoint — it is the *approver's*
    // password in the body that authorises the override.
    const callerId = await newUser("operator", `OV Caller ${stamp}`, "integration-caller-pw");
    callerCookie = `smt_token=${signAccessToken({
      userId: callerId,
      username: `ov-caller-${stamp}`,
      name: `OV Caller ${stamp}`,
      role: "operator" as never,
      mustChangePassword: false,
      jti: randomUUID(),
    })}`;
  });

  afterAll(async () => {
    if (!db || createdIds.length === 0) return;
    await db.delete(usersTable).where(inArray(usersTable.id, createdIds));
  });

  test("a QA password cannot approve a supervisor override", async () => {
    const res = await override(QA_PW, "supervisor");
    expect(res.status).toBe(401);
  });

  test("a supervisor password cannot approve a QA override", async () => {
    const res = await override(SUP_PW, "qa");
    expect(res.status).toBe(401);
  });

  test("the matching role still approves — so the 401s are not vacuous", async () => {
    const qa = await override(QA_PW, "qa");
    expect(qa.status).toBe(200);

    const sup = await override(SUP_PW, "supervisor");
    expect(sup.status).toBe(200);
  });

  test("an unknown role is rejected outright", async () => {
    const res = await override(SUP_PW, "admin");
    expect(res.status).toBe(400);
  });

  test("a wrong password is rejected for the role it claims", async () => {
    const res = await override("not-the-password", "supervisor");
    expect(res.status).toBe(401);
  });
});
