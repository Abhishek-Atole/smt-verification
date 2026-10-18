import { describe, expect, test } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RotatingFileStream, resolveLogDir } from "../logFile";

// The file logger is new infrastructure on a path that must never take the app down: a logger that
// throws on a full disk kills the request it was logging. These pin the three properties that
// matter — it writes, it rotates, and it fails silently.
const tmp = () => mkdtempSync(path.join(tmpdir(), "logfile-"));

const write = (s: RotatingFileStream, text: string) =>
  new Promise<void>((resolve) => s.write(text, () => resolve()));

describe("RotatingFileStream", () => {
  test("writes to app.log in the configured directory", async () => {
    const dir = tmp();
    const s = new RotatingFileStream({ dir, maxBytes: 10_000 });
    await write(s, "hello\n");
    await new Promise<void>((r) => s.end(() => r()));

    expect(readFileSync(path.join(dir, "app.log"), "utf8")).toBe("hello\n");
  });

  test("rotates at the cap and keeps at most `keep` old files", async () => {
    const dir = tmp();
    // 20 bytes per line, cap 100 -> a rotation every ~5 writes; keep 2.
    const s = new RotatingFileStream({ dir, maxBytes: 100, keep: 2 });
    for (let i = 0; i < 24; i += 1) await write(s, `line-${String(i).padStart(3, "0")}xxxxxxxx\n`);
    await new Promise<void>((r) => s.end(() => r()));

    const files = readdirSync(dir).sort();
    // app.log plus at most `keep` rotated files — never unbounded.
    expect(files.filter((f) => f.startsWith("app.log")).length).toBeLessThanOrEqual(3);
    // The newest data is in the live file, not lost during rotation.
    expect(readFileSync(path.join(dir, "app.log"), "utf8")).toContain("line-023");
  });

  test("an unwritable directory disables the sink instead of throwing", async () => {
    // A FILE where the directory should be: mkdirSync fails with ENOTDIR/EACCES.
    const parent = tmp();
    const blocker = path.join(parent, "not-a-dir");
    writeFileSync(blocker, "");

    const s = new RotatingFileStream({ dir: path.join(blocker, "logs") });
    // Must resolve, not reject — and must not throw synchronously either.
    await write(s, "this should be swallowed\n");
    await new Promise<void>((r) => s.end(() => r()));
    expect(existsSync(path.join(blocker, "logs"))).toBe(false);
  });

  test("resolveLogDir prefers LOG_DIR and otherwise targets <cwd>/../../logs", () => {
    expect(resolveLogDir({ LOG_DIR: "/var/log/smt" } as never)).toBe("/var/log/smt");
    // The documented default is the repo root's logs/, which setup.sh creates and the unit grants
    // ReadWritePaths on. Deriving it elsewhere is how the directory came to be empty.
    expect(resolveLogDir({} as never)).toBe(path.resolve(process.cwd(), "..", "..", "logs"));
  });
});
