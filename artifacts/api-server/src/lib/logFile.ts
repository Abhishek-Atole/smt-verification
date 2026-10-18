import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync, type WriteStream } from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";

/**
 * A size-rotated log file, without a logging framework.
 *
 * pino writes to a destination but does not rotate, and the alternative is another dependency in a
 * product shipped offline to factory PCs. This is a Writable: it appends to `app.log` and, when a
 * write would push the file past the cap, renames it to `app.log.1` (shifting `.1`→`.2`, …) and
 * starts a fresh one. Retention keeps `keep` files, so growth is bounded at roughly
 * `cap × (keep + 1)`.
 *
 * DESIGNED TO BE UNABLE TO TAKE THE APP DOWN. A logger that throws is worse than no logger: the
 * first disk-full or permission error would kill the request that was being logged. Every filesystem
 * error here is caught, reported ONCE to stderr, and the sink becomes a no-op — logging degrades,
 * the application does not.
 */
export interface RotatingFileOptions {
  /** Directory to write into. Created (mode 750) if absent. */
  dir: string;
  /** Base file name. */
  fileName?: string;
  /** Rotate when the file would exceed this many bytes. */
  maxBytes?: number;
  /** How many rotated files to keep (in addition to the live one). */
  keep?: number;
}

export class RotatingFileStream extends Writable {
  private stream: WriteStream | null = null;
  private size = 0;
  private failed = false;
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly keep: number;

  constructor(private readonly opts: RotatingFileOptions) {
    super({ decodeStrings: true });
    this.maxBytes = opts.maxBytes ?? 10 * 1024 * 1024; // 10 MB
    this.keep = opts.keep ?? 5;
    this.filePath = path.join(opts.dir, opts.fileName ?? "app.log");
    this.open();
  }

  private open(): void {
    try {
      mkdirSync(this.opts.dir, { recursive: true, mode: 0o750 });
      this.stream = createWriteStream(this.filePath, { flags: "a", mode: 0o640 });
      // A stream error (disk full, permissions) must not become an uncaught exception.
      this.stream.on("error", (err) => this.disable(err));
      this.size = existsSync(this.filePath) ? statSync(this.filePath).size : 0;
    } catch (err) {
      this.disable(err);
    }
  }

  private disable(err: unknown): void {
    if (this.failed) return;
    this.failed = true;
    // stderr, not the logger: the logger is what just failed.
    console.error(`[logFile] file logging disabled: ${(err as Error)?.message ?? err}`);
    try {
      this.stream?.destroy();
    } catch {
      /* already gone */
    }
    this.stream = null;
  }

  /** Rename app.log -> app.log.1 -> app.log.2 … and drop anything past `keep`. */
  private rotate(): void {
    try {
      for (let i = this.keep; i >= 1; i -= 1) {
        const from = i === 1 ? this.filePath : `${this.filePath}.${i - 1}`;
        const to = `${this.filePath}.${i}`;
        if (existsSync(from)) {
          if (i === this.keep && existsSync(to)) unlinkSync(to);
          renameSync(from, to);
        }
      }
      this.size = 0;
    } catch (err) {
      this.disable(err);
    }
  }

  override _write(chunk: Buffer, _enc: string, cb: (err?: Error | null) => void): void {
    if (this.failed || !this.stream) {
      cb();
      return;
    }
    try {
      if (this.size + chunk.length > this.maxBytes) {
        this.stream.end();
        this.stream = null;
        this.rotate();
        this.open();
        if (!this.stream) {
          cb();
          return;
        }
      }
      this.size += chunk.length;
      this.stream.write(chunk, (err) => cb(err ?? undefined));
    } catch (err) {
      this.disable(err);
      cb();
    }
  }

  override _final(cb: (err?: Error | null) => void): void {
    // CALL cb() IN EVERY PATH. `this.stream?.end(...)` silently did nothing when the sink had been
    // disabled, so the stream never finished — and since this is the "log destination unavailable"
    // path, that meant shutdown hung exactly when logging had already failed. Caught by the
    // unwritable-directory test timing out.
    const stream = this.stream;
    this.stream = null;
    if (!stream) {
      cb();
      return;
    }
    try {
      stream.end(() => cb());
    } catch {
      cb();
    }
  }
}

/**
 * Where logs go. Explicit `LOG_DIR` wins; otherwise `<cwd>/../../logs`, which is the repo root for
 * both `pnpm --filter` (cwd = artifacts/api-server) and the packaged service (WorkingDirectory =
 * artifacts/api-server). That is the directory `setup.sh` creates and the systemd unit grants
 * `ReadWritePaths` on — deriving it elsewhere is how the directory came to be empty in the first
 * place.
 */
export function resolveLogDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LOG_DIR && env.LOG_DIR.trim()) return path.resolve(env.LOG_DIR.trim());
  return path.resolve(process.cwd(), "..", "..", "logs");
}
