// The Session History batch download: a hand-rolled STORE-only ZIP writer and
// the sequential fetch that feeds it. The zip format is the risky part — if the
// central directory is off by a byte the operator gets a file nothing can open
// — so the checks below parse the archive back and, when the `unzip` binary is
// available, ask a real unzipper to validate it too.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@/lib/reportFolder", () => ({ saveReportFile: vi.fn(async () => "download") }));

import { saveReportFile } from "@/lib/reportFolder";
import { buildZipStore, downloadSessionReports, MAX_BUNDLE_SESSIONS } from "../sessionReportBundle";

const saveMock = vi.mocked(saveReportFile);

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

interface Entry {
  name: string;
  crc: number;
  size: number;
  localOffset: number;
}

/** Walk the archive the way a reader does: EOCD → central directory → locals. */
function readZipCentralDirectory(bytes: Uint8Array): Entry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  expect(view.getUint32(eocd, true), "end-of-central-directory signature").toBe(0x06054b50);

  const count = view.getUint16(eocd + 10, true);
  expect(view.getUint16(eocd + 8, true), "entries on this disk").toBe(count);
  expect(view.getUint32(eocd + 16, true) + view.getUint32(eocd + 12, true)).toBe(eocd);

  const entries: Entry[] = [];
  let at = view.getUint32(eocd + 16, true);
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(at, true), `central header ${i}`).toBe(0x02014b50);
    const nameLen = view.getUint16(at + 28, true);
    entries.push({
      crc: view.getUint32(at + 16, true),
      size: view.getUint32(at + 24, true),
      name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLen)),
      localOffset: view.getUint32(at + 42, true),
    });
    at += 46 + nameLen;
  }
  return entries;
}

function localName(bytes: Uint8Array, offset: number): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(offset, true), "local file header signature").toBe(0x04034b50);
  expect(view.getUint16(offset + 8, true), "stored, not deflated").toBe(0);
  const nameLen = view.getUint16(offset + 26, true);
  return new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLen));
}

describe("buildZipStore", () => {
  test("writes an archive a standard reader can walk", async () => {
    const files = [
      { name: "SMT_Report_SMT_20260924_000106.pdf", data: new TextEncoder().encode("%PDF-1.4 first") },
      { name: "SMT_Report_SMT_20260924_000107.pdf", data: new TextEncoder().encode("%PDF-1.4 second") },
    ];
    const bytes = await bytesOf(buildZipStore(files, new Date("2026-09-24T10:00:00")));
    const entries = readZipCentralDirectory(bytes);

    expect(entries.map((e) => e.name)).toEqual(files.map((f) => f.name));
    entries.forEach((entry, i) => {
      expect(localName(bytes, entry.localOffset)).toBe(entry.name);
      expect(entry.size).toBe(files[i].data.length);
      const dataAt = entry.localOffset + 30 + new TextEncoder().encode(entry.name).length;
      expect(Array.from(bytes.subarray(dataAt, dataAt + entry.size))).toEqual(Array.from(files[i].data));
    });
  });

  test("computes CRC-32 for the stored bytes", async () => {
    // The standard check value: CRC-32 of "123456789" is 0xCBF43926.
    const bytes = await bytesOf(buildZipStore([{ name: "a.txt", data: new TextEncoder().encode("123456789") }]));
    expect(readZipCentralDirectory(bytes)[0].crc).toBe(0xcbf43926);
  });

  test("an empty selection still produces a valid, empty archive", async () => {
    expect(readZipCentralDirectory(await bytesOf(buildZipStore([])))).toEqual([]);
  });

  test("a real unzip accepts the archive and every member", async () => {
    const dir = mkdtempSync(join(tmpdir(), "smt-zip-"));
    try {
      const path = join(dir, "bundle.zip");
      writeFileSync(path, Buffer.from(await bytesOf(buildZipStore([
        { name: "one.pdf", data: new TextEncoder().encode("%PDF-1.4 one") },
        { name: "two.pdf", data: new TextEncoder().encode("%PDF-1.4 two") },
      ]))));
      // Throws on a corrupt archive or a CRC mismatch; skips where unzip is absent.
      execFileSync("unzip", ["-t", path], { stdio: "pipe" });
      expect(execFileSync("unzip", ["-Z1", path], { encoding: "utf8" }).trim().split("\n")).toEqual(["one.pdf", "two.pdf"]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("downloadSessionReports", () => {
  const pdf = new TextEncoder().encode("%PDF-1.4");

  beforeEach(() => {
    saveMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(handler: (url: string) => { status: number; body?: Uint8Array }) {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const { status, body } = handler(url);
      return {
        ok: status >= 200 && status < 300,
        status,
        arrayBuffer: async () => (body ?? pdf).buffer,
      };
    }));
  }

  test("one session downloads as a plain PDF, not a zip", async () => {
    stubFetch(() => ({ status: 200 }));
    const result = await downloadSessionReports([{ id: 7, code: "SMT_20260924_000007" }]);

    expect(result).toEqual({ saved: 1, failures: [] });
    expect(saveMock).toHaveBeenCalledTimes(1);
    const [blob, filename] = saveMock.mock.calls[0];
    expect(filename).toBe("SMT_Report_SMT_20260924_000007.pdf");
    expect(blob.type).toBe("application/pdf");
  });

  test("several sessions arrive as one zip, and one failure doesn't sink the rest", async () => {
    stubFetch((url) => (url.includes("/55/") ? { status: 500 } : { status: 200 }));
    const progress: string[] = [];
    const result = await downloadSessionReports(
      [{ id: 53, code: "C53" }, { id: 55, code: "C55" }, { id: 57, code: "C57" }],
      (done, total) => progress.push(`${done}/${total}`),
    );

    expect(result.saved).toBe(2);
    expect(result.failures).toEqual([{ code: "C55", reason: "server returned 500" }]);
    expect(progress).toEqual(["1/3", "2/3", "3/3"]);

    const [blob, filename] = saveMock.mock.calls[0];
    expect(filename).toMatch(/^SMT_Reports_\d{4}-\d{2}-\d{2}\.zip$/);
    expect(readZipCentralDirectory(await bytesOf(blob)).map((e) => e.name)).toEqual([
      "SMT_Report_C53.pdf",
      "SMT_Report_C57.pdf",
    ]);
  });

  test("a role that may not export is reported per session rather than throwing", async () => {
    stubFetch(() => ({ status: 403 }));
    const result = await downloadSessionReports([{ id: 1, code: "A" }, { id: 2, code: "B" }]);

    expect(result).toEqual({ saved: 0, failures: [
      { code: "A", reason: "not permitted for your role" },
      { code: "B", reason: "not permitted for your role" },
    ] });
    expect(saveMock).not.toHaveBeenCalled();
  });

  test("the cap stays in step with the server's per-request render cost", () => {
    expect(MAX_BUNDLE_SESSIONS).toBe(50);
  });
});
