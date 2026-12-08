import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// Module 15 — server-side archive. Invariants:
//   • No root configured → disabled, nothing written.
//   • PDF + CSV + <file>.sha256 land in <root>/YYYY/MM/DD/<type>/ with the
//     report's own name, and the sidecar carries the file's real hash.
//   • The same name is never overwritten: a second distinct file gets _v2.
//   • Identical content re-submitted is a no-op (idempotent by content hash).
//   • Mirror writes to the second root; an unreachable mirror leaves the
//     primary copy in place and reports "incomplete" (fail policy allow).

const mocks = vi.hoisted(() => ({
  selectResult: [] as unknown[],
  insertedValues: undefined as unknown,
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(mocks.selectResult) }) }),
    }),
    insert: () => ({
      values: (values: unknown) => {
        mocks.insertedValues = values;
        return {
          onConflictDoUpdate: () => ({
            returning: () => Promise.resolve([{ id: "rec-1" }]),
          }),
        };
      },
    }),
  },
}));

vi.mock("@workspace/db/schema", () => ({
  reportArchiveRecordTable: {
    id: {}, reportType: {}, relatedEntityId: {}, filePath: {},
    primaryStatus: {}, mirrorStatus: {}, nextAttemptAt: {}, contentSha256: {},
  },
}));

vi.mock("../../lib/logger", () => ({
  logger: { warn: mocks.warn, error: mocks.error, info: mocks.info, debug: vi.fn() },
}));

vi.mock("../../lib/notify", () => ({ pushNotification: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/auditLogger", () => ({ auditLog: vi.fn().mockResolvedValue(undefined), auditDomainEvent: vi.fn().mockResolvedValue(null) }));

vi.mock("../../lib/reportOutputStore", () => ({
  getReportOutputSettings: async () => ({
    id: true,
    archiveEnabled: true,
    archiveRoot: process.env.REPORT_ARCHIVE_ROOT ?? null,
    mirrorEnabled: Boolean(process.env.REPORT_ARCHIVE_MIRROR),
    networkRoot: process.env.REPORT_ARCHIVE_MIRROR ?? null,
    failPolicy: process.env.REPORT_ARCHIVE_POLICY ?? "allow",
    updatedBy: null,
    updatedAt: new Date(0),
  }),
}));

const { archiveReport, archiveExistingFile, blockReasonForArchive, readArchivedReport, sweepArchiveRetries } = await import("../report-archive-service");

const SUBMITTED = new Date(2026, 9, 5, 11, 30);
const BASE = "SMT_Report_SMT_20260923_000106";

let dir = "";
let mirror = "";

function input(over: Partial<Parameters<typeof archiveReport>[0]> = {}) {
  return {
    reportType: "session-report",
    entityId: "106",
    baseName: BASE,
    submittedAt: SUBMITTED,
    files: [
      { name: `${BASE}.pdf`, data: Buffer.from("%PDF-1.4 report") },
      { name: `${BASE}.csv`, data: Buffer.from("feeder,status\r\nFL-33,PASS\r\n") },
    ],
    ...over,
  };
}

async function listTree(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (at: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(path.relative(root, full));
    }
  };
  await walk(root);
  return out.sort();
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.selectResult = [];
  mocks.insertedValues = undefined;
  dir = await mkdtemp(path.join(os.tmpdir(), "rpt-arch-"));
  mirror = await mkdtemp(path.join(os.tmpdir(), "rpt-arch-nas-"));
  process.env.REPORT_ARCHIVE_ROOT = dir;
  process.env.REPORT_ARCHIVE_MIRROR = "";
  process.env.REPORT_ARCHIVE_POLICY = "allow";
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(mirror, { recursive: true, force: true });
  delete process.env.REPORT_ARCHIVE_ROOT;
  delete process.env.REPORT_ARCHIVE_MIRROR;
  delete process.env.REPORT_ARCHIVE_POLICY;
});

describe("archiveReport", () => {
  test("disabled when no root is configured — nothing is written", async () => {
    delete process.env.REPORT_ARCHIVE_ROOT;
    const result = await archiveReport(input());
    expect(result.status).toBe("disabled");
    expect(await readdir(dir)).toEqual([]);
    expect(mocks.insertedValues).toBeUndefined();
  });

  test("writes pdf + csv + sha256 into YYYY/MM/DD/session-report", async () => {
    const result = await archiveReport(input());

    expect(result.status).toBe("ok");
    expect(await listTree(dir)).toEqual([
      path.join("2026", "10", "05", "session-report", `${BASE}.csv`),
      path.join("2026", "10", "05", "session-report", `${BASE}.csv.sha256`),
      path.join("2026", "10", "05", "session-report", `${BASE}.pdf`),
      path.join("2026", "10", "05", "session-report", `${BASE}.pdf.sha256`),
    ]);

    const pdf = await readFile(path.join(dir, "2026", "10", "05", "session-report", `${BASE}.pdf`));
    expect(pdf.toString()).toBe("%PDF-1.4 report");

    const sidecar = await readFile(path.join(dir, "2026", "10", "05", "session-report", `${BASE}.pdf.sha256`), "utf8");
    // "<hash>  <filename>"
    expect(sidecar).toMatch(/^[0-9a-f]{64} {2}SMT_Report_SMT_20260923_000106\.pdf\n$/);

    const values = mocks.insertedValues as Record<string, unknown>;
    expect(values.reportType).toBe("session-report");
    expect(values.primaryStatus).toBe("ok");
    expect(values.mirrorStatus).toBe("skipped");
    expect(values.checksum).toBe(sidecar.split(" ")[0]);
  });

  test("never overwrites a name — a different report with the same name gets _v2", async () => {
    const first = path.join(dir, "2026", "10", "05", "session-report");
    await archiveReport(input());
    // A re-render whose bytes changed (e.g. corrected data) must not clobber v1.
    const result = await archiveReport(input({ files: [
      { name: `${BASE}.pdf`, data: Buffer.from("%PDF-1.4 corrected") },
      { name: `${BASE}.csv`, data: Buffer.from("feeder,status\r\nFL-34,PASS\r\n") },
    ] }));

    expect(result.status).toBe("ok");
    const tree = await listTree(dir);
    expect(tree).toContain(path.join("2026", "10", "05", "session-report", `${BASE}_v2.pdf`));
    expect(tree).toContain(path.join("2026", "10", "05", "session-report", `${BASE}_v2.csv`));
    expect(await readFile(path.join(first, `${BASE}.pdf`), "utf8")).toBe("%PDF-1.4 report");
    expect(await readFile(path.join(first, `${BASE}_v2.pdf`), "utf8")).toBe("%PDF-1.4 corrected");
  });

  test("identical content is idempotent — no second copy", async () => {
    await archiveReport(input());
    const before = await listTree(dir);

    // Existing row, same content hash, primary ok → skip entirely.
    const pdf = Buffer.from("%PDF-1.4 report");
    mocks.selectResult = [{
      id: "rec-1",
      contentSha256: (await import("node:crypto")).createHash("sha256").update(pdf).digest("hex"),
      primaryStatus: "ok",
      mirrorStatus: "skipped",
      filePath: path.join(dir, "2026", "10", "05", "session-report", `${BASE}.pdf`),
      mirrorPath: null,
    }];

    const again = await archiveReport(input());
    expect(again.status).toBe("ok");
    expect(await listTree(dir)).toEqual(before);
  });

  test("mirror root receives the same tree", async () => {
    process.env.REPORT_ARCHIVE_MIRROR = mirror;
    const result = await archiveReport(input());

    expect(result.status).toBe("ok");
    expect(await listTree(mirror)).toEqual(await listTree(dir));
    expect((mocks.insertedValues as Record<string, unknown>).mirrorStatus).toBe("ok");
  });

  test("an unreachable mirror keeps the primary copy and reports incomplete", async () => {
    // Parent is a regular file: mkdir fails ENOTDIR, exactly like an unmounted share.
    const blocked = path.join(mirror, "not-a-directory");
    await writeFile(blocked, "x");
    process.env.REPORT_ARCHIVE_MIRROR = path.join(blocked, "reports");
    const result = await archiveReport(input());

    expect(result.status).toBe("incomplete");
    expect(result.primaryPath).toContain(path.join("2026", "10", "05", "session-report"));
    const values = mocks.insertedValues as Record<string, unknown>;
    expect(values.primaryStatus).toBe("ok");
    expect(values.mirrorStatus).toBe("failed");
    expect(values.nextAttemptAt).toBeInstanceOf(Date);
    expect(values.lastError).toBeTruthy();
  });

  test("fail policy block raises instead of returning incomplete", async () => {
    const blocked = path.join(mirror, "not-a-directory");
    await writeFile(blocked, "x");
    process.env.REPORT_ARCHIVE_POLICY = "block";
    process.env.REPORT_ARCHIVE_MIRROR = path.join(blocked, "reports");
    await expect(archiveReport(input())).rejects.toThrow(/archive failed/i);
  });

  test("rejects traversal in the file name", async () => {
    const result = await archiveReport(input({ files: [{ name: "../../etc/passwd", data: Buffer.from("x") }] }));
    expect(result.status).toBe("ok");
    const tree = await listTree(dir);
    expect(tree.every((entry) => !entry.includes(".."))).toBe(true);
  });

  test("a mirror retry copies the primary instead of filing a new version", async () => {
    const blocked = path.join(mirror, "not-a-directory");
    await writeFile(blocked, "x");
    process.env.REPORT_ARCHIVE_MIRROR = path.join(blocked, "reports");
    await archiveReport(input());

    const primaryTree = await listTree(dir);
    const pdfPath = path.join(dir, "2026", "10", "05", "session-report", `${BASE}.pdf`);
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(await readFile(pdfPath)).digest("hex");

    // The share comes back; the sweeper sees the failed mirror row.
    process.env.REPORT_ARCHIVE_MIRROR = mirror;
    mocks.selectResult = [{
      id: "rec-1",
      reportType: "session-report",
      relatedEntityId: "106",
      filePath: pdfPath,
      fileName: `${BASE}.pdf`,
      contentSha256: hash,
      primaryStatus: "ok",
      mirrorStatus: "failed",
      mirrorPath: null,
      attempts: 1,
      nextAttemptAt: new Date(Date.now() - 60_000),
      generatedAt: SUBMITTED,
    }];

    expect(await sweepArchiveRetries()).toBe(1);
    // No primary rewrite: the same four files, no _v2.
    expect(await listTree(dir)).toEqual(primaryTree);
    expect(await listTree(mirror)).toContain(
      path.join("2026", "10", "05", "session-report", `${BASE}.pdf`),
    );
  });
});

describe("readArchivedReport", () => {
  test("returns the archived bytes and name", async () => {
    await archiveReport(input());
    mocks.selectResult = [{
      filePath: path.join(dir, "2026", "10", "05", "session-report", `${BASE}.pdf`),
      primaryStatus: "ok",
    }];
    const pdf = await readArchivedReport("session-report", "106", "pdf");
    expect(pdf?.fileName).toBe(`${BASE}.pdf`);
    expect(pdf?.data.toString()).toBe("%PDF-1.4 report");

    const csv = await readArchivedReport("session-report", "106", "csv");
    expect(csv?.data.toString()).toContain("FL-33,PASS");
  });

  test("null when the primary copy is missing on disk", async () => {
    mocks.selectResult = [{ filePath: path.join(dir, "gone.pdf"), primaryStatus: "ok" }];
    expect(await readArchivedReport("session-report", "106", "pdf")).toBeNull();
  });
});

describe("archiveExistingFile (aggregate exports)", () => {
  test("files an export under the same date tree", async () => {
    const src = path.join(dir, "src-report.xlsx");
    await writeFile(src, "fake xlsx bytes");
    const dest = await archiveExistingFile("bom", "77", src, "xlsx");
    expect(dest).not.toBeNull();
    const st = await stat(dest!);
    expect(st.size).toBeGreaterThan(0);
    expect(dest!).toContain(`${path.sep}bom${path.sep}`);
    expect(path.basename(dest!)).toBe("src-report.xlsx");
  });
});

describe("blockReasonForArchive (fail policy 'block')", () => {
  test("allows the submit when the policy is allow or the root is writable", async () => {
    expect(await blockReasonForArchive()).toBeNull();
    process.env.REPORT_ARCHIVE_POLICY = "block";
    expect(await blockReasonForArchive()).toBeNull();
  });

  test("explains which destination is not writable", async () => {
    const blocker = path.join(dir, "not-a-dir");
    await writeFile(blocker, "x");
    process.env.REPORT_ARCHIVE_ROOT = path.join(blocker, "child");
    process.env.REPORT_ARCHIVE_POLICY = "block";

    const reason = await blockReasonForArchive();
    expect(reason).toContain("not writable");
    expect(reason).toContain("child");
  });

  test("names the network mirror when only the mirror is down", async () => {
    const blocker = path.join(mirror, "not-a-dir");
    await writeFile(blocker, "x");
    process.env.REPORT_ARCHIVE_MIRROR = path.join(blocker, "child");
    process.env.REPORT_ARCHIVE_POLICY = "block";

    const reason = await blockReasonForArchive();
    expect(reason).toContain("Network archive");
    expect(reason).toContain("not writable");
  });
});
