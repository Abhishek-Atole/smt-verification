#!/usr/bin/env node
/**
 * Generate the licence-signing keypair — DEVELOPER MACHINE ONLY.
 *
 * The private key is written to ~/.smtverification/signing.key (mode 0600) and must never be
 * committed, copied into the app, or placed on a client machine. The public key is pasted into
 * artifacts/api-server/src/lib/licence/public-key.ts and ships with the app: the app can then verify
 * a licence but cannot mint one.
 *
 * Usage:
 *   node scripts/generate-licence-key.mjs
 *
 * This refuses to overwrite an existing key, because replacing it invalidates every licence already
 * issued to a customer.
 */
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".smtverification");
const keyPath = join(dir, "signing.key");

if (existsSync(keyPath)) {
  console.error(
    `Refusing to overwrite ${keyPath}.\n` +
      "That key signs every licence a customer holds — replacing it invalidates all of them.\n" +
      "Move it aside deliberately if that is really what you want.",
  );
  process.exit(1);
}

mkdirSync(dir, { recursive: true });

const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

writeFileSync(keyPath, privateKey, { mode: 0o600 });

console.log(`Private key written to ${keyPath} (mode 0600).`);
console.log("Back it up. Never commit it. Never copy it to a client machine.\n");
console.log("Paste this into artifacts/api-server/src/lib/licence/public-key.ts:\n");
console.log(publicKey);
