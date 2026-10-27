import { readFile, rm } from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";

// exportToCsv never touches the DB, but the module imports it at load time.
vi.mock("@workspace/db", () => ({ db: {} }));
vi.mock("@workspace/db/schema", () => ({ reportExportsTable: {} }));

const { ExportService } = await import("../export-service");

describe("exportToCsv", () => {
  test("writes a UTF-8 BOM so Excel decodes non-ASCII values", async () => {
    const file = await ExportService.exportToCsv(
      [{ Feeder: "FL-1", "MPN/Part": "Cómponent" }],
      { reportType: "csv-bom-test", format: "csv" },
      "test",
    );
    try {
      const bytes = await readFile(file);
      expect(bytes.subarray(0, 3).toString("hex")).toBe("efbbbf");
      expect(bytes.toString("utf8").slice(1)).toContain("Cómponent");
    } finally {
      await rm(file, { force: true });
    }
  });
});
