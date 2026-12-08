import request from "supertest";
import { randomUUID } from "crypto";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { bomsTable, bomItemsTable } from "@workspace/db/schema";

// GET /bom/:bomId/export must be FULL-FIDELITY: the downloaded file's headers are the
// first alias of each HEADER_ALIASES key, so feeding the export back through
// parseCsvRows → sheetRowsToItems (the exact import path) must reproduce every field.
// The round-trip assertion below is the guard — a renamed/missing column fails it.

process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = "api-server-bom-export-test-secret-value";
process.env.JWT_ADMIN_SECRET = "api-server-bom-export-test-ADMIN-secret-value";
process.env.ALLOWED_ORIGINS = "http://localhost:5173,http://localhost:3000";
process.env.NODE_ENV = "development";
process.env.ADMIN_IP_ALLOWLIST = "";

const USER_ID = "44444444-4444-4444-4444-444444444444";

/** Chain stub: supports await .where() and await .where().orderBy() — both shapes the route uses. */
function rows(result: unknown[]) {
  const chain: any = Promise.resolve(result);
  chain.orderBy = () => Promise.resolve(result);
  return { where: () => chain, orderBy: () => Promise.resolve(result) };
}

const BOM = {
  id: 17,
  name: 'Weird, Name "Q1"',
  revisionNumber: 3,
  status: "active",
};

const ITEM_1 = {
  id: 1,
  bomId: 17,
  srNo: "1",
  feederNumber: "F1",
  internalPartNumber: "RDSCAP100",
  requiredQty: "10",
  referenceLocation: "C1, C2",
  description: 'Cap, "10uF" 10%\nX5R',
  values: "10uF",
  packageDescription: "0402",
  make1: "Samsung",
  mpn1: "CL05B105KO5NNNC",
  make2: null,
  mpn2: null,
  make3: null,
  mpn3: null,
  make4: null,
  mpn4: null,
  make5: null,
  mpn5: null,
  make6: null,
  mpn6: null,
  make7: null,
  mpn7: null,
  make8: null,
  mpn8: null,
  remarks: 'note, "critical"',
  quantity: "10",
  ucalIntPn: null,
  mpn: null,
  package: null,
  reference: null,
  isDeleted: false,
  deletedAt: null,
};

// A row written before the field split: data lives in the legacy columns only.
const ITEM_2 = {
  id: 2,
  bomId: 17,
  srNo: "2",
  feederNumber: "F10",
  internalPartNumber: null,
  ucalIntPn: "RDSRES220",
  requiredQty: null,
  quantity: "25.00",
  referenceLocation: null,
  reference: "R1",
  description: "Resistor 220R",
  values: null,
  packageDescription: null,
  package: "0603",
  make1: null,
  mpn1: null,
  mpn: "LEGACY-MPN-1",
  make2: null,
  mpn2: null,
  make3: null,
  mpn3: null,
  make4: null,
  mpn4: null,
  make5: null,
  mpn5: null,
  make6: null,
  mpn6: null,
  make7: null,
  mpn7: null,
  make8: null,
  mpn8: null,
  remarks: null,
  isDeleted: false,
  deletedAt: null,
};

// What sheetRowsToItems must hand back for the two rows above — blanks, not nulls,
// for every column the sheet has but the row does not fill.
const EXPECTED = [
  {
    feederNumber: "F1",
    srNo: "1",
    internalPartNumber: "RDSCAP100",
    requiredQty: "10",
    referenceLocation: "C1, C2",
    description: 'Cap, "10uF" 10%\nX5R',
    values: "10uF",
    packageDescription: "0402",
    make1: "Samsung",
    mpn1: "CL05B105KO5NNNC",
    make2: "",
    mpn2: "",
    make3: "",
    mpn3: "",
    make4: "",
    mpn4: "",
    make5: "",
    mpn5: "",
    make6: "",
    mpn6: "",
    make7: "",
    mpn7: "",
    make8: "",
    mpn8: "",
    remarks: 'note, "critical"',
  },
  {
    feederNumber: "F10",
    srNo: "2",
    internalPartNumber: "RDSRES220",
    requiredQty: "25",
    referenceLocation: "R1",
    description: "Resistor 220R",
    values: "",
    packageDescription: "0603",
    make1: "",
    mpn1: "LEGACY-MPN-1",
    make2: "",
    mpn2: "",
    make3: "",
    mpn3: "",
    make4: "",
    mpn4: "",
    make5: "",
    mpn5: "",
    make6: "",
    mpn6: "",
    make7: "",
    mpn7: "",
    make8: "",
    mpn8: "",
    remarks: "",
  },
];

const mocks = vi.hoisted(() => ({
  auditLog: vi.fn().mockResolvedValue(undefined),
  verifyAuditChain: vi.fn().mockResolvedValue({ total: 0, brokenAt: null }),
  pushNotification: vi.fn().mockResolvedValue(undefined),
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
}));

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

const app = (await import("../app")).default;
const { signAccessToken } = await import("../lib/authTokens");
const { parseCsvRows, sheetRowsToItems, parseBomWorkbook } = await import("../routes/bom");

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

/** Raw-bytes parser: superagent's default for an unknown mime is the utf8 TEXT parser,
 *  which corrupts the zip. The custom parser is used as-is and its body lands in res.body. */
function binaryParser(res: NodeJS.ReadableStream, cb: (err: Error | null, body?: Buffer) => void) {
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  res.on("error", (err: Error) => cb(err));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
}

beforeEach(() => {
  vi.clearAllMocks();
  // Dispatch by table identity: the BOM lookup gets [BOM], the items query gets the
  // fixture rows, anything else (device guard, caches) gets an empty list.
  mocks.select.mockImplementation(() => ({
    from: (table: unknown) => {
      if (table === bomsTable) return rows([BOM]);
      if (table === bomItemsTable) return rows([ITEM_1, ITEM_2]);
      return rows([]);
    },
  }));
});

describe("GET /bom/:bomId/export", () => {
  test("CSV round-trips through the import parser with every field intact", async () => {
    const res = await request(app)
      .get("/api/bom/17/export?format=csv")
      .set("Cookie", supervisorCookie());

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.headers["content-disposition"]).toContain('filename="BOM_');
    expect(res.headers["content-disposition"]).toContain("_rev3_");
    expect(res.headers["content-disposition"]).toContain('.csv"');

    const parsed = sheetRowsToItems(parseCsvRows(res.text));
    expect(parsed.error).toBeUndefined();
    expect(parsed.items).toEqual(EXPECTED);
    expect(mocks.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ event: "BOM_EXPORTED" }),
    );
  });

  test("XLSX round-trips through the import parser with every field intact", async () => {
    const res = await request(app)
      .get("/api/bom/17/export?format=xlsx")
      .set("Cookie", supervisorCookie())
      // Without a custom parser superagent decodes the unknown mime as utf8 text,
      // which corrupts the zip before parseBomWorkbook sees it.
      .buffer(true)
      // supertest types .parse() as a string parser; this one is deliberately binary.
      .parse(binaryParser as any);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("spreadsheetml");
    expect(res.headers["content-disposition"]).toContain('.xlsx"');

    const buffer = Buffer.isBuffer(res.body)
      ? res.body
      : Buffer.from(res.text ?? "", "binary");
    expect(buffer.subarray(0, 2).toString("ascii")).toBe("PK"); // zip magic

    const parsed = sheetRowsToItems(await parseBomWorkbook(buffer));
    expect(parsed.error).toBeUndefined();
    expect(parsed.items).toEqual(EXPECTED);
  });

  test("rejects an unknown format", async () => {
    const res = await request(app)
      .get("/api/bom/17/export?format=pdf")
      .set("Cookie", supervisorCookie());

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("csv");
  });

  test("404s for a BOM that does not exist", async () => {
    mocks.select.mockImplementation(() => ({ from: () => rows([]) }));

    const res = await request(app)
      .get("/api/bom/17/export?format=csv")
      .set("Cookie", supervisorCookie());

    expect(res.status).toBe(404);
  });

  test("401s without a session", async () => {
    const res = await request(app).get("/api/bom/17/export?format=csv");

    expect(res.status).toBe(401);
    expect(mocks.auditLog).not.toHaveBeenCalled();
  });
});
