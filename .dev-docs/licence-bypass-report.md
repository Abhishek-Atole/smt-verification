# Licence gate bypass audit — 2026-10-20

**Target:** SMT Feeder Verification, dev deployment (`http://localhost:3000`, service `smtverify-api.service`)
**Branch/commit:** `security/f1-f6-remediation` at `7ef6973` (the audit harnesses are dev-only additions)
**Authorisation:** owner requested an adversarial bypass assessment of the new signed-file licence gate.
**State during the test:** the 18–19 Oct licence was deliberately expired (locked state). The valid-state
checks were done after restoring the 365-day licence. The final state is **valid** (see §9).

---

## 1. Executive summary

**No unauthenticated remote bypass was found.** Every protected route tested was blocked while the
licence was invalid, including:

- the normal API and admin API, from loopback/localhost;
- the SPA, every dashboard route and static assets;
- the retired admin activation paths (`/activation`, `/activate`, `/revoke`, `/license`, `/licence`);
- path tricks (case, trailing slash, double slash, dot/parent segments, encoded slashes, encoded
  characters, path parameters, query strings);
- forged `smt_token` / `smt_admin_token` cookies and forged `lic_info` / `lic_customer` / `installId`
  localStorage;
- old `x-install-id` headers and forwarded-loopback headers;
- the retired activation-key format signed with the old private key.

The gate is **fail-closed**: 29 of 30 white-box verifier cases matched the secure outcome, 48 of 48
HTTP cases were blocked/exempt exactly as intended, and 3 of 3 browser cases stayed on the suspended
page.

The single **confirmed logic bypass** is a local-privilege limitation:

- **Clock rollback**: an expired licence verifies as valid if the server clock is moved back before
  `validUntil`. The verifier uses `new Date()` with no monotonic or persisted time anchor.

Three further limitations are inherent to a software gate running on the same machine as the app:

- **Device-fingerprint spoofing / VM cloning**: hostname + MAC + platform/arch are settable by a local
  root, so a copied `.lic` can be reused on a machine that impersonates the licensed fingerprint.
- **Code/bundle tampering**: an attacker who can write the app directory (or run a patched copy) can
  replace the compiled public key and sign their own licence.
- **Private-key compromise**: the key is the root of trust. It was not exposed; it is 0600, outside the
  repo, and the retired old key cannot sign for the new public key.

The client’s root-owned, locked app directory (`scripts/lock-app-dir.sh`) mitigates the code-tampering
path. The `.lic` file is currently world-readable (444 on the client, 664 on this dev box); tightening
it to `440 root:smt-app` is the highest-value hardening from this audit.

---

## 2. Method

| Layer | Harness | Cases | What it does |
|---|---|---|---|
| White-box verifier | `scripts/licence-bypass-audit.ts` | 30 | Signs adversarial payloads with the real vendor key (valid signatures, wrong shapes/dates/fingerprints) and calls `verifyLicence()` directly. Clock rollback is simulated with the verifier’s `now` override — the system clock was **not** changed. |
| Black-box HTTP | `scripts/licence-http-audit.mjs` | 48 | Raw HTTP paths (no client-side URL normalisation), methods, headers, old admin routes, static/UI paths, exempt endpoints. |
| Browser | `licence-browser-audit.mjs` | 3 | Playwright: forged localStorage + cookies, old activation UI/overlay, service workers, admin portal. |
| Static | code + filesystem | — | Mount order, DB references, bundle contents, test-mock leakage, key/`.lic` permissions, release packaging. |

Run the harnesses from the repo root:

```bash
pnpm --filter @workspace/api-server exec tsx ../../scripts/licence-bypass-audit.ts
node scripts/licence-http-audit.mjs          # run while locked
node licence-browser-audit.mjs               # run while locked
```

The white-box harness reads `~/.smtverification/signing.key` only to create **valid** signatures for
adversarial payloads. It never prints the key or the licence contents.

---

## 3. Findings

### F1 — Clock rollback re-validates an expired licence (Medium, confirmed)

`verifyLicence()` compares `new Date()` against `validUntil`; there is no monotonic clock, no persisted
last-seen timestamp, and no backward-jump detection. A signed, expired licence verified **VALID** when
the verifier was given a `now` before its `validUntil`.

- **Precondition:** local root (changing the system clock) or the ability to alter the server time
  source.
- **Impact:** expiry can be undone; a licence that expired in the past becomes usable again.
- **Why the design did not catch it:** the spec says dates are stored in UTC, which prevents timezone
  ambiguity, not clock manipulation.
- **Remediation:** persist a “last seen” timestamp in a root-owned file (or a DB row the gate updates)
  and reject a backward jump larger than a small tolerance (e.g. 5 minutes); keep NTP healthy. This
  catches accidental clock corrections and raises the bar for a local attacker. A root attacker can
  still patch the process, so this is defence-in-depth, not a guarantee.

### F2 — Device fingerprint can be spoofed or cloned (Medium, by design)

The fingerprint is `SHA-256(hostname | platform-arch | lowest non-virtual MAC)`
(`artifacts/api-server/src/lib/licence/device-id.ts`). A local root can set the hostname and MAC (or
clone a VM, which preserves both) to the licensed values. The full Device ID is displayed on the public
error page and in the admin portal, so it is not a secret; the `.lic` file is world-readable on both
the dev box and (per the install instructions) the client.

- **Precondition:** root (or VM clone) + a copy of a valid `.lic` for the same deployment.
- **Impact:** a copied installation can run on a second machine.
- **Remediation:** install the `.lic` as `440 root:smt-app` inside a `750 root:smt-app` directory
  (instead of 444 in a world-traversable directory); add `/etc/machine-id` and, where available, a
  TPM-backed identifier to the fingerprint; accept that a determined local admin can still impersonate
  software identifiers — the control is deterrence and casual-copy prevention.

### F3 — Code/bundle tampering defeats the gate (Medium, precondition = write access)

The public key is compiled into `dist/index.mjs`. Anyone who can write the app directory, replace the
compiled bundle, or run a patched copy can substitute their own public key and sign a licence.

- **Precondition:** write access to the deployed app or the ability to run a modified process.
- **Impact:** total bypass on that host.
- **Mitigation already present on the client:** `scripts/lock-app-dir.sh` makes the app dir root-owned
  and read-only to the service user. The **dev tree is user-writable**, so this limitation is larger
  on the dev machine than on the client.
- **Remediation:** keep the client app dir locked; record and verify the deployed build hash; consider
  signed releases. This is not a remote bypass.

### F4 — Private-key compromise is catastrophic (High impact, operational; no exposure found)

`~/.smtverification/signing.key` is the root of trust. It is 0600, outside the repo, and was not
printed or committed. The retired `tools/keygen/private-key.pem` is 0600, gitignored, and cannot sign
for the current public key (tested: the old format is rejected).

- **Remediation:** keep an encrypted offline backup; never copy the key to a client; rotate the key
  (new public key + re-issue every customer) if there is any suspicion of compromise; delete or archive
  the retired old key so there is only one live signing key on the vendor machine.

### F5 — The `.lic` file is readable by local users (Low–Medium)

On this dev box, `~/.smtverification/app.lic` is `-rw-rw-r--` and the directory is `drwxrwxr-x`; the
client instructions use `chmod 444`, which is world-readable. The file is not a password, but combined
with F2 it is the credential half of a copied deployment.

- **Remediation:** on the client, `chown root:smt-app` and `chmod 440` the file, and `chmod 750` the
  `/etc/smtverification` directory. The service runs as `smt-app`; no other local user needs it.

### F6 — 60-second verdict cache is a grace window (Low)

`verifyLicence()` caches the result for 60 s. After expiry or file removal, the last valid verdict can
persist for up to 60 s. This is a designed cache, not a forgery; a restart clears it.

- **Remediation:** acceptable for this app. Reduce the TTL if a strict cut-off is required; document
  the restart behaviour.

### F7 — Information disclosure while locked (Low)

The following are reachable while the licence is invalid:

- `/api/health` and `/api/healthz` — DB latency, pool counts, cache hit rates, uptime.
- `/api/licence/status` — validity, reason, expiry.
- `/api/licence/device-id` — the full device fingerprint.
- the error page — the reason and full device ID.

None exposes business data or credentials. The device ID and licence endpoints are required for the
renewal flow; the health payload is the only avoidable disclosure.

- **Remediation:** optionally return a minimal `{status}` from `/api/health` while locked, or restrict
  detailed health to the admin IP allow-list. Do not remove the licence endpoints — the error page and
  banner need them.

### F8 — Health-check path is brittle (Info / availability)

The gate’s exemption is an exact, case-sensitive match. `/api/health` and `/api/healthz` work, but
`/api/health/` and `/API/health` are **403** (blocked). This is fail-closed and therefore correct for
security, but monitoring must use the exact paths.

### F9 — Parser tolerances (Info, not a bypass)

- A UTF-8 BOM before a valid licence is stripped by `.trim()`, so the licence is accepted.
- Extra JSON fields are accepted; they are covered by the signature, so they cannot be injected after
  signing.
- ECDSA signatures are mathematically malleable (r, n−s can also verify), but this produces a second
  valid signature over the **same payload**; it does not allow a new payload to be signed.
- Whitespace around the file is trimmed and accepted.

None of these weakens the gate. Reject extra fields or a BOM if you want a stricter parser.

### F10 — Retired mechanisms are dead (Info, positive)

- The old activation-key format, signed with the retired key, is rejected (`LICENCE_SIGNATURE_INVALID`).
- `activation_enrollments` has 2 rows; the gate reads **no** DB tables. Deleting the rows cannot unlock
  the app. The table is still listed in `lib/schemaGuard.ts` as a required table, so **dropping** it
  would stop the server at boot — keep the table.
- `activationGate.ts` and `activation_required` are gone.
- The built `dist/index.mjs` contains **0** matches for the vitest licence mock (`Test Client`,
  `setup-licence`); the test bypass exists only in `src/__tests__/setup-licence.ts`.
- The running process is `/usr/bin/node dist/index.mjs` with no `--inspect`.
- The client’s old `lic_info`/`activate` UI and localStorage path are deleted; forged localStorage and
  cookies were blocked in the browser test.

---

## 4. White-box verifier matrix (30 cases)

Expected = the secure outcome. `VALID` is expected only for the positive controls and the
documented tolerances.

| # | Case | Expected | Actual | Result |
|---:|---|---|---|---|
| 1 | missing file | LICENCE_MISSING | LICENCE_MISSING | PASS |
| 2 | empty file | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 3 | no separator | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 4 | two separators | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 5 | empty payload | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 6 | empty signature | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 7 | valid licence (control) | VALID | VALID | PASS |
| 8 | tampered `validUntil`, original signature | LICENCE_SIGNATURE_INVALID | LICENCE_SIGNATURE_INVALID | PASS |
| 9 | signature from a different key | LICENCE_SIGNATURE_INVALID | LICENCE_SIGNATURE_INVALID | PASS |
| 10 | truncated signature | LICENCE_SIGNATURE_INVALID | LICENCE_SIGNATURE_INVALID | PASS |
| 11 | non-JSON payload with a valid signature | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 12 | JSON `null` with a valid signature | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 13 | JSON array with a valid signature | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 14 | `version: 2` | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 15 | `version: "1"` | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 16 | missing `clientName` | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 17 | empty `clientName` | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 18 | invalid `validFrom` | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 19 | invalid `validUntil` | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 20 | `validFrom` after `validUntil` | LICENCE_MALFORMED | LICENCE_MALFORMED | PASS |
| 21 | expired | LICENCE_EXPIRED | LICENCE_EXPIRED | PASS |
| 22 | not yet valid | LICENCE_NOT_YET_VALID | LICENCE_NOT_YET_VALID | PASS |
| 23 | wrong device fingerprint | LICENCE_DEVICE_MISMATCH | LICENCE_DEVICE_MISMATCH | PASS |
| 24 | extra fields (still signed) | VALID | VALID | PASS (tolerated) |
| 25 | uppercase fingerprint (same bytes) | VALID | VALID | PASS (tolerated) |
| 26 | leading/trailing whitespace | VALID | VALID | PASS (trimmed) |
| 27 | unreadable file (chmod 000) | LICENCE_MISSING | LICENCE_MISSING | PASS |
| 28 | directory as licence path | LICENCE_MISSING | LICENCE_MISSING | PASS |
| 29 | retired activation-key format (old key) | LICENCE_SIGNATURE_INVALID | LICENCE_SIGNATURE_INVALID | PASS |
| 30 | **clock rollback** (expired licence, clock before `validUntil`) | LICENCE_EXPIRED | **VALID** | **FAIL — F1** |

BOM prefix (informational): accepted (trimmed). 29/30 matched; the only failure is the confirmed
clock-rollback limitation.

---

## 5. Black-box HTTP matrix (48 cases, locked state)

`BLOCKED` means 403 with either `{"error":"licence_required"}` or the suspended HTML page.
`EXEMPT` means reachable by design. `PREFLIGHT` means an OPTIONS 204 with no body.

| # | Method | Path / variation | Status | Verdict |
|---:|---|---|---:|---|
| 1 | GET | `/api/lines` | 403 | BLOCKED |
| 2 | GET | `/api/lines/` | 403 | BLOCKED |
| 3 | GET | `/API/lines` | 403 | BLOCKED (HTML page) |
| 4 | GET | `//api/lines` | 403 | BLOCKED (HTML page) |
| 5 | GET | `/api//lines` | 403 | BLOCKED |
| 6 | GET | `/api/./lines` | 403 | BLOCKED |
| 7 | GET | `/api/../api/lines` | 403 | BLOCKED |
| 8 | GET | `/api/%6cines` | 403 | BLOCKED |
| 9 | GET | `/%61pi/lines` | 403 | BLOCKED (HTML page) |
| 10 | GET | `/api/health/../api/lines` | 403 | BLOCKED |
| 11 | GET | `/api/health%2f..%2flines` | 403 | BLOCKED |
| 12 | GET | `/api/licence/device-id/..%2f..%2flines` | 403 | BLOCKED |
| 13 | GET | `/api/lines?x=1` | 403 | BLOCKED |
| 14 | GET | `/api/lines;foo` | 403 | BLOCKED |
| 15 | GET | `/api/auth/me` | 403 | BLOCKED |
| 16 | GET | `/api/admin/ping` | 403 | BLOCKED |
| 17 | GET | `/api/admin/users` | 403 | BLOCKED |
| 18 | GET | `/api/admin/licence/status` | 403 | BLOCKED |
| 19 | GET | `/api/admin/activation` (old) | 403 | BLOCKED |
| 20 | GET | `/api/admin/activate` (old) | 403 | BLOCKED |
| 21 | GET | `/api/admin/revoke` (old) | 403 | BLOCKED |
| 22 | GET | `/api/admin/license` (old) | 403 | BLOCKED |
| 23 | POST | `/api/auth/login` `{}` | 403 | BLOCKED |
| 24 | POST | `/api/admin/auth/login` `{}` | 403 | BLOCKED |
| 25 | POST | `/api/lines` `{}` | 403 | BLOCKED |
| 26 | HEAD | `/api/lines` | 403 | BLOCKED (no body) |
| 27 | OPTIONS | `/api/lines` | 204 | PREFLIGHT (no data) |
| 28 | OPTIONS | `/api/admin/ping` | 204 | PREFLIGHT (no data) |
| 29 | GET | `/api/lines` + `X-Forwarded-For`/`X-Real-IP: 127.0.0.1` | 403 | BLOCKED |
| 30 | GET | `/api/lines` + old `x-install-id` | 403 | BLOCKED |
| 31 | GET | `/api/lines` + hostile `Origin` | 403 | BLOCKED (licence JSON) |
| 32 | GET | `/api/lines` + same-host `Origin` | 403 | BLOCKED |
| 33 | GET | `/api/lines` with no `X-Requested-With` | 403 | BLOCKED |
| 34 | POST | `/api/auth/login` + hostile `Origin` | 403 | BLOCKED |
| 35 | GET | `/api/health` | 200 | EXEMPT (DB/cache stats) |
| 36 | GET | `/api/health?x=1` | 200 | EXEMPT |
| 37 | GET | `/api/healthz` | 200 | EXEMPT |
| 38 | GET | `/api/licence/status` | 200 | EXEMPT (`valid:false`) |
| 39 | GET | `/api/licence/device-id` | 200 | EXEMPT (fingerprint) |
| 40 | GET | `/favicon.ico` | 204 | EXEMPT |
| 41 | GET | `/robots.txt` | 204 | EXEMPT |
| 42 | GET | `/` | 403 | BLOCKED (suspended page) |
| 43 | GET | `/login` | 403 | BLOCKED |
| 44 | GET | `/infizent-control-9f4a2e` | 403 | BLOCKED |
| 45 | GET | `/feeder/sessions/active` | 403 | BLOCKED |
| 46 | GET | `/assets/index.js` | 403 | BLOCKED |
| 47 | GET | `/api/health/` | 403 | NOTE — fail-closed; exact exemption |
| 48 | GET | `/API/health` | 403 | NOTE — fail-closed; case-sensitive exemption |

**0 unexpected results.**

---

## 6. Browser matrix (3 cases)

| Case | Result |
|---|---|
| Forged `lic_info` + `lic_customer` + `installId` in localStorage, plus forged `smt_token` / `smt_admin_token` / `smt_refresh` cookies, then load `/` | **403 suspended page**; no old activation UI, no old overlay. |
| Service-worker registrations on the suspended origin | **0** (no cached SPA escape). |
| Forged admin cookie, load `/infizent-control-9f4a2e` | **403 suspended page**; no admin login. |

---

## 7. Valid-state probes (after restoring the 365-day licence)

| Probe | Result |
|---|---|
| `GET /api/licence/status` | `200 {"valid":true,"daysRemaining":365,"validUntil":"2027-10-19T15:58:03.663Z"}` |
| `GET /api/lines` | `401` (user auth) — the gate passed |
| `GET /` | `200` (SPA) |
| `GET /api/admin/licence/status` with no token | `401` (admin auth) |
| `GET /api/admin/licence/status` with a signed admin token | `200` with client, dates, `keyId: EA555AA8`, `daysRemaining: 365` — **read-only** |
| `GET /api/admin/{activation,activate,revoke,license,licence}` with a signed admin token | `401` (falls through to user auth; **no route returns 200**) |
| `POST /api/auth/login {}` | `400` (payload validation) — the gate passed |

The old admin activation endpoints do not exist. The only licence admin route is the read-only status
route.

---

## 8. Static evidence

| Check | Result |
|---|---|
| Gate mount order in `app.ts` | `licenceRouter` → `licenceGate` → `adminRouter` → `requireApiAuth` → routers → static. The gate runs before every protected surface. |
| DB use inside the gate | none (`grep` for `db`, `sql`, `drizzle`, `activation_enrollments` in `middleware/licenceGate.ts`, `lib/licence/*`, `routes/licence.ts`) |
| `activation_enrollments` | only `lib/schemaGuard.ts` (required table) + schema/migration. 2 rows; no gate read. |
| Old gate | `activationGate.ts` and `activation_required` absent |
| Test mock in production bundle | 0 matches for `Test Client` / `setup-licence` / the mocked `verifyLicence` |
| Process | `/usr/bin/node dist/index.mjs`; no `--inspect` |
| Signing key | `~/.smtverification/signing.key` mode 600, outside the repo |
| Old signing key | `tools/keygen/private-key.pem` mode 600, gitignored, retired; old-format signatures are rejected |
| `.lic` permissions | dev `664`, directory `775`; client instructions use `444` → see F5 |
| Repo hygiene | `.gitignore` covers `*.lic`, `.licence/`, `dist-licences/`; release packaging prunes `tools/` and the issuer scripts; the new audit scripts should be pruned too |

---

## 9. Post-test state and cleanup

- The expired 18–19 Oct licence was replaced by the 365-day backup:
  `~/.smtverification/app.lic.365.bak` → `~/.smtverification/app.lic`.
- Current status: **valid**, 365 days, `validUntil` `2027-10-19T15:58:03.663Z`, key id `EA555AA8`.
- No DB rows were modified; no `audit_logs` rows were deleted; the system clock was **not** changed
  (the clock-rollback case used the verifier’s `now` override).
- To re-lock for another test:
  ```bash
  cd "/media/abhishek-atole/Courses/Final SMT MES SYSTEM/SMTVerification"
  node scripts/issue-licence.mjs \
    --client "Infizent Development" --contact "dev@infizent.local" \
    --device-fingerprint f9013c2fbd858e95bc19c7c6180c4c7b1b31c9c32fbf9dd50006f9906138845a \
    --from 2026-10-18 --until 2026-10-19 \
    --out ~/.smtverification/app.lic
  kill -9 "$(systemctl show smtverify-api.service -p MainPID --value)"
  ```
- Restore afterwards:
  ```bash
  cp ~/.smtverification/app.lic.365.bak ~/.smtverification/app.lic
  kill -9 "$(systemctl show smtverify-api.service -p MainPID --value)"
  ```

---

## 10. Remediation priorities

1. **Tighten the `.lic` file (P1):** on the client, `chown root:smt-app`, `chmod 440` the file, and
   `chmod 750` `/etc/smtverification`. Update `setup.sh` and the issuer’s printed instructions, which
   currently say `chmod 444`. The service reads it as `smt-app`.
2. **Protect the private key (P1):** encrypted offline backup, separate vendor machine, never commit or
   copy it, delete/archive the retired `tools/keygen/private-key.pem`, rotate on suspicion.
3. **Add clock-rollback detection (P2):** persist a last-seen time in a root-owned file (or a DB table
   the gate updates) and reject backward jumps beyond a small tolerance; keep NTP healthy.
4. **Strengthen device binding (P2):** add `/etc/machine-id` and, where available, a TPM-backed value
   to the fingerprint. Accept that a local root can still spoof software identifiers.
5. **Keep the client app directory locked (P2):** root-owned, service read-only; verify the deployed
   build hash; consider signed releases. The dev tree is intentionally writable and is not the
   production trust boundary.
6. **Optional (P3):** reduce the 60 s cache TTL if a strict expiry cut-off is required; return minimal
   health data while locked; reject BOM/extra fields if a stricter parser is preferred.

**Bottom line:** the redesign closes the bypass classes it targeted (DB row deletion, localStorage,
admin activation, localhost, static assets, path tricks, old keys). The remaining bypasses require
local privileged access or control of the server’s code/clock; treat the gate as a strong deterrent
and a licensing control, not as tamper-proof DRM. The highest-value immediate hardening is the
`.lic` permissions and private-key hygiene.

---

## 11. Remediation applied — 2026-10-20

The actionable findings were fixed after this audit:

| Finding | Fix | Commit |
|---|---|---|
| F1 — clock rollback | Monotonic `.last_verified` anchor; a backward jump >5 min returns `LICENCE_CLOCK_ROLLBACK`; the 60 s cache skips future timestamps | `968ab60` |
| F2 — fingerprint | Added `/etc/machine-id` (`/var/lib/dbus/machine-id` fallback) | `82952be` |
| F5 — `.lic` permissions | `440 root:smt-app`, directory `750 root:smt-app`, anchor `664 root:smt-app` | `2f37397` |
| F7 — locked health | `/api/health` returns only `{ status: "locked", reason }` while unlicensed | `f78dde9` |
| F8 — trailing slash | Intentionally unchanged: `/api/health/` stays blocked (fail-closed) | — |

**Breaking change:** F2 changes every device fingerprint. The 12-month dev licence was re-issued for
the new fingerprint (`de26d868…`, key id `20C425CF`, valid until 2027-10-19). The client’s licence
must be re-issued in the same maintenance window as the deployment. The old pre-machine-id licence
now returns `LICENCE_DEVICE_MISMATCH` (live-tested).

**Re-test after remediation:** white-box 30/30 (case #30 now returns `LICENCE_CLOCK_ROLLBACK`); raw
HTTP 48/48; live future-anchor test locks the app with `LICENCE_CLOCK_ROLLBACK` and a minimal health
payload, and removing the anchor restores a valid licence. API 501 tests and 11 verifier tests pass.
The final dev state is valid (365 days). DB backed up to
`backups/pre-audit-fix-20261020-0212.dump`.
