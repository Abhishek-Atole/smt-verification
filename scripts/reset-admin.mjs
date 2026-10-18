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

// The login route normalises the identifier before it looks the account up
// (routes/auth.ts → resolveLoginIdentifier): the six seeded demo accounts are lowercase, an EMP###
// code is uppercased, and EVERYTHING ELSE is uppercased too. An account stored in any other case
// therefore cannot be signed in to — the lookup simply misses it and the login answers
// "invalid credentials", which looks like a wrong password rather than a wrong-case id.
// Storing ids in exactly the form the login will ask for is what keeps the two in agreement.
const SEEDED_LOGIN_IDS = ["operator1", "operator2", "qa1", "engineer1", "admin1", "storekeeper1"];
function normaliseLoginId(raw) {
  const trimmed = String(raw).trim();
  if (/^emp\d+$/i.test(trimmed)) return trimmed.toUpperCase();
  const lower = trimmed.toLowerCase();
  return SEEDED_LOGIN_IDS.includes(lower) ? lower : trimmed.toUpperCase();
}

const employeeId = normaliseLoginId(argv.find((a) => !a.startsWith("--")) ?? "");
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
const renameTo = valueOf("rename") ? normaliseLoginId(valueOf("rename")) : undefined;
const renamingOnly = Boolean(renameTo) && !valueOf("password");

// --rename rotates an EXISTING account's login id, and a passwordless rename deliberately sets
// no password. Combined with --create those contradict each other, and the create branch ignores
// --rename entirely: the account written was `employeeId` (not the rename target) with a hash of
// the EMPTY STRING. A command that looked like it was rotating a login silently created a
// different account with an empty password. Refuse before anything is hashed or written.
if (shouldCreate && renamingOnly) {
  console.error(
    "--create cannot be combined with a passwordless --rename.\n" +
      "  --rename rotates an EXISTING account's login id, and a --rename with no --password sets no\n" +
      "  password at all — so there is nothing to create. Create the account first, then rename it.",
  );
  process.exit(1);
}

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

  // Each column needs its own cast: employee_id is text, name is varchar(100), user_type is text,
  // is_master is boolean. A bare parameter reused across them fails type deduction, which is why
  // every one is cast explicitly.
  //
  // `role` is the awkward one. The drizzle schema declares it as plain `text`
  // (lib/db/src/schema/users.ts), and a database provisioned from that schema — via `drizzle-kit
  // push`, which is what the install scripts run — really does have `text`. But databases that
  // predate that declaration (dev, and the deployed client) still carry a legacy `"UserRole"` enum
  // type. Casting to the wrong one fails outright: `::"UserRole"` is `type "UserRole" does not
  // exist` on a schema-fresh database, and `::text` will not assign into an enum column.
  //
  // So ask the database which it actually is. pg_type.typname returns the EXACT spelling —
  // 'UserRole', not 'userrole' — because quoted identifiers are case-sensitive and getting that
  // wrong is the same failure again. This is what makes the break-glass tool work on both.
  const { rows: roleTypeRows } = await client.query(`
    SELECT t.typname
      FROM pg_attribute a
      JOIN pg_type t ON t.oid = a.atttypid
     WHERE a.attrelid = 'users'::regclass
       AND a.attname = 'role'
       AND NOT a.attisdropped
  `);
  const roleType = roleTypeRows[0]?.typname;
  if (!roleType) {
    console.error("Could not determine the type of users.role — is this the right database?");
    process.exit(1);
  }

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
    // The master is the break-glass ADMIN: hidden from admin listings and un-resettable from the
    // panel, recoverable only from this script. Marking a non-admin as master would hide an
    // operator from User Management and lock it out of panel resets while leaving it with
    // operator permissions — the worst of both. Refused rather than silently promoting the role,
    // because quietly turning an operator into an admin is the larger surprise of the two.
    if (asMaster && role !== "admin") {
      console.error(
        `--master marks the break-glass admin account, but --role is "${role}".\n` +
          `  Re-run with --role admin, or drop --master.`,
      );
      process.exit(1);
    }
    // Each column needs its own cast: employee_id is text, name is varchar(100), user_type is text,
    // is_master is boolean. role is cast to whatever this database actually calls it (see above).
    // is_master is part of the INSERT rather than a follow-up UPDATE: the row can then never exist
    // as a non-master, even momentarily, and a failure cannot leave it half-created.
    await client.query(
      `INSERT INTO users (id, employee_id, name, role, password_hash, is_active, must_change_password, user_type, is_master, created_at)
       VALUES (gen_random_uuid(), $1::text, $4::text, $2::"${roleType}", $3, true, false, $2::text, $5::boolean, now())`,
      [employeeId, role, hash, displayName, asMaster],
    );
    console.log(`created ${role} "${employeeId}"${asMaster ? " as the master account" : ""}`);
  } else {
    const user = rows[0];

    // Same rule as the create path, and checked BEFORE anything is renamed or re-hashed: only
    // an admin may carry the master flag. Without this, `--master` on an existing operator hid
    // it from User Management and took it out of reach of panel resets while leaving it with
    // operator permissions.
    if (asMaster && user.role !== "admin") {
      console.error(
        `--master marks the break-glass admin account, but "${employeeId}" is a ${user.role}.\n` +
          `  Promote the account to admin first, or use a different one.`,
      );
      process.exit(1);
    }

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
