import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// Daily audit archive. What is worth pinning:
//   • the file is BOM-prefixed so Excel reads it as UTF-8;
//   • a description that starts with "=" cannot become a formula;
//   • commas/quotes/newlines survive a round trip;
//   • the day decides the path and is sliced in the DB's clock domain;
//   • an existing file is never rewritten, and an empty day writes nothing.
const mocks = vi.hoisted(() => ({
  selectRows: [] as Array<Record<string, unknown>>,
  queries: [] as string[],
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: {
    execute: (query: unknown) => {
      mocks.queries.push(JSON.stringify(query));
      return Promise.resolve({ rows: mocks.selectRows });
    },
  },
}));
vi.mock("../../lib/logger", () => ({
  logger: { warn: mocks.warn, error: mocks.error, info: mocks.info, debug: vi.fn() },
}));
vi.mock("../../lib/reportOutputStore", () => ({
  getEffectiveArchiveRoot: () => Promise.resolve(process.env.REPORT_ARCHIVE_ROOT?.trim() || null),
}));

const { auditCsv, archiveAuditLogsForDay } = await import("../audit-archive-service");

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  created_at: "2026-10-17 09:15:00",
  entity_type: "session",
  entity_id: "42",
  action: "update",
  changed_by: "qa1",
  actor_role: "qa",
  description: 'Panel "A", left, done',
  old_value: null,
  new_value: '{"x":1}',
  chain_hash: "a".repeat(64),
  ...overrides,
});

let dir = "";

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.selectRows = [];
  mocks.queries = [];
  dir = await mkdtemp(path.join(os.tmpdir(), "audit-arch-"));
  process.env.REPORT_ARCHIVE_ROOT = dir;
});

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  delete process.env.REPORT_ARCHIVE_ROOT;
});

describe("auditCsv", () => {
  test("starts with a BOM and a header row", () => {
    const csv = auditCsv([]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.slice(1).split("\r\n")[0]).toBe(
      "id,created_at,entity_type,entity_id,action,changed_by,actor_role,description,old_value,new_value,chain_hash"
    );
  });

  test("quotes commas and doubles embedded quotes", () => {
    const csv = auditCsv([row() as never]);
    expect(csv).toContain('"Panel ""A"", left, done"');
  });

  test("a value starting with '=' is defused, not executed by Excel", () => {
    const csv = auditCsv([row({ description: "=HYPERLINK(\"http://x\")" }) as never]);
    expect(csv).toContain("'=");
    expect(csv).not.toMatch(/(^|,)=HYPERLINK/);
  });
});

describe("archiveAuditLogsForDay", () => {
  test("writes report-archive/YYYY/MM/audit/audit-YYYY-MM-DD.csv", async () => {
    mocks.selectRows = [row()];
    expect(await archiveAuditLogsForDay("2026-10-17")).toBe(true);

    const file = path.join(dir, "2026", "10", "audit", "audit-2026-10-17.csv");
    const content = await readFile(file, "utf8");
    expect(content.charCodeAt(0)).toBe(0xfeff);
    expect(content).toContain("2026-10-17 09:15:00");
    expect((await stat(file)).size).toBeGreaterThan(0);
  });

  test("an existing day is not rewritten", async () => {
    mocks.selectRows = [row()];
    expect(await archiveAuditLogsForDay("2026-10-17")).toBe(true);
    mocks.selectRows = [row({ id: 2 })];
    expect(await archiveAuditLogsForDay("2026-10-17")).toBe(false);

    const content = await readFile(path.join(dir, "2026", "10", "audit", "audit-2026-10-17.csv"), "utf8");
    expect(content).not.toContain(",2,");
  });

  test("a day with no rows writes no file at all", async () => {
    mocks.selectRows = [];
    expect(await archiveAuditLogsForDay("2026-10-17")).toBe(false);
    await expect(stat(path.join(dir, "2026", "10", "audit"))).rejects.toThrow();
  });
});
