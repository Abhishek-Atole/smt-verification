import pino from "pino";
import pretty from "pino-pretty";
import { RotatingFileStream, resolveLogDir } from "./logFile";

const isProduction = process.env.NODE_ENV === "production";
const level = process.env.LOG_LEVEL ?? "info";

/**
 * The app writes to BOTH the console and a rotating file.
 *
 * The file half is new. `logs/` has always existed — setup.sh creates it and the systemd unit grants
 * `ReadWritePaths` on it — but nothing ever wrote there, because pino had no destination and went to
 * stdout. That is fine under journald and useless to an operator who wants yesterday's log without
 * root, which is why the directory existed in the first place.
 *
 * Redaction is a security control, not tidiness: these fields have appeared in request bodies and
 * headers, and a log file is a file.
 */
const redact = [
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers['set-cookie']",
  "x-install-id",
  "password",
  "*.password",
  "activationKey",
  "*.activationKey",
  "licenseKey",
  "*.licenseKey",
];

const fileStream = new RotatingFileStream({ dir: resolveLogDir() });
// pino.multistream does not attach an error listener to its destinations. Without this, a
// permission/disk error on the log file becomes an uncaught 'error' event and kills the API
// (seen on the client when a root-run CLI created logs/app.log first). RotatingFileStream
// already logs and stops writing; this keeps the console logger alive.
fileStream.on("error", (err) => {
  console.error(`[logger] file logging disabled: ${(err as Error)?.message ?? err}`);
});

export const logger = pino(
  { level, redact },
  pino.multistream([
    // Dev gets the colourised human line; production keeps raw JSON, which journald and a log file
    // both prefer.
    ...(isProduction
      ? [{ level, stream: process.stdout }]
      : [{ level, stream: pretty({ colorize: true, destination: 1 }) }]),
    { level, stream: fileStream },
  ])
);

/**
 * Flush the file on shutdown so the last lines are not lost.
 *
 * Sync-signal handlers are deliberately minimal: doing async work here can hang the stop, and
 * systemd escalates to SIGKILL after TimeoutStopSec. A dropped tail is better than a wedged service.
 */
export function closeLogger(): void {
  try {
    fileStream.end();
  } catch {
    /* already closed */
  }
}

process.once("SIGTERM", closeLogger);
process.once("SIGINT", closeLogger);
