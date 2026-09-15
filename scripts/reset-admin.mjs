#!/usr/bin/env node
/**
 * reset-admin.mjs — break-glass admin recovery, run ON the machine hosting the app.
 *
 *   node scripts/reset-admin.mjs <employee_id> [--password <pw>] [--create] [--role admin]
 *
 * Why this exists: an admin who changes their own password and then loses it has no way
 * back in, because there is deliberately no hidden account and no way to reset a password
 * from the UI without already being logged in. This restores access from the server
 * console — the standard break-glass path.
 *
 * The password is NEVER stored in this file or in git. Pass it at run time, or let the
 * script generate one and print it once. That is the whole point of doing recovery here
 * rather than with a fixed master credential baked into the install: a fixed credential
 * cannot be revoked if it leaks, and a repo is a poor place to keep one.
 *
 * It talks to the database directly with the app's own DATABASE_URL, so it works even when
 * the API is down or every admin account is locked out.
 *
 * Runs from the app root (or scripts/) and resolves bcryptjs/pg from the app's
 * node_modules. Use it on the client with:
 *     cd /path/to/smt-verification
 *     node scripts/reset-admin.mjs admin1 --create
 */

import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = existsSync(resolve(HERE, "../package.json")) ? resolve(HERE, "..") : HERE;

// ── arguments ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const employeeId = argv.find((a) => !a.startsWith("--"));
const flag = (name) => argv.includes(`--${name}`);
const valueOf = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const USAGE = `usage: node scripts/reset-admin.mjs <employee_id> [options]

  --password <pw>    set this password (omit to be prompted, or to have one generated)
  --create           create the account if it does not exist
  --role <role>      role for a created account (default: admin)
  --name "<text>"    display name for a created account
  --rename <new_id>  rotate the login identifier to <new_id>
  --master           mark as the master account (excluded from admin listings)

examples:
  node scripts/reset-admin.mjs engineer1                       # reset a password
  node scripts/reset-admin.mjs engineer1 --password secret123  # ...to a known one
  node scripts/reset-admin.mjs newadmin --create --master      # make a new master admin
  node scripts/reset-admin.mjs old_id --rename new_id          # rotate the login`;

if (!employeeId) {
  console.error(USAGE);
  process.exit(1);
}

const role = valueOf("role") ?? "admin";
const shouldCreate = flag("create");
// Display name for a newly created account. Defaults to the id, which is rarely what you
// want to see in reports and approval records — pass --name for that.
const displayName = valueOf("name") ?? employeeId;
// Rotation-only (rename with no password given) must not generate a password it will
// never use — printing one would be actively misleading.
const renameTo = valueOf("rename");
const renamingOnly = Boolean(renameTo) && !valueOf("password");

// ── DATABASE_URL, from the app's .env when it is not already exported ────────
function databaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envPath = resolve(APP_DIR, ".env");
  if (!existsSync(envPath)) return null;
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*DATABASE_URL\s*=\s*(.+)\s*$/);
    if (m) return m[1].trim().replace(/^['"]|['"]$/g, "");
  }
  return null;
}

const url = databaseUrl();
if (!url) {
  console.error("DATABASE_URL not found — export it, or run this from the app directory (its .env is read automatically).");
  process.exit(1);
}

// Resolve the app's own copies so this works without a separate install.
const require = createRequire(resolve(APP_DIR, "package.json"));
let bcrypt, pg;
try {
  bcrypt = require("bcryptjs");
  pg = require("pg");
} catch {
  console.error("Could not load bcryptjs/pg from the app's node_modules — run this from the app directory.");
  process.exit(1);
}

// ── password, supplied or generated once ────────────────────────────────────
let password = valueOf("password");
if (!password && renamingOnly) {
  password = ""; // rotation only — nothing to set
} else if (!password) {
  if (!process.stdin.isTTY) {
    password = randomBytes(12).toString("base64").replace(/[+/=]/g, "").slice(0, 14);
    console.log("No --password given and no terminal to prompt on — generated one.");
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    password = (await rl.question(`New password for ${employeeId}: `)).trim();
    rl.close();
    if (!password) {
      console.error("No password given — aborting.");
      process.exit(1);
    }
  }
}

// ── apply ───────────────────────────────────────────────────────────────────
const client = new pg.Client({ connectionString: url });
try {
  await client.connect();

  const { rows } = await client.query(
    "SELECT id, name, role FROM users WHERE employee_id = $1",
    [employeeId],
  );

  const hash = await bcrypt.hash(password, 12);

  // --master marks this as the break-glass account, which admin listings exclude. Set here
  // rather than in a migration so the master's employee_id never enters the repository.
  const asMaster = flag("master");

  if (rows.length === 0) {
    if (!shouldCreate) {
      console.error(`No user with employee_id "${employeeId}". Re-run with --create to add one.`);
      process.exit(1);
    }
    if (!["admin", "supervisor", "qa", "operator", "storekeeper"].includes(role)) {
      console.error(`Unknown role "${role}".`);
      process.exit(1);
    }
    // Each column needs its own cast: employee_id is text, name is varchar(100), role is
    // the "UserRole" enum, user_type is text. A bare parameter reused across them fails
    // type deduction, which is why every one is cast explicitly.
    await client.query(
      `INSERT INTO users (id, employee_id, name, role, password_hash, is_active, must_change_password, user_type, created_at)
       VALUES (gen_random_uuid(), $1::text, $4::text, $2::"UserRole", $3, true, false, $2::text, now())`,
      [employeeId, role, hash, displayName],
    );
    if (asMaster) {
      await client.query("UPDATE users SET is_master = true WHERE employee_id = $1", [employeeId]);
    }
    console.log(`created ${role} "${employeeId}"`);
  } else {
    const user = rows[0];

    if (renameTo) {
      if (renamingOnly) {
        // Rotation only: keep the password, and keep is_master with the row (it is keyed by
        // id, so renaming never moves the marker off the master).
        await client.query("UPDATE users SET employee_id = $1 WHERE id = $2", [renameTo, user.id]);
        console.log(`renamed "${employeeId}" -> "${renameTo}" (${user.role}) — password unchanged`);
        process.exit(0);
      }
      await client.query("UPDATE users SET employee_id = $1 WHERE id = $2", [renameTo, user.id]);
      console.log(`renamed "${employeeId}" -> "${renameTo}"`);
    }

    await client.query(
      "UPDATE users SET password_hash = $1, is_active = true, must_change_password = false WHERE id = $2",
      [hash, user.id],
    );
    if (asMaster) await client.query("UPDATE users SET is_master = true WHERE id = $1", [user.id]);
    console.log(`reset password for ${user.role} "${renameTo ?? employeeId}" (${user.name})`);
  }

  // A locked-out account is a second, separate wall: the per-username lockout lives in
  // memory, so a restart clears it — but the must_change_password flag above is the one
  // that would otherwise answer 423 however right the password is.
  console.log("\nDone. Sign in, then change this password — every admin password change is audited.");
  if (!valueOf("password")) console.log(`Password: ${password}`);
} catch (err) {
  console.error("Reset failed:", err.message);
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}
