#!/usr/bin/env node
/**
 * ActivationGuard key generator — DEVELOPER MACHINE ONLY.
 *
 * This file is never shipped and never runs in the app. It is the only thing that holds the private
 * key, which is what makes the app able to verify a key but unable to mint one. If it reaches a
 * client PC, that client can issue itself permanent keys.
 *
 * Usage:
 *   node tools/keygen/keygen.js init
 *   node tools/keygen/keygen.js issue --customer "Company Name" \
 *        --install-id "<INSTALL-ID>" --from 2026-11-01 --to 2027-10-31
 *
 * The format is deliberately the same shape as a JWT without the header, because the whole thing is
 * `sign(payload)`: there is no algorithm field to negotiate, so there is nothing to downgrade.
 *   key = base64url(payloadJson) + "." + base64url(signature)
 *
 * ECDSA P-256 (`prime256v1`) with SHA-256, via node's built-in crypto. No dependencies: a key
 * generator with a supply chain is a key generator someone else can replace.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DIR = __dirname;
const PRIVATE_KEY = path.join(DIR, "private-key.pem");
const PUBLIC_KEY = path.join(DIR, "public-key.json");
const ISSUED_LOG = path.join(DIR, "issued-keys.log");

const PRODUCT = "smt-verification";

function base64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(str) {
  return Buffer.from(String(str).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/**
 * DER -> raw r||s.
 *
 * `crypto.sign()` emits a DER SEQUENCE; the browser's WebCrypto `verify()` wants the bare 64-byte
 * r||s pair for P-256 and will reject DER outright. Converting here rather than in the app keeps the
 * wire format the one the verifier actually consumes, so there is no second place to get it wrong.
 */
function derToRaw(der) {
  if (der[0] !== 0x30) throw new Error("not a DER signature");
  let offset = 2;
  if (der[1] & 0x80) offset += der[1] & 0x7f; // long-form length
  if (der[offset] !== 0x02) throw new Error("bad DER: expected r");
  const rLen = der[offset + 1];
  const r = der.subarray(offset + 2, offset + 2 + rLen);
  offset = offset + 2 + rLen;
  if (der[offset] !== 0x02) throw new Error("bad DER: expected s");
  const sLen = der[offset + 1];
  const s = der.subarray(offset + 2, offset + 2 + sLen);

  // DER integers are signed and drop leading zeros; pad back to the fixed 32-byte width.
  const pad = (buf) => {
    if (buf.length > 32) buf = buf.subarray(buf.length - 32); // drop a leading 0x00 sign byte
    return Buffer.concat([Buffer.alloc(32 - buf.length), buf]);
  };
  return Buffer.concat([pad(r), pad(s)]);
}

/** `init` — create the key pair. Refuses to overwrite an existing private key. */
function init() {
  if (fs.existsSync(PRIVATE_KEY)) {
    console.error(
      `Refusing to overwrite ${PRIVATE_KEY}.\n` +
        `That key signs every key your customers hold — replacing it invalidates all of them.\n` +
        `Move it aside deliberately if that is really what you want.`
    );
    process.exit(1);
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

  fs.writeFileSync(PRIVATE_KEY, privateKey, { mode: 0o600 });
  fs.writeFileSync(
    PUBLIC_KEY,
    JSON.stringify({ product: PRODUCT, alg: "ES256", publicKey }, null, 2) + "\n"
  );

  console.log(`Wrote ${PRIVATE_KEY}   (mode 600 — NEVER commit, NEVER ship, back it up offline)`);
  console.log(`Wrote ${PUBLIC_KEY}`);
  console.log(
    `\nNext: copy the contents of public-key.json into the app's activation publicKey constant.`
  );
}

/** `issue` — print a signed key for one install, and append it to the issued log. */
function issue(argv) {
  if (!fs.existsSync(PRIVATE_KEY)) {
    console.error(`No private key at ${PRIVATE_KEY}. Run: node tools/keygen/keygen.js init`);
    process.exit(1);
  }

  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) {
      flags[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }

  const customer = flags.customer;
  const installId = flags["install-id"];
  const from = flags.from;
  const to = flags.to;

  const missing = [
    ["--customer", customer],
    ["--install-id", installId],
    ["--from", from],
    ["--to", to],
  ].filter(([, v]) => !v);
  if (missing.length > 0) {
    console.error(`Missing: ${missing.map(([n]) => n).join(", ")}`);
    process.exit(1);
  }

  // Dates are validated here rather than trusted: a typo'd year produces a key that either expires
  // immediately or effectively never, and the customer finds out, not us.
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;
  if (!isoDate.test(from) || !isoDate.test(to)) {
    console.error("--from and --to must be YYYY-MM-DD.");
    process.exit(1);
  }
  if (from > to) {
    console.error(`--from (${from}) is after --to (${to}).`);
    process.exit(1);
  }

  const payload = {
    product: PRODUCT,
    customer,
    installId,
    validFrom: from,
    validTo: to,
    // Unique per issue so a reissue for the same install is a distinct record, and so the app can
    // tell "the same key was pasted twice" from "a new key arrived".
    keyId: crypto.randomUUID(),
  };

  const payloadB64 = base64url(JSON.stringify(payload));
  const der = crypto.createSign("SHA256").update(payloadB64).sign(fs.readFileSync(PRIVATE_KEY));
  const key = `${payloadB64}.${base64url(derToRaw(der))}`;

  // The record of who holds what and until when. Without it a lost key cannot be traced.
  fs.appendFileSync(
    ISSUED_LOG,
    `${new Date().toISOString()}\t${payload.keyId}\t${customer}\t${installId}\t${from}..${to}\n`
  );

  console.log(key);
  console.error(`\nLogged to ${ISSUED_LOG}. Key ID ${payload.keyId}.`);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "init") init();
else if (command === "issue") issue(rest);
else {
  console.error("Usage: keygen.js init | keygen.js issue --customer C --install-id ID --from YYYY-MM-DD --to YYYY-MM-DD");
  process.exit(1);
}
